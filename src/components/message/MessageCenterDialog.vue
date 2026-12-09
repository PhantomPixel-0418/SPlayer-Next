<script setup lang="ts">
import {
  fetchCommentMessages,
  fetchMentionMessages,
  fetchNoticeMessages,
  fetchPrivateThreads,
  MESSAGE_PAGE_SIZE,
} from "@/apis/message/netease";
import { useMessageStore } from "@/stores/message";
import { useUserStore } from "@/stores/user";
import type {
  ActivityMessage,
  MessageCategory,
  MessageUser,
  PrivateMessageThread,
} from "@/types/message";
import { formatMessageTime } from "@/utils/format/message-time";
import { openExternal } from "@/utils/url";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  navigate: [];
  close: [];
  conversationChange: [open: boolean];
}>();

type ActivityCategory = Exclude<MessageCategory, "private">;
type LoadMode = "reset" | "append" | "refresh";

const { t, locale } = useI18n();
const user = useUserStore();
const message = useMessageStore();
const activeTab = ref<MessageCategory>("private");
const currentThread = shallowRef<MessageUser | null>(null);

/** 从私信列表在系统浏览器打开网易云用户主页 */
const openUser = (threadUser: MessageUser): void => {
  if (!threadUser.userId) return;
  emit("navigate");
  openExternal(`https://music.163.com/#/user/home?id=${threadUser.userId}`);
};
const privateThreads = shallowRef<PrivateMessageThread[]>([]);
const activityItems = shallowRef<Record<ActivityCategory, ActivityMessage[]>>({
  comment: [],
  mention: [],
  notice: [],
});
const loading = reactive<Record<MessageCategory, boolean>>({
  private: false,
  comment: false,
  mention: false,
  notice: false,
});
const loadingMore = reactive<Record<MessageCategory, boolean>>({
  private: false,
  comment: false,
  mention: false,
  notice: false,
});
const errors = reactive<Record<MessageCategory, string>>({
  private: "",
  comment: "",
  mention: "",
  notice: "",
});
const more = reactive<Record<MessageCategory, boolean>>({
  private: false,
  comment: false,
  mention: false,
  notice: false,
});
const cursors = reactive<Record<ActivityCategory, number>>({
  comment: -1,
  mention: 0,
  notice: -1,
});
const loaded = reactive<Record<MessageCategory, boolean>>({
  private: false,
  comment: false,
  mention: false,
  notice: false,
});
const requestTokens = reactive<Record<MessageCategory, number>>({
  private: 0,
  comment: 0,
  mention: 0,
  notice: 0,
});
const listScrollRef = ref<HTMLElement | null>(null);
const lastThreadId = ref("");
const viewAccountId = ref<number | null>(null);
let consumedPrivateOffset = 0;
let consumedMentionOffset = 0;
const listScrollPositions = reactive<Record<MessageCategory, number>>({
  private: 0,
  comment: 0,
  mention: 0,
  notice: 0,
});
const canScrollToTop = ref(false);
const MAX_LIST_ITEMS = 300;
const VISIBLE_POLL_INTERVAL_MS = 30_000;

const tabs = computed(() =>
  (["private", "comment", "mention", "notice"] as MessageCategory[]).map((category) => {
    const count = message.unread[category];
    return {
      key: category,
      label: `${t(`messages.tabs.${category}`)}${count > 0 ? ` (${count > 99 ? "99+" : count})` : ""}`,
    };
  }),
);

const mergeById = <T extends { id: string }>(current: T[], next: T[]): T[] => {
  const seen = new Set(current.map((item) => item.id));
  return [...current, ...next.filter((item) => !seen.has(item.id))].slice(0, MAX_LIST_ITEMS);
};

const mergePrivateThreads = (
  current: PrivateMessageThread[],
  next: PrivateMessageThread[],
): PrivateMessageThread[] => {
  const seen = new Set(current.map((thread) => thread.user.userId));
  return [...current, ...next.filter((thread) => !seen.has(thread.user.userId))].slice(
    0,
    MAX_LIST_ITEMS,
  );
};

/** 记录当前消息分类的滚动位置 */
const saveListScroll = (category: MessageCategory): void => {
  if (!listScrollRef.value) return;
  listScrollPositions[category] = listScrollRef.value.scrollTop;
};

/** 在分类内容完成渲染后恢复滚动位置 */
const restoreListScroll = async (category: MessageCategory): Promise<void> => {
  const targetScrollTop = listScrollPositions[category];
  await nextTick();
  if (activeTab.value !== category || currentThread.value || !listScrollRef.value) return;
  listScrollRef.value.scrollTop = targetScrollTop;
  listScrollPositions[category] = listScrollRef.value.scrollTop;
  canScrollToTop.value = listScrollRef.value.scrollTop > 100;
};

/** 同步当前分类滚动位置和回顶按钮状态 */
const handleListScroll = (event: Event): void => {
  if (!loaded[activeTab.value]) return;
  const container = event.currentTarget as HTMLElement;
  listScrollPositions[activeTab.value] = container.scrollTop;
  canScrollToTop.value = container.scrollTop > 100;
};

/**
 * 列表实际可见后再清除当前分类的未读标记
 * @param category - 消息分类
 * @param currentUserId - 发起请求的账号
 */
const markVisibleCategoryRead = async (
  category: MessageCategory,
  currentUserId: number,
): Promise<void> => {
  await nextTick();
  if (
    document.hidden ||
    !props.open ||
    user.profile?.userId !== currentUserId ||
    activeTab.value !== category ||
    currentThread.value
  ) {
    return;
  }
  message.markCategoryRead(category, currentUserId);
};

/** 平滑返回当前消息分类顶部 */
const scrollListToTop = (): void => {
  listScrollRef.value?.scrollTo({ top: 0, behavior: "smooth" });
};

/** 切换消息分类前保存当前分类的滚动位置 */
const selectCategory = (category: string): void => {
  const nextCategory = category as MessageCategory;
  if (nextCategory === activeTab.value) return;
  saveListScroll(activeTab.value);
  currentThread.value = null;
  canScrollToTop.value = false;
  activeTab.value = nextCategory;
};

/** 重置抽屉内的短生命周期列表 */
const resetLists = (): void => {
  privateThreads.value = [];
  activityItems.value = { comment: [], mention: [], notice: [] };
  for (const category of ["private", "comment", "mention", "notice"] as MessageCategory[]) {
    requestTokens[category] += 1;
    loading[category] = false;
    loadingMore[category] = false;
    errors[category] = "";
    more[category] = false;
    loaded[category] = false;
  }
  cursors.comment = -1;
  cursors.mention = 0;
  cursors.notice = -1;
  consumedPrivateOffset = 0;
  consumedMentionOffset = 0;
};

/**
 * 加载私信会话列表
 * @param mode - 加载方式：重置、追加或保留分页的自动刷新
 */
const loadPrivate = async (mode: LoadMode): Promise<void> => {
  const currentUserId = user.profile?.userId;
  if (!currentUserId) return;
  const token = ++requestTokens.private;
  const readVersion = message.readAllVersion;
  if (mode === "reset") loading.private = true;
  else if (mode === "append") loadingMore.private = true;
  errors.private = "";
  try {
    const offset = mode === "append" ? consumedPrivateOffset : 0;
    const limit = Math.min(
      MESSAGE_PAGE_SIZE,
      MAX_LIST_ITEMS - (mode === "append" ? privateThreads.value.length : 0),
    );
    if (limit <= 0) {
      if (mode === "append") more.private = false;
      return;
    }
    const page = await fetchPrivateThreads(currentUserId, offset, limit);
    if (token !== requestTokens.private || !props.open || currentUserId !== user.profile?.userId) {
      return;
    }
    const items =
      readVersion === message.readAllVersion
        ? page.items
        : page.items.map((thread) =>
            thread.unreadCount > 0 ? { ...thread, unreadCount: 0 } : thread,
          );
    const previousUserIds = new Set(privateThreads.value.map((thread) => thread.user.userId));
    const overlaps = items.some((thread) => previousUserIds.has(thread.user.userId));
    if (mode === "reset") {
      privateThreads.value = items;
      consumedPrivateOffset = items.length;
    } else if (mode === "append") {
      privateThreads.value = mergePrivateThreads(privateThreads.value, items);
      consumedPrivateOffset += items.length;
    } else if (!overlaps) {
      privateThreads.value = items;
      consumedPrivateOffset = items.length;
    } else {
      const freshCount = items.filter((thread) => !previousUserIds.has(thread.user.userId)).length;
      privateThreads.value = mergePrivateThreads(items, privateThreads.value);
      consumedPrivateOffset += freshCount;
    }
    /** 重叠刷新时保留尾部 more；但合并后达到容量上限时必须隐藏无效的加载入口 */
    const hasCapacity =
      privateThreads.value.length < MAX_LIST_ITEMS && consumedPrivateOffset < MAX_LIST_ITEMS;
    more.private = hasCapacity
      ? mode === "refresh" && overlaps
        ? more.private
        : page.more
      : false;
    loaded.private = true;
    await markVisibleCategoryRead("private", currentUserId);
    if (mode !== "refresh") await restoreListScroll("private");
  } catch (cause) {
    if (token !== requestTokens.private || currentUserId !== user.profile?.userId) return;
    errors.private = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (token === requestTokens.private && currentUserId === user.profile?.userId) {
      loading.private = false;
      loadingMore.private = false;
    }
  }
};

/**
 * 加载评论、提及或通知列表
 * @param category - 消息分类
 * @param mode - 加载方式：重置、追加或保留分页的自动刷新
 */
const loadActivity = async (category: ActivityCategory, mode: LoadMode): Promise<void> => {
  const currentUserId = user.profile?.userId;
  if (!currentUserId) return;
  const token = ++requestTokens[category];
  if (mode === "reset") loading[category] = true;
  else if (mode === "append") loadingMore[category] = true;
  errors[category] = "";
  try {
    const current = mode === "reset" ? [] : activityItems.value[category];
    const limit = Math.min(
      MESSAGE_PAGE_SIZE,
      MAX_LIST_ITEMS - (mode === "append" ? current.length : 0),
    );
    if (limit <= 0) {
      if (mode === "append") more[category] = false;
      return;
    }
    const page =
      category === "comment"
        ? await fetchCommentMessages(currentUserId, mode === "append" ? cursors.comment : -1, limit)
        : category === "mention"
          ? await fetchMentionMessages(
              currentUserId,
              mode === "append" ? consumedMentionOffset : 0,
              limit,
            )
          : await fetchNoticeMessages(
              currentUserId,
              mode === "append" ? cursors.notice : -1,
              limit,
            );
    if (
      token !== requestTokens[category] ||
      !props.open ||
      currentUserId !== user.profile?.userId
    ) {
      return;
    }
    const previousIds = new Set(current.map((item) => item.id));
    const overlaps = page.items.some((item) => previousIds.has(item.id));
    let nextItems: ActivityMessage[];
    if (mode === "reset") nextItems = page.items;
    else if (mode === "append") nextItems = mergeById(current, page.items);
    else if (!overlaps) nextItems = page.items;
    else nextItems = mergeById(page.items, current);
    activityItems.value = { ...activityItems.value, [category]: nextItems };
    if (category === "mention") {
      if (mode === "reset" || (mode === "refresh" && !overlaps)) {
        consumedMentionOffset = page.items.length;
      } else if (mode === "append") {
        consumedMentionOffset += page.items.length;
      } else {
        consumedMentionOffset += page.items.filter((item) => !previousIds.has(item.id)).length;
      }
      cursors.mention = consumedMentionOffset;
    } else if (page.cursor !== undefined && (mode !== "refresh" || !overlaps)) {
      cursors[category] = page.cursor;
    }
    /** 重叠刷新时保留尾部 more；但列表达到容量上限时必须隐藏无效的加载入口 */
    more[category] =
      nextItems.length < MAX_LIST_ITEMS
        ? mode === "refresh" && overlaps
          ? more[category]
          : page.more
        : false;
    loaded[category] = true;
    await markVisibleCategoryRead(category, currentUserId);
    if (mode !== "refresh") await restoreListScroll(category);
  } catch (cause) {
    if (token !== requestTokens[category] || currentUserId !== user.profile?.userId) return;
    errors[category] = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (token === requestTokens[category] && currentUserId === user.profile?.userId) {
      loading[category] = false;
      loadingMore[category] = false;
    }
  }
};

/** 加载当前标签 */
const loadCategory = (category: MessageCategory, mode: LoadMode): Promise<void> =>
  category === "private" ? loadPrivate(mode) : loadActivity(category, mode);

/** 进入指定私信会话 */
const openThread = (thread: PrivateMessageThread): void => {
  saveListScroll("private");
  lastThreadId.value = thread.id;
  privateThreads.value = privateThreads.value.map((item) =>
    item.user.userId === thread.user.userId ? { ...item, unreadCount: 0 } : item,
  );
  currentThread.value = { ...thread.user };
};

/** 会话同步服务器已读后刷新未读数量 */
const handleThreadRead = (): void => {
  const currentUserId = user.profile?.userId;
  if (!currentUserId) return;
  void message.refreshUnread(currentUserId).catch(() => {
    // 刷新失败时保留当前未读显示，等待下次轮询
  });
};

/** 仅整行聚焦时响应 Enter/Space，避免行内用户按钮冒泡触发 */
const onThreadRowKeydown = (event: KeyboardEvent, thread: PrivateMessageThread): void => {
  if (event.target !== event.currentTarget) return;
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  openThread(thread);
};

/** 返回私信会话列表 */
const closeThread = (): void => {
  currentThread.value = null;
  if (!loaded.private && !loading.private) void loadPrivate("reset");
  void restoreListScroll("private");
  void nextTick(() => {
    const row = listScrollRef.value?.querySelector<HTMLElement>(
      `[data-thread-id="${lastThreadId.value}"]`,
    );
    row?.focus();
  });
};

watch(currentThread, (thread) => emit("conversationChange", Boolean(thread)), { immediate: true });

/** 刷新当前可见的消息分类 */
const pollVisibleCategory = async (): Promise<void> => {
  const category = activeTab.value;
  const currentUserId = user.profile?.userId;
  if (
    !currentUserId ||
    !props.open ||
    currentThread.value ||
    document.hidden ||
    loading[category] ||
    loadingMore[category]
  ) {
    return;
  }
  try {
    await message.refreshUnread(currentUserId);
  } catch {
    // 未读数量刷新失败不阻止当前分类继续更新
  }
  if (
    category !== activeTab.value ||
    currentThread.value ||
    !props.open ||
    currentUserId !== user.profile?.userId
  ) {
    return;
  }
  await loadCategory(category, loaded[category] ? "refresh" : "reset");
};

const documentVisibility = useDocumentVisibility();
const { pause: pauseMessagePolling, resume: resumeMessagePolling } = useIntervalFn(
  pollVisibleCategory,
  VISIBLE_POLL_INTERVAL_MS,
  { immediate: false },
);

/** 再次点击当前分类时立即刷新 */
const refreshSelectedCategory = (category: string): void => {
  if (category !== activeTab.value) return;
  void pollVisibleCategory();
};

watch(
  [() => props.open, documentVisibility, currentThread],
  ([open, visibility, thread]) => {
    if (open && visibility === "visible" && !thread) resumeMessagePolling();
    else pauseMessagePolling();
  },
  { immediate: true },
);

watch(activeTab, (category) => {
  if (props.open && !loaded[category] && !loading[category]) {
    void loadCategory(category, "reset");
  } else {
    void restoreListScroll(category);
  }
});

watch(
  () => props.open,
  (open) => {
    if (!open) {
      if (viewAccountId.value !== null && viewAccountId.value === user.profile?.userId) {
        if (!currentThread.value) saveListScroll(activeTab.value);
        message.rememberView(activeTab.value, currentThread.value, listScrollPositions);
      }
      viewAccountId.value = null;
      for (const category of ["private", "comment", "mention", "notice"] as MessageCategory[]) {
        requestTokens[category] += 1;
      }
      return;
    }
    resetLists();
    viewAccountId.value = user.profile?.userId ?? null;
    const requestedThread = message.consumeRequestedThread();
    const restored = requestedThread ? null : message.restoreView();
    for (const category of ["private", "comment", "mention", "notice"] as MessageCategory[]) {
      listScrollPositions[category] = restored?.scrollPositions[category] ?? 0;
    }
    canScrollToTop.value = false;
    const category = restored?.category ?? "private";
    activeTab.value = category;
    currentThread.value = null;
    void loadCategory(category, "reset");
    const thread = requestedThread ?? restored?.thread;
    if (category === "private" && thread) {
      const restoredThread = { ...thread };
      void nextTick(() => {
        if (props.open) currentThread.value = restoredThread;
      });
    }
  },
  { immediate: true },
);

watch(
  () => message.requestedThread,
  (thread) => {
    if (!props.open || !thread) return;
    const requested = message.consumeRequestedThread();
    if (!requested) return;
    currentThread.value = requested;
    activeTab.value = "private";
  },
);

watch(
  () => message.readAllVersion,
  () => {
    privateThreads.value = privateThreads.value.map((thread) =>
      thread.unreadCount > 0 ? { ...thread, unreadCount: 0 } : thread,
    );
  },
);

watch(
  () => user.profile?.userId,
  (userId, previousUserId) => {
    if (!previousUserId || userId === previousUserId) return;
    viewAccountId.value = null;
    const categoryChanged = activeTab.value !== "private";
    resetLists();
    currentThread.value = null;
    lastThreadId.value = "";
    activeTab.value = "private";
    for (const category of ["private", "comment", "mention", "notice"] as MessageCategory[]) {
      listScrollPositions[category] = 0;
    }
    canScrollToTop.value = false;
    if (props.open && !categoryChanged) void loadCategory("private", "reset");
  },
);
</script>

<template>
  <div class="flex h-full min-h-0 flex-col overflow-hidden">
    <PrivateConversation
      v-if="currentThread && user.profile"
      :user="currentThread"
      :current-user-id="user.profile.userId"
      @back="closeThread"
      @navigate="emit('navigate')"
      @close="emit('close')"
      @read="handleThreadRead"
      @sent="loadPrivate('reset')"
    />

    <div v-else class="relative flex min-h-0 flex-1 flex-col px-5 pb-4 pt-3">
      <STabs
        :model-value="activeTab"
        :tabs="tabs"
        type="segment"
        size="medium"
        round
        class="mb-3 shrink-0"
        @update:model-value="selectCategory"
        @reselect="refreshSelectedCategory"
      />

      <div
        ref="listScrollRef"
        class="min-h-0 flex-1 overflow-y-auto pr-1"
        @scroll.passive="handleListScroll"
      >
        <template v-if="activeTab === 'private'">
          <div
            v-if="loading.private && privateThreads.length === 0"
            class="flex h-full items-center justify-center"
          >
            <div class="text-center text-on-surface-variant/60">
              <SLoading class="mx-auto mb-3 block text-3xl text-primary/70" />
              <div class="text-sm">{{ t("messages.loading") }}</div>
            </div>
          </div>
          <div
            v-else-if="errors.private && privateThreads.length === 0"
            class="flex h-full items-center justify-center"
          >
            <div class="flex flex-col items-center gap-3 text-center">
              <p class="max-w-sm text-sm text-on-surface-variant">{{ errors.private }}</p>
              <SButton variant="secondary" size="small" @click="loadPrivate('reset')">
                {{ t("common.retry") }}
              </SButton>
            </div>
          </div>
          <div
            v-else-if="privateThreads.length === 0"
            class="flex h-full items-center justify-center"
          >
            <div class="text-center text-on-surface-variant/55">
              <IconLucideInbox class="mx-auto mb-3 size-12 opacity-40" />
              <div class="text-sm">{{ t("messages.emptyPrivate") }}</div>
            </div>
          </div>
          <div v-else class="divide-y divide-outline-variant/25">
            <div
              v-for="thread in privateThreads"
              :key="thread.id"
              :data-thread-id="thread.id"
              role="button"
              tabindex="0"
              class="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-3 outline-none transition-colors duration-200 hover:bg-on-surface/5 focus-visible:ring-2 focus-visible:ring-primary/35"
              @click="openThread(thread)"
              @keydown="onThreadRowKeydown($event, thread)"
            >
              <MessageAvatar :user="thread.user" @navigate="emit('navigate')" />
              <div class="min-w-0 flex-1">
                <div class="flex items-center justify-between gap-3">
                  <button
                    type="button"
                    class="min-w-0 truncate border-0 bg-transparent p-0 text-left text-sm font-medium text-primary hover:underline"
                    :class="thread.user.userId ? 'cursor-pointer' : 'cursor-default'"
                    :disabled="!thread.user.userId"
                    @click.stop="openUser(thread.user)"
                  >
                    {{ thread.user.nickname || t("messages.unknownUser") }}
                  </button>
                  <time class="shrink-0 text-xs tabular-nums text-on-surface-variant/50">
                    {{ formatMessageTime(thread.lastMessageTime, locale) }}
                  </time>
                </div>
                <div class="mt-1 flex items-center gap-2">
                  <p class="min-w-0 flex-1 truncate text-sm text-on-surface-variant">
                    {{
                      thread.lastMessage ||
                      (thread.lastMessageIsImage
                        ? t("messages.imageMessage")
                        : t("messages.unsupportedMessage"))
                    }}
                  </p>
                  <span
                    v-if="thread.unreadCount > 0"
                    class="inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold leading-none text-on-primary"
                  >
                    {{ thread.unreadCount > 99 ? "99+" : thread.unreadCount }}
                  </span>
                </div>
              </div>
            </div>
            <div class="flex justify-center py-3">
              <SButton
                v-if="more.private"
                variant="text"
                size="small"
                :loading="loadingMore.private"
                @click="loadPrivate('append')"
              >
                {{ t("messages.loadMore") }}
              </SButton>
              <span v-else class="text-xs text-on-surface-variant/45">
                {{ t("common.noMore") }}
              </span>
            </div>
          </div>
        </template>

        <MessageActivityList
          v-else
          :key="activeTab"
          :items="activityItems[activeTab]"
          :loading="loading[activeTab]"
          :loading-more="loadingMore[activeTab]"
          :error="errors[activeTab]"
          :more="more[activeTab]"
          @retry="loadActivity(activeTab, 'reset')"
          @load-more="loadActivity(activeTab, 'append')"
          @navigate="emit('navigate')"
        />
      </div>

      <Transition name="fade">
        <div
          v-if="canScrollToTop"
          class="absolute bottom-5 right-8 z-20 rounded-full border border-solid border-primary/10 bg-surface-panel shadow-lg backdrop-blur-2xl backdrop-saturate-150"
        >
          <SButton
            type="primary"
            variant="bordered"
            circle
            :size="36"
            :title="t('messages.backToTop')"
            :aria-label="t('messages.backToTop')"
            @click="scrollListToTop"
          >
            <template #icon><IconLucideArrowUp class="size-4" /></template>
          </SButton>
        </div>
      </Transition>
    </div>
  </div>
</template>
