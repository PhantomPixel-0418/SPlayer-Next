/** 注入平台会话、路由业务接口并管理有界响应缓存 */

import {
  clearSessionCookies,
  getSessionCookies,
  saveSessionCookies,
} from "@main/database/sessions";
import { store } from "@main/store";
import {
  buildCacheKey,
  cacheBeginRefresh,
  cacheClear,
  cacheDelete,
  cacheGet,
  cacheGetRevision,
  cacheSetIfCurrent,
} from "./core/cache";
import { cookieToJson } from "./core/cookie";
import { getAnonymousToken, getDeviceId, setAnonymousToken, setDeviceId } from "./core/device";
import { createRequest } from "./core/request";
import { resetXeapiKey } from "./core/xeapi";
import { resetWebClientSession } from "./core/webClient";
import { modules } from "./modules";
import { neteaseLog } from "@main/utils/logger";
import { createOption, type Query } from "./core/option";
import { DOMAIN } from "./core/config";

/** 会更新登录凭据或网页 SDK 状态的接口 */
const SESSION_MUTATING: ReadonlySet<string> = new Set([
  "login",
  "login_cellphone",
  "login_qr_check",
  "login_refresh",
  "logout",
  "register_anonimous",
  "scrobble",
  "song_like",
  "artist_sub",
  "album_sub",
  "playlist_subscribe",
  "playlist_tracks",
]);

/** 不采用缓存的实时接口 */
const NON_CACHEABLE: ReadonlySet<string> = new Set([
  "audio_match",
  "captcha_sent",
  "captcha_verify",
  "login",
  "login_cellphone",
  "login_qr_check",
  "login_qr_create",
  "login_qr_key",
  "login_refresh",
  "login_status",
  "logout",
  "register_anonimous",
  "deviceinfo_center_upload",
  "song_url",
  "song_download_url",
  "song_dynamic_cover",
  "scrobble",
  "scrobble_v1",
  "like",
  "like_v1",
  "song_like",
  "likelist",
  "album_sublist",
  "artist_sublist",
  "user_level",
  "user_record",
  "record_recent_song",
  "artist_sub",
  "playlist_create",
  "playlist_delete",
  "playlist_tracks",
  "playlist_subscribe",
  "playlist_name_update",
  "playlist_desc_update",
  "playlist_order_update",
  "playlist_detail",
  "user_playlist",
  "user_subcount",
  "user_cloud",
  "user_cloud_del",
  "cloud_match",
  "cloud_upload_check",
  "cloud_nos_token",
  "cloud_upload_info",
  "cloud_pub",
  "cloud_upload_check_v2",
  "cloud_song_import",
  "album_sub",
  "playmode_intelligence",
  "personal_fm",
  "fm_trash",
  "recommend_songs",
  "mv_detail",
  "mv_url",
  "mv_detail_info",
  "mv_sub",
  "mv_sublist",
  "video_detail",
  "video_url",
  "video_detail_info",
  "video_sub",
  "resource_like",
  "pl_count",
  "msg_private",
  "msg_private_history",
  "msg_private_read",
  "msg_private_revoke",
  "msg_comments",
  "msg_forwards",
  "msg_notices",
  "send_text",
  "send_image",
]);

/** 无需初始化平台匿名登录态的公开接口 */
const SESSIONLESS: ReadonlySet<string> = new Set(["audio_match"]);

/** 国内 IP 前缀池 */
const CN_IP_PREFIXES = [
  "116.25",
  "121.8",
  "120.36",
  "39.144",
  "117.136",
  "223.104",
  "171.8",
  "182.140",
];

/** 本会话的国内 IP */
let cachedRealIp = "";
const sessionRealIp = (): string => {
  if (!cachedRealIp) {
    const prefix = CN_IP_PREFIXES[Math.floor(Math.random() * CN_IP_PREFIXES.length)];
    const third = Math.floor(Math.random() * 256);
    const fourth = 1 + Math.floor(Math.random() * 254);
    cachedRealIp = `${prefix}.${third}.${fourth}`;
  }
  return cachedRealIp;
};

/** 内存缓存 */
let sessionCache: Record<string, string> | null = null;
let sessionVersion = 0;
/** 当前会话对应的登录账号，凭据变化时失效，登录状态查询成功后恢复 */
let sessionAccountId: number | null = null;
/** 账号确认任务，按会话版本隔离，避免新会话等待旧会话的确认 */
let accountConfirmTask: { version: number; promise: Promise<void> } | null = null;
let anonymousSessionPromise: Promise<void> | null = null;

interface AccountPayload {
  data?: AccountPayload;
  profile?: { userId?: number };
  account?: { id?: number; anonimous?: boolean };
}

/**
 * 从登录状态响应中读取账号 id
 * @param body - login_status 的响应正文
 * @returns 登录账号 id；游客或缺少账号信息时返回 null
 */
const readAccountId = (body: unknown): number | null => {
  const payload = (body ?? {}) as AccountPayload;
  const data = payload.data ?? payload;
  if (data.account?.anonimous) return null;
  const id = Number(data.profile?.userId ?? data.account?.id);
  return Number.isFinite(id) && id > 0 ? id : null;
};

/**
 * 登录状态响应是否足以作为账号身份依据
 * @param res - 请求结果
 * @returns 是否为 HTTP 200 且业务 code 为 200
 */
const isAuthoritativeStatusResponse = (res: { status: number; body: any }): boolean => {
  if (res.status !== 200) return false;
  const payload = (res.body ?? {}) as { code?: unknown; data?: { code?: unknown } };
  const code = Number(payload.code ?? payload.data?.code);
  return code === 200;
};

/** 会话身份与发起账号不一致时的统一响应 */
const sessionConflict = (): { status: number; body: any } => ({
  status: 409,
  body: { code: 409, msg: "发起操作的账号已变更，操作已取消" },
});

/** 确认默认会话的登录账号，身份未绑定时先查询登录状态 */
const confirmSessionAccount = async (): Promise<void> => {
  while (sessionAccountId === null) {
    const version = sessionVersion;
    let task = accountConfirmTask;
    if (!task || task.version !== version) {
      /** 只合并同一会话的并发确认，旧会话的任务不能阻塞新会话 */
      const promise = (async () => {
        try {
          await callNetease("login_status", { timestamp: Date.now(), _noCache: true });
        } catch {
          /** 查询失败时保持未绑定，写请求会返回冲突而不是落到未知账号 */
        }
      })();
      task = { version, promise };
      accountConfirmTask = task;
    }
    try {
      await task.promise;
    } finally {
      /** 只清理本任务，避免旧会话的 finally 覆盖新会话的任务 */
      if (accountConfirmTask === task) accountConfirmTask = null;
    }
    /** 等待期间会话再次变化时，需要为当前会话重新确认 */
    if (version === sessionVersion) return;
  }
};

/**
 * 确认期望账号仍是当前默认会话
 * @param expectedUserId - 发起写请求时的账号 id
 * @returns 是否允许继续请求
 */
const ensureExpectedAccount = async (expectedUserId: number): Promise<boolean> => {
  if (!(Number.isFinite(expectedUserId) && expectedUserId > 0)) return true;
  if (sessionAccountId === expectedUserId) return true;
  await confirmSessionAccount();
  return sessionAccountId === expectedUserId;
};

const syncDeviceState = (session: Record<string, string>): void => {
  if (session.deviceId) setDeviceId(session.deviceId);
  setAnonymousToken(session.MUSIC_A || "");
};

const loadSession = (): Record<string, string> => {
  if (!sessionCache) {
    sessionCache = getSessionCookies("netease");
    syncDeviceState(sessionCache);
  }
  return sessionCache;
};

const persistSession = (cookies: Record<string, string>): void => {
  if (loadSession().MUSIC_U !== cookies.MUSIC_U) {
    resetWebClientSession();
    /** 登录凭据已更换，旧账号身份立即失效，直到登录状态查询确认新账号 */
    sessionAccountId = null;
  }
  sessionVersion++;
  sessionCache = cookies;
  syncDeviceState(cookies);
  saveSessionCookies("netease", cookies);
};

/** "k1=v1; k2=v2; ..." 形式序列化 */
const serialize = (cookies: Record<string, string>): string =>
  Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");

export const getNeteaseCookies = (): Record<string, string> => ({ ...loadSession() });

export const setNeteaseCookies = (cookies: Record<string, string>): void => {
  persistSession(cookies);
  cacheClear();
};

export const mergeNeteaseCookies = (patch: Record<string, string>): void => {
  persistSession({ ...loadSession(), ...patch });
  cacheClear();
};

export const clearNeteaseCookies = (): void => {
  resetWebClientSession();
  sessionVersion++;
  sessionAccountId = null;
  sessionCache = {};
  setAnonymousToken("");
  resetXeapiKey();
  clearSessionCookies("netease");
  cacheClear();
};

/** set-cookie 数组 → 扁平对象（只取 key=value，忽略 Path/Domain/Max-Age 等属性） */
const parseSetCookie = (arr: string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const raw of arr) {
    const first = raw.split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const key = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
};

/** 确保未登录时已有稳定的 MUSIC_A 与 deviceId */
export const ensureNeteaseAnonymousSession = async (): Promise<void> => {
  const sessionState = loadSession();
  if (sessionState.MUSIC_U || sessionState.MUSIC_A || getAnonymousToken()) return;
  if (anonymousSessionPromise) return anonymousSessionPromise;

  anonymousSessionPromise = (async () => {
    const session = loadSession();
    const result = await modules.register_anonimous({ cookie: { ...session } }, createRequest);
    const body = result.body as { token?: unknown };
    const patch = parseSetCookie(result.cookie ?? []);
    const token = typeof body.token === "string" ? body.token : patch.MUSIC_A;
    if (!token) throw new Error("netease anonymous registration missing MUSIC_A");
    persistSession({
      ...loadSession(),
      ...patch,
      MUSIC_A: token,
      deviceId: getDeviceId(),
    });
    cacheClear();
    neteaseLog.info("游客会话初始化成功");
  })().finally(() => {
    anonymousSessionPromise = null;
  });

  return anonymousSessionPromise;
};

/**
 * 调用注册模块或原始业务路径，复用宿主会话与加密层
 * @param name - 接口模块名或 /api/ 业务路径
 * @param params - 业务参数，登录状态由宿主注入；`_noCache: true` 表示跳过缓存读取
 * @returns 原始响应状态与业务正文
 */
export const callNetease = async (
  name: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: any }> => {
  /** 显式刷新仍然写入最新结果，只跳过读取，避免旧缓存继续被普通请求命中 */
  const { _noCache, _expectedUserId, ...callParams } = params;
  const bypassCache = _noCache === true;
  const expectedUserId = Number(_expectedUserId);
  const hasExpectedAccount = Number.isFinite(expectedUserId) && expectedUserId > 0;
  /** 会话已被替换时，排队中的旧账号写请求不能落到新凭据上 */
  if (hasExpectedAccount && !(await ensureExpectedAccount(expectedUserId))) {
    return sessionConflict();
  }
  // 原始业务路径复用同一登录态与加密层，不接受完整 URL 或路径跳转
  const rawPath = /^\/api\/[a-zA-Z0-9_/-]+$/.test(name);
  const fn = Object.hasOwn(modules, name)
    ? modules[name]
    : rawPath
      ? (query: Query) => {
          const {
            cookie: _cookie,
            crypto: _crypto,
            client: _client,
            ua: _ua,
            realIP: _realIP,
            ip: _ip,
            domain: _domain,
            checkToken: _checkToken,
            e_r: _e_r,
            ...data
          } = query;
          const options = createOption(query, "api");
          if (options.crypto === "api") options.domain = DOMAIN;
          return createRequest(name, data, options);
        }
      : undefined;
  if (!fn) {
    neteaseLog.warn(`未知的 netease 接口名: ${name}`);
    throw new Error(`unknown netease api: ${name}`);
  }

  const isSessionEndpoint =
    name.startsWith("login") ||
    name.startsWith("captcha") ||
    name === "logout" ||
    name === "register_anonimous";
  if (!isSessionEndpoint && !SESSIONLESS.has(name) && callParams.cookie === undefined) {
    await ensureNeteaseAnonymousSession();
    /** 等待匿名会话期间凭据可能被替换，读取凭据前再次确认发起账号 */
    if (hasExpectedAccount && !(await ensureExpectedAccount(expectedUserId))) {
      return sessionConflict();
    }
  }
  const session = loadSession();

  const cacheable = !rawPath && !NON_CACHEABLE.has(name);
  const cacheKey = cacheable ? buildCacheKey(name, callParams) : "";
  /** 记录请求开始时的全局刷新代次：任一刷新开始后，更早的在途响应不得回写缓存 */
  let cacheRevision = 0;
  if (cacheable) {
    cacheRevision = bypassCache ? cacheBeginRefresh() : cacheGetRevision();
    if (bypassCache) {
      /** 刷新结果可能被后续刷新丢弃，先删旧值避免其继续命中 */
      cacheDelete(cacheKey);
    } else {
      const hit = cacheGet(cacheKey);
      if (hit) return hit;
    }
  }

  const query: Query = {
    ...callParams,
    cookie:
      typeof callParams.cookie === "string"
        ? cookieToJson(callParams.cookie)
        : (callParams.cookie as Record<string, string> | undefined) || { ...session },
  };

  if (store.get("system.neteaseRealIp") && query.realIP === undefined) {
    query.realIP = sessionRealIp();
  }

  const requestSessionVersion = sessionVersion;
  const res = await fn(query, createRequest);
  /** 旧会话的响应不能覆盖登出或切换账号后的凭据与缓存 */
  if (requestSessionVersion !== sessionVersion) {
    return { status: res.status, body: res.body };
  }

  /** 仅默认会话的权威登录状态查询可以绑定账号，临时失败保留原身份 */
  if (
    name === "login_status" &&
    callParams.cookie === undefined &&
    isAuthoritativeStatusResponse(res)
  ) {
    sessionAccountId = readAccountId(res.body);
  }

  /** 保留登录续期和网页 SDK 产生的会话状态 */
  if (SESSION_MUTATING.has(name)) {
    const patch = parseSetCookie(res.cookie ?? []);
    if (name === "register_anonimous") {
      const token = (res.body as { token?: unknown }).token;
      if (typeof token === "string") patch.MUSIC_A = token;
      patch.deviceId = getDeviceId();
    }
    if (Object.keys(patch).length) {
      persistSession({ ...loadSession(), ...patch });
      cacheClear();
    }
  }

  /** 续期可能替换 MUSIC_U 并清空身份，立即重新确认，避免后续写请求被误判为换号 */
  if (name === "login_refresh" && sessionAccountId === null) {
    await confirmSessionAccount();
  }

  const value = { status: res.status, body: res.body };
  if (cacheable && res.status === 200 && Number((res.body as { code?: unknown }).code) === 200) {
    cacheSetIfCurrent(cacheKey, value, cacheRevision);
  }

  return value;
};

/** 调试用：当前 cookie 序列化字符串 */
export const currentCookieString = (): string => serialize(loadSession());
