<script setup lang="ts">
import type { ActivityMessage } from "@/types/message";
import { formatMessageTime } from "@/utils/format/message-time";
import { openExternal } from "@/utils/url";

const props = defineProps<{
  items: ActivityMessage[];
  loading: boolean;
  loadingMore: boolean;
  error: string;
  more: boolean;
}>();

const emit = defineEmits<{
  retry: [];
  loadMore: [];
  navigate: [];
}>();

const { t, locale } = useI18n();

const expandedIds = ref(new Set<string>());

const listRootRef = shallowRef<HTMLElement | null>(null);

/**
 * 实测发生行数溢出的段落 key 集合。
 * line-clamp 只在渲染层裁剪内容，无法从数据判断是否被截断，
 * 所以必须比较渲染后的 scrollHeight 与 clientHeight。
 */
const overflowKeys = ref(new Set<string>());

/** 切换消息展开状态 */
const toggleExpanded = (id: string): void => {
  const next = new Set(expandedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedIds.value = next;
};

const isExpanded = (id: string): boolean => expandedIds.value.has(id);

/** 该正文当前是否处于会被行数截断的状态，只有这类段落才写入 data-clamped 参与测量 */
const isTextClamped = (item: ActivityMessage): boolean =>
  !isExpanded(item.id) && (item.kind === "commentReply" || item.kind === "likedComment");

/** 只有渲染后实际发生截断时才提供展开入口 */
const canExpand = (item: ActivityMessage): boolean =>
  overflowKeys.value.has(`${item.id}:text`) || overflowKeys.value.has(`${item.id}:detail`);

/**
 * 重新测量所有带 data-clamped 的段落是否溢出。
 * 展开后的段落移除了 data-clamped 无法再测量，因此保留其旧 key，
 * 让按钮继续以“收起”形态存在；同时仅在集合真正变化时替换引用，
 * 避免 ResizeObserver 触发渲染又反过来触发自身。
 */
const measureOverflow = (): void => {
  const root = listRootRef.value;
  if (!root) return;

  const next = new Set<string>();

  for (const key of overflowKeys.value) {
    const id = key.replace(/:(?:text|detail)$/, "");
    if (expandedIds.value.has(id)) next.add(key);
  }

  root.querySelectorAll<HTMLElement>("[data-clamp-key][data-clamped]").forEach((element) => {
    const key = element.dataset.clampKey;
    if (!key) return;
    if (element.scrollHeight > element.clientHeight + 1) next.add(key);
  });

  const changed =
    next.size !== overflowKeys.value.size || [...next].some((key) => !overflowKeys.value.has(key));
  if (changed) overflowKeys.value = next;
};

/**
 * 尺寸变化即重测，用于覆盖字体加载、换行等不改变宽度却改变行高的重排。
 * 不会形成反馈循环：measureOverflow 只在溢出集合真正变化时才写状态，
 * 按钮的出现或消失最多再触发一轮观察即可收敛。
 */
useResizeObserver(listRootRef, () => measureOverflow());

watch(() => props.items, measureOverflow, { flush: "post" });
watch(expandedIds, measureOverflow, { flush: "post" });
onMounted(measureOverflow);

/** 在系统浏览器打开网易云用户主页 */
const openUser = (userId?: number): void => {
  if (!userId) return;
  openExternal(`https://music.163.com/#/user/home?id=${userId}`);
  emit("navigate");
};
</script>

<template>
  <div v-if="loading && items.length === 0" class="flex h-full items-center justify-center">
    <div class="text-center text-on-surface-variant/60">
      <SLoading class="mx-auto mb-3 block text-3xl text-primary/70" />
      <div class="text-sm">{{ t("messages.loading") }}</div>
    </div>
  </div>

  <div v-else-if="error && items.length === 0" class="flex h-full items-center justify-center">
    <div class="flex flex-col items-center gap-3 text-center">
      <IconLucideCircleAlert class="size-10 text-on-surface-variant/35" />
      <p class="max-w-sm text-sm text-on-surface-variant">{{ error }}</p>
      <SButton variant="secondary" size="small" @click="emit('retry')">
        {{ t("common.retry") }}
      </SButton>
    </div>
  </div>

  <div v-else-if="items.length === 0" class="flex h-full items-center justify-center">
    <div class="text-center text-on-surface-variant/55">
      <IconLucideInbox class="mx-auto mb-3 size-12 opacity-40" />
      <div class="text-sm">{{ t("messages.empty") }}</div>
    </div>
  </div>

  <div v-else ref="listRootRef" class="divide-y divide-outline-variant/25">
    <article
      v-for="item in items"
      :key="item.id"
      class="flex gap-3 px-2 py-3.5 transition-colors duration-200 hover:bg-on-surface/4"
    >
      <MessageAvatar :user="item.user" @navigate="emit('navigate')" />
      <div class="min-w-0 flex-1">
        <div class="flex items-start justify-between gap-3">
          <p class="min-w-0 text-sm leading-5">
            <button
              type="button"
              class="border-0 bg-transparent p-0 font-medium text-primary hover:underline"
              :class="item.user?.userId ? 'cursor-pointer' : 'cursor-default'"
              :disabled="!item.user?.userId"
              @click="openUser(item.user?.userId)"
            >
              {{ item.user?.nickname || t("messages.systemUser") }}
            </button>
            <span class="ml-1 text-on-surface-variant">
              {{ t(`messages.action.${item.kind}`) }}
            </span>
          </p>
          <time class="shrink-0 text-xs tabular-nums text-on-surface-variant/55">
            {{ formatMessageTime(item.time, locale) }}
          </time>
        </div>
        <p
          v-if="item.text"
          :data-clamp-key="`${item.id}:text`"
          :data-clamped="isTextClamped(item) ? '' : null"
          :class="[
            'mt-1 min-w-0 text-sm leading-6',
            isExpanded(item.id)
              ? 'whitespace-pre-wrap break-words'
              : item.kind === 'commentReply' || item.kind === 'likedComment'
                ? 'line-clamp-2 break-words'
                : 'whitespace-pre-wrap break-words',
          ]"
        >
          {{ item.text }}
        </p>
        <p
          v-if="item.detail"
          :data-clamp-key="`${item.id}:detail`"
          :data-clamped="!isExpanded(item.id) ? '' : null"
          :class="[
            'mt-2 rounded-lg bg-on-surface/5 px-3 py-2 text-xs leading-5 text-on-surface-variant',
            isExpanded(item.id) ? 'whitespace-pre-wrap break-words' : 'line-clamp-3 break-words',
          ]"
        >
          {{ item.detail }}
        </p>
        <button
          v-if="canExpand(item)"
          type="button"
          class="mt-1 border-0 bg-transparent p-0 text-xs text-primary hover:underline"
          :aria-expanded="isExpanded(item.id)"
          @click="toggleExpanded(item.id)"
        >
          {{ isExpanded(item.id) ? t("messages.collapse") : t("messages.expand") }}
        </button>
        <div
          v-if="item.resource"
          class="mt-2 flex items-center gap-2.5 rounded-lg border border-solid border-outline-variant/25 bg-on-surface/4 p-2.5"
        >
          <img
            v-if="item.resource.imageUrl"
            :src="item.resource.imageUrl"
            alt=""
            class="size-10 shrink-0 rounded-md object-cover"
            decoding="async"
            referrerpolicy="no-referrer"
          />
          <IconLucideMusic2 v-else class="mx-2 size-5 shrink-0 text-primary/70" />
          <div class="min-w-0">
            <div class="truncate text-sm font-medium">{{ item.resource.title }}</div>
            <div
              v-if="item.resource.subtitle"
              class="mt-0.5 truncate text-xs text-on-surface-variant"
            >
              {{ item.resource.subtitle }}
            </div>
          </div>
        </div>
      </div>
    </article>

    <div class="flex justify-center py-3">
      <SButton
        v-if="more"
        variant="text"
        size="small"
        :loading="loadingMore"
        @click="emit('loadMore')"
      >
        {{ t("messages.loadMore") }}
      </SButton>
      <span v-else class="text-xs text-on-surface-variant/45">{{ t("common.noMore") }}</span>
    </div>
  </div>
</template>
