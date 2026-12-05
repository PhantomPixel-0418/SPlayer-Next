<script setup lang="ts">
import type { CoverItem } from "@/types/artist";
import artistFallback from "@/assets/images/artist.jpg";
import { captureCover } from "@/services/coverTransition";
import { formatPlayCount } from "@/utils/format/playCount";
import { formatTime } from "@/utils/time";

export interface CoverCardProps {
  /** 卡片数据 */
  item: CoverItem;
  /** 类型：default / artist / video */
  type?: "default" | "artist" | "video";
  /** 封面圆角 class */
  rounded?: string;
  /** 封面占位图 */
  fallback?: string;
}

const props = withDefaults(defineProps<CoverCardProps>(), {
  type: "default",
  rounded: "rounded-xl",
});

const emit = defineEmits<{ click: [] }>();
/** 稳定的封面标识：页面重新挂载后仍能匹配，不能用组件实例 ID */
const coverKey = computed(() => `${props.type}:${props.item.id}`);

/** 记录封面后分发点击，由实际目标路由决定是否启用共享过渡 */
const handleClick = (): void => {
  captureCover(props.item, coverKey.value);
  emit("click");
};

const { locale } = useI18n();
const showPlayBadge = computed(() => (props.item.playCount ?? 0) > 0);
const displayPlayCount = computed(() =>
  props.item.playCount != null ? formatPlayCount(props.item.playCount, locale.value) : "",
);
const coverRounded = computed(() => (props.type === "artist" ? "rounded-full" : props.rounded));
const coverAspect = computed(() => (props.type === "video" ? "aspect-video" : "aspect-square"));
const actualFallback = computed(() => (props.type === "artist" ? artistFallback : props.fallback));
/** 视频时长 */
const durationText = computed(() =>
  props.type === "video" && props.item.duration ? formatTime(props.item.duration) : "",
);
</script>

<template>
  <div
    class="cursor-pointer group rounded-xl transition-colors duration-300 relative"
    :class="type !== 'artist' ? 'hover:bg-primary/10' : ''"
    @click="handleClick"
  >
    <!-- 封面 -->
    <div class="relative overflow-hidden group-hover:will-change-transform" :class="coverRounded">
      <SImg
        :data-cover-key="coverKey"
        :src="item.cover"
        :fallback="actualFallback"
        :alt="item.title"
        class="cover-card-image w-full transition-[transform,filter] duration-300 ease-out group-hover:scale-108 group-hover:brightness-80"
        :class="[coverRounded, coverAspect]"
      />
      <!-- 简介：悬停时从底部滑出 -->
      <div
        v-if="type === 'video' && item.description"
        class="pointer-events-none absolute inset-x-0 bottom-0 z-10 line-clamp-3 translate-y-full bg-gradient-to-t from-black/80 via-black/55 to-transparent pb-2 pl-2.5 pr-16 pt-8 text-[11px] leading-snug text-white/90 transition-transform duration-300 group-hover:translate-y-0"
      >
        {{ item.description }}
      </div>
      <!-- 视频时长 -->
      <div
        v-if="type === 'video' && durationText"
        class="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex items-center justify-end bg-gradient-to-t from-black/60 to-transparent px-2 pb-1.5 pt-6 text-sm font-semibold text-white"
      >
        <span>{{ durationText }}</span>
      </div>
      <!-- 播放按钮 -->
      <div
        data-cover-action
        class="absolute size-9 flex items-center justify-center rounded-full opacity-0 transition-[opacity,transform] duration-300 group-hover:opacity-100"
        :class="
          type === 'artist'
            ? 'inset-0 m-auto'
            : type === 'video'
              ? 'inset-0 m-auto bg-white/50 scale-90 group-hover:scale-100'
              : 'right-2 bottom-2 bg-white/50 translate-y-1.5 group-hover:translate-y-0'
        "
      >
        <IconLucidePlay v-if="type !== 'artist'" class="size-4.5 text-white" />
        <IconLucideUser v-else class="size-8 text-white" />
      </div>
      <!-- 播放次数：顶部渐变压暗封面，白色图标与数字，随封面圆角裁剪 -->
      <div v-if="showPlayBadge" class="absolute inset-0 z-[2] pointer-events-none">
        <div
          class="absolute inset-x-0 top-0 h-[30%] bg-gradient-to-b from-black/30 to-transparent"
        />
        <div class="absolute right-3 top-2.5 flex items-center gap-1 font-bold text-white">
          <IconLucidePlay class="size-4 fill-current" />
          <span class="text-sm tabular-nums">{{ displayPlayCount }}</span>
        </div>
      </div>
    </div>
    <!-- 信息 -->
    <div
      class="flex flex-col gap-0.5 px-2.5 py-2.5"
      :class="type === 'artist' ? 'items-center' : ''"
    >
      <div
        class="text-sm text-on-surface line-clamp-2 leading-snug text-pretty"
        :class="type === 'artist' ? 'text-center w-full' : ''"
      >
        {{ item.title }}
      </div>
      <div
        v-if="item.subtitle"
        class="text-xs text-on-surface-variant/50 truncate"
        :class="type === 'artist' ? 'text-center w-full' : ''"
      >
        {{ item.subtitle }}
      </div>
    </div>
  </div>
</template>

<style scoped>
[data-cover-shared] {
  transform: none !important;
  filter: none !important;
  transition: none !important;
}

[data-cover-shared] ~ [data-cover-action] {
  opacity: 0 !important;
  transition: none !important;
}
</style>
