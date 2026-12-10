import { app, clipboard, ClipboardItem, dialog, ipcMain, nativeImage, shell } from "electron";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, basename, extname } from "node:path";
import { pathToFileURL } from "node:url";
import type { Track } from "@shared/types/player";
import { getFonts } from "font-list";
import type { LocaleCode } from "@shared/types/settings";
import { setLocale } from "@main/utils/i18n";
import { systemLog } from "@main/utils/logger";
import { refreshTray } from "@main/services/tray";
import { getThumbar } from "@main/services/thumbar";
import { getMainWindow, focusMainWindow } from "@main/window";
import { fetchBytes } from "@main/utils/fetchBytes";
import { defaultCacheDir, isPortableMode, logsDir } from "@main/utils/paths";
import { consumePendingOrpheusUrl } from "@main/services/orpheus";
import { consumePendingAudioFiles } from "@main/services/externalFile";
import { testNetworkProxy } from "@main/utils/proxy";
import { store } from "@main/store";
import { lookupDownloadedFile } from "@main/services/downloadManager";

/**
 * 只保留文件名的末段并清洗路径非法字符
 * @param fileName - 用户或远端提供的文件名
 * @returns 可安全拼接进目录的文件名
 */
const sanitizeFileName = (fileName: string): string =>
  basename(fileName)
    .replace(/[\\/:*?"<>|]/g, " ")
    .trim();

/** 消息图片下载上限 10 MiB */
const MAX_REMOTE_IMAGE_BYTES = 10 * 1024 * 1024;
/** 预览文件保留时间，给外部查看器留出读取窗口 */
const IMAGE_PREVIEW_RETENTION_MS = 5 * 60_000;

/**
 * 获取图片预览目录
 *
 * 便携模式的数据可能位于共享目录，交给外部查看器的预览改用系统按用户隔离的临时目录，
 * 避免其他本机账户读取私信图片。
 * @returns 图片预览目录
 */
const getImagePreviewDir = (): string =>
  isPortableMode
    ? join(app.getPath("temp"), "SPlayer-Next", "image-preview")
    : join(defaultCacheDir, "image-preview");

/**
 * 回收上次运行遗留的过期预览文件
 * @param dir - 图片预览目录
 */
const cleanupImagePreviews = async (dir: string): Promise<void> => {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.startsWith("preview-")) continue;
    const target = join(dir, entry);
    try {
      const info = await stat(target);
      if (!info.isFile() || now - info.mtimeMs < IMAGE_PREVIEW_RETENTION_MS) continue;
      await unlink(target);
    } catch {
      // 文件可能正被外部查看器占用或已删除，忽略即可
    }
  }
};

/**
 * 注册系统相关的 IPC 事件
 */
export const registerSystemIpc = (): void => {
  ipcMain.on("ping", () => systemLog.debug("pong"));

  // 渲染层拉取冷启动暂存的 orpheus 唤起 URL
  ipcMain.handle("system:consumePendingProtocolUrl", () => consumePendingOrpheusUrl());

  // 渲染层拉取冷启动暂存的外部音频文件列表
  ipcMain.handle("system:consumePendingAudioFiles", () => consumePendingAudioFiles());

  // 切换开发者工具
  ipcMain.handle("system:toggleDevTools", () => {
    const win = getMainWindow();
    if (win) {
      const wc = win.webContents;
      wc.isDevToolsOpened() ? wc.closeDevTools() : wc.openDevTools({ mode: "detach" });
    }
  });

  // 在文件管理器中显示文件
  ipcMain.handle("system:showInExplorer", (_event, filePath: string) => {
    shell.showItemInFolder(filePath);
  });

  ipcMain.handle("system:copyTrackFile", async (_event, track: Track): Promise<boolean> => {
    try {
      const filePath =
        track.source === "local"
          ? (track.cueAudioPath ?? track.path)
          : await lookupDownloadedFile(track);
      if (!filePath) return false;
      if (track.source === "local") {
        const file = await stat(filePath);
        if (!file.isFile() || file.size === 0) return false;
      }

      // text/uri-list 会被映射为各平台原生文件引用格式（Windows CF_HDROP / macOS NSFilenamesPboardType）
      const url = pathToFileURL(filePath).href;
      await clipboard.write([new ClipboardItem({ "text/uri-list": `${url}\r\n` })]);
      return true;
    } catch (error) {
      systemLog.error("复制歌曲文件失败", error);
      return false;
    }
  });

  // 打开日志目录
  ipcMain.handle("system:openLogsDir", () => shell.openPath(logsDir));

  // 切换主进程语言
  ipcMain.on("system:setLocale", (_event, locale: LocaleCode) => {
    if (setLocale(locale)) {
      refreshTray();
      getThumbar()?.refreshLocale();
    }
  });

  // 显示并聚焦主窗口
  ipcMain.handle("system:focusMainWindow", () => focusMainWindow());

  // 在主窗口打开设置弹窗
  ipcMain.handle("system:openSettings", (_event, category?: string, highlight?: string) => {
    focusMainWindow();
    getMainWindow()?.webContents.send("system:openSettings", { category, highlight });
  });

  // 获取系统已安装字体
  let fontsCache: Promise<string[]> | null = null;
  ipcMain.handle("system:listFonts", (): Promise<string[]> => {
    if (!fontsCache) {
      fontsCache = getFonts({ disableQuoting: true }).catch((err) => {
        systemLog.error("[system] listFonts failed", err);
        fontsCache = null;
        return [];
      });
    }
    return fontsCache;
  });

  // 重启应用
  ipcMain.handle("system:relaunch", () => {
    store.flushImmediate();
    app.relaunch();
    app.exit(0);
  });

  // 测试当前网络代理
  ipcMain.handle("system:testNetworkProxy", () => testNetworkProxy());

  // 把封面图 URL 拉成字节回渲染层
  // 用于 canvas 取色等需要绕过跨域 tainted 的场景；限定 image/* 响应
  ipcMain.handle("system:fetchRemoteBytes", async (_event, url: string, maxBytes?: number) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      return { success: false, error: "无效的 URL" };
    }
    const limit =
      typeof maxBytes === "number" && Number.isFinite(maxBytes)
        ? Math.min(Math.max(Math.trunc(maxBytes), 1), MAX_REMOTE_IMAGE_BYTES)
        : undefined;
    const buf = await fetchBytes(url, {
      requireImage: true,
      ...(limit === undefined ? {} : { maxBytes: limit }),
    });
    return { success: true, data: buf };
  });

  // 写入临时文件后交给系统图片查看器打开
  ipcMain.handle("system:openImage", async (_event, data: ArrayBuffer, fileName: string) => {
    try {
      const sourceExt = extname(sanitizeFileName(fileName)).toLowerCase();
      const extension = /^\.(?:jpe?g|png|webp|gif|bmp)$/.test(sourceExt) ? sourceExt : ".png";
      const dir = getImagePreviewDir();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      void cleanupImagePreviews(dir);
      const target = join(dir, `preview-${randomUUID()}${extension}`);
      await writeFile(target, Buffer.from(data), { mode: 0o600 });
      const error = await shell.openPath(target);
      setTimeout(() => {
        void unlink(target).catch(() => undefined);
      }, IMAGE_PREVIEW_RETENTION_MS);
      return error ? { success: false, error } : { success: true };
    } catch (error) {
      systemLog.error("[system] openImage failed", error);
      return { success: false, error: String(error) };
    }
  });

  // 将图片写入系统剪贴板
  ipcMain.handle("system:copyImage", async (_event, data: ArrayBuffer) => {
    try {
      const image = nativeImage.createFromBuffer(Buffer.from(data));
      if (image.isEmpty()) return { success: false, error: "invalid image" };
      const png = new Blob([new Uint8Array(image.toPNG())], { type: "image/png" });
      await clipboard.write([new ClipboardItem({ "image/png": png })]);
      return { success: true };
    } catch (error) {
      systemLog.error("[system] copyImage failed", error);
      return { success: false, error: String(error) };
    }
  });

  // 通过系统对话框另存图片
  ipcMain.handle("system:saveFileAs", async (_event, data: ArrayBuffer, fileName: string) => {
    try {
      const safeName = sanitizeFileName(fileName);
      if (!safeName || safeName === "." || safeName === "..") {
        return { success: false, error: "invalid file name" };
      }
      const options = { defaultPath: join(app.getPath("pictures"), safeName) };
      const win = getMainWindow();
      const result = win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return { success: false, canceled: true };
      await writeFile(result.filePath, Buffer.from(data));
      return { success: true, path: result.filePath };
    } catch (error) {
      systemLog.error("[system] saveFileAs failed", error);
      return { success: false, error: String(error) };
    }
  });

  // 弹出保存对话框让用户选择位置，默认指向下载目录
  ipcMain.handle(
    "system:saveFile",
    async (
      _event,
      data: ArrayBuffer,
      fileName: string,
      title: string,
    ): Promise<{ success: boolean; path?: string; canceled?: boolean; error?: string }> => {
      try {
        // 只取末段并清洗非法字符
        const safeName = sanitizeFileName(fileName);
        if (!safeName || safeName === "." || safeName === "..") {
          return { success: false, error: "invalid file name" };
        }
        const ext = extname(safeName).slice(1);
        const result = await dialog.showSaveDialog({
          title,
          defaultPath: join(app.getPath("downloads"), safeName),
          filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }] : undefined,
        });
        if (result.canceled || !result.filePath) return { success: false, canceled: true };
        await writeFile(result.filePath, Buffer.from(data));
        return { success: true, path: result.filePath };
      } catch (error) {
        systemLog.error("[system] saveFile failed", error);
        return { success: false, error: String(error) };
      }
    },
  );
};
