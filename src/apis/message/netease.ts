import { NeteaseApiError, netease as neteaseApi } from "@/apis/netease";
import type {
  ActivityMessage,
  MessagePage,
  MessageUnreadCounts,
  PrivateChatMessage,
  PrivateMessageThread,
} from "@/types/message";
import {
  normalizeActivityMessages,
  normalizePrivateHistory,
  normalizePrivateThreads,
  normalizeUnreadCounts,
} from "@/utils/format/netease-message";

export const MESSAGE_PAGE_SIZE = 30;

/** 一键已读翻页间的停顿，降低触发服务端限流的风险 */
const BULK_READ_PAGE_DELAY_MS = 300;

/**
 * 检查消息系统边界返回的业务码
 * @param body - 接口响应体
 * @param message - 失败提示
 */
const assertMessageSuccess = (body: unknown, message: string): void => {
  const payload = body as { code?: number };
  if (payload.code !== 200) throw new Error(message);
};

const assertMessageCode = (body: unknown, message: string): void => {
  const payload = body as { code?: number };
  if (typeof payload.code === "number" && payload.code !== 200) throw new Error(message);
};

/** 判断错误是否来自主进程的账号切换保护 */
const isSessionConflict = (cause: unknown): boolean =>
  cause instanceof NeteaseApiError && cause.status === 409;

/** 获取四类消息未读数量 */
export const fetchMessageUnreadCounts = async (
  currentUserId: number,
): Promise<MessageUnreadCounts> => {
  const body = await neteaseApi.pl_count({ _expectedUserId: currentUserId });
  assertMessageCode(body, "获取未读数量失败");
  return normalizeUnreadCounts(body);
};

/**
 * 获取私信会话
 * @param currentUserId - 当前登录用户 ID
 * @param offset - 分页偏移
 * @param limit - 每页数量
 */
export const fetchPrivateThreads = async (
  currentUserId: number,
  offset = 0,
  limit = MESSAGE_PAGE_SIZE,
): Promise<MessagePage<PrivateMessageThread>> => {
  const body = await neteaseApi.msg_private({
    offset,
    limit,
    timestamp: Date.now(),
    _expectedUserId: currentUserId,
  });
  assertMessageCode(body, "获取私信列表失败");
  return normalizePrivateThreads(body, currentUserId);
};

/**
 * 获取与指定用户的私信历史
 * @param userId - 对方用户 ID
 * @param currentUserId - 当前登录用户 ID
 * @param before - 上一页最早消息时间
 * @param limit - 每页数量
 */
export const fetchPrivateHistory = async (
  userId: number,
  currentUserId: number,
  before = 0,
  limit = MESSAGE_PAGE_SIZE,
): Promise<MessagePage<PrivateChatMessage>> =>
  normalizePrivateHistory(
    await neteaseApi.msg_private_history({
      uid: userId,
      before,
      limit,
      timestamp: Date.now(),
      _expectedUserId: currentUserId,
    }),
    currentUserId,
  );

/**
 * 清除指定私信会话的未读状态
 * @param userId - 对方用户 ID
 * @param currentUserId - 当前登录用户 ID
 */
export const readPrivateThread = async (userId: number, currentUserId: number): Promise<void> => {
  const body = await neteaseApi.msg_private_read({
    userId,
    timestamp: Date.now(),
    _expectedUserId: currentUserId,
  });
  const payload = body as { code?: number; data?: boolean };
  if (payload.code !== 200 || payload.data === false) {
    throw new Error("清除私信未读失败");
  }
};

/**
 * 获取回复当前用户的评论
 * @param userId - 当前登录用户 ID
 * @param before - 时间游标
 * @param limit - 每页数量
 */
export const fetchCommentMessages = async (
  userId: number,
  before = -1,
  limit = MESSAGE_PAGE_SIZE,
): Promise<MessagePage<ActivityMessage>> =>
  normalizeActivityMessages(
    await neteaseApi.msg_comments({
      uid: userId,
      before,
      limit,
      timestamp: Date.now(),
      _expectedUserId: userId,
    }),
    "comment",
  );

/**
 * 获取提及当前用户的消息
 * @param currentUserId - 当前登录用户 ID
 * @param offset - 分页偏移
 * @param limit - 每页数量
 */
export const fetchMentionMessages = async (
  currentUserId: number,
  offset = 0,
  limit = MESSAGE_PAGE_SIZE,
): Promise<MessagePage<ActivityMessage>> =>
  normalizeActivityMessages(
    await neteaseApi.msg_forwards({
      offset,
      limit,
      timestamp: Date.now(),
      _expectedUserId: currentUserId,
    }),
    "mention",
  );

/**
 * 获取点赞、歌单收藏等通知
 * @param currentUserId - 当前登录用户 ID
 * @param lasttime - 时间游标
 * @param limit - 每页数量
 */
export const fetchNoticeMessages = async (
  currentUserId: number,
  lasttime = -1,
  limit = MESSAGE_PAGE_SIZE,
): Promise<MessagePage<ActivityMessage>> =>
  normalizeActivityMessages(
    await neteaseApi.msg_notices({
      lasttime,
      limit,
      timestamp: Date.now(),
      _expectedUserId: currentUserId,
    }),
    "notice",
  );

/**
 * 发送文本私信
 * @param userId - 接收用户 ID
 * @param text - 私信正文
 * @param currentUserId - 发起发送的账号 ID
 */
export const sendPrivateText = async (
  userId: number,
  text: string,
  currentUserId: number,
): Promise<void> => {
  const body = await neteaseApi.send_text({
    user_ids: userId,
    msg: text,
    timestamp: Date.now(),
    _expectedUserId: currentUserId,
  });
  assertMessageSuccess(body, "发送私信失败");
};

/** 私信图片上传参数 */
export interface PrivateImageUpload {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  width: number;
  height: number;
}

/**
 * 上传并发送图片私信
 * @param userId - 接收用户 ID
 * @param image - 图片字节与尺寸
 * @param currentUserId - 发起发送的账号 ID
 */
export const sendPrivateImage = async (
  userId: number,
  image: PrivateImageUpload,
  currentUserId: number,
): Promise<void> => {
  const body = await neteaseApi.send_image({
    user_ids: userId,
    name: image.name,
    mime_type: image.mimeType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    timestamp: Date.now(),
    _expectedUserId: currentUserId,
  });
  assertMessageSuccess(body, "发送私信图片失败");
};

/**
 * 撤回已发送的私信
 * @param messageId - 私信 ID
 * @param currentUserId - 发起撤回的账号 ID
 */
export const revokePrivateMessage = async (
  messageId: string,
  currentUserId: number,
): Promise<void> => {
  const body = await neteaseApi.msg_private_revoke({
    id: messageId,
    timestamp: Date.now(),
    _expectedUserId: currentUserId,
  });
  assertMessageSuccess(body, "撤回私信失败");
};

/**
 * 读取全部消息分类，让网易云同步清除服务器未读状态
 * @param userId - 当前登录用户 ID
 */
export const readAllMessageCategories = async (userId: number): Promise<void> => {
  const readMessageCategory = async (request: Promise<unknown>): Promise<void> => {
    assertMessageCode(await request, "读取消息分类失败");
  };
  const clearPrivateUnread = async (): Promise<void> => {
    let offset = 0;
    const failures: unknown[] = [];
    try {
      for (;;) {
        const page = await fetchPrivateThreads(userId, offset, MESSAGE_PAGE_SIZE);
        const reads = page.items
          .filter((thread) => thread.unreadCount > 0)
          .map((thread) =>
            readPrivateThread(thread.user.userId, userId).then(
              () => undefined,
              (cause: unknown) => {
                failures.push(cause);
              },
            ),
          );
        await Promise.all(reads);
        offset += page.items.length;
        if (!page.more || page.items.length === 0) break;
        /** 账号已切换时停止后续页请求，避免继续操作新账号的会话 */
        if (failures.some(isSessionConflict)) break;
        /** 页间短暂停顿，降低连续翻页触发服务端限流的风险 */
        await new Promise((resolve) => setTimeout(resolve, BULK_READ_PAGE_DELAY_MS));
      }
    } catch (cause) {
      failures.push(cause);
    }
    if (failures.length > 0) throw new Error("清除私信未读失败");
  };
  const tasks = [
    clearPrivateUnread(),
    readMessageCategory(
      neteaseApi.msg_comments({
        uid: userId,
        limit: MESSAGE_PAGE_SIZE,
        before: -1,
        timestamp: Date.now(),
        _expectedUserId: userId,
      }),
    ),
    readMessageCategory(
      neteaseApi.msg_forwards({
        limit: MESSAGE_PAGE_SIZE,
        offset: 0,
        timestamp: Date.now(),
        _expectedUserId: userId,
      }),
    ),
    readMessageCategory(
      neteaseApi.msg_notices({
        limit: MESSAGE_PAGE_SIZE,
        lasttime: -1,
        timestamp: Date.now(),
        _expectedUserId: userId,
      }),
    ),
  ];
  const results = await Promise.allSettled(tasks);
  const failed = results.filter((result) => result.status === "rejected");
  if (failed.length > 0) {
    throw new Error(`读取全部消息分类失败（${failed.length} 项）`);
  }
};
