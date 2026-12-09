<script setup lang="ts">
import { usePopupZIndex } from "@/composables/useZIndex";

export interface SDrawerProps {
  /** 控制打开状态（v-model:open） */
  open?: boolean;
  /** 是否为模态（显示遮罩、阻止外部交互） */
  modal?: boolean;
  /** 抽屉方向 */
  side?: "left" | "right";
  /** 抽屉宽度，支持 CSS 值 */
  width?: string;
  /** 距窗口顶部的距离，支持 CSS 值 */
  top?: string;
  /** 距窗口底部的距离，支持 CSS 值 */
  bottom?: string;
  /** 标题（无障碍必需，不传则视觉隐藏） */
  title?: string;
  /** 描述文本 */
  description?: string;
  /** 是否显示头部 */
  showHeader?: boolean;
  /** 是否显示关闭按钮 */
  closable?: boolean;
  /** 关闭按钮的无障碍名称 */
  closeLabel?: string;
  /** 内容区附加类名，默认纵向滚动 */
  contentClass?: string;
  /** 抽屉层级，低于标题栏和播放条时传入 */
  zIndex?: number;
  /** 封面主题模式 */
  cover?: boolean;
}

const props = withDefaults(defineProps<SDrawerProps>(), {
  modal: true,
  side: "right",
  width: "320px",
  top: "0px",
  bottom: "0px",
  showHeader: true,
  closable: true,
  cover: false,
});

const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

const { t } = useI18n();
const { zIndex, onOpenChange } = usePopupZIndex(props.zIndex);
const closeLabelText = computed(() => props.closeLabel || t("common.close"));

const isOpen = ref(props.open ?? false);

watch(
  () => props.open,
  (val) => {
    if (val !== undefined) isOpen.value = val;
  },
);

watch(isOpen, onOpenChange, { immediate: true });

const setOpen = (val: boolean): void => {
  isOpen.value = val;
  emit("update:open", val);
};

const panelClass = computed(() => {
  const base = [
    "fixed flex flex-col focus:outline-none",
    props.cover
      ? "bg-transparent text-cover shadow-none"
      : "bg-surface-bright text-on-surface shadow-xl",
  ];

  if (props.side === "left") {
    base.push(
      "left-0 rounded-r-3",
      "data-[state=open]:animate-drawer-in-left data-[state=closed]:animate-drawer-out-left",
    );
  } else {
    base.push(
      "right-0 rounded-l-3",
      "data-[state=open]:animate-drawer-in-right data-[state=closed]:animate-drawer-out-right",
    );
  }

  return base;
});
</script>

<template>
  <DialogRoot :open="isOpen" :modal="modal" @update:open="setOpen">
    <!-- 触发器插槽 -->
    <DialogTrigger v-if="$slots.trigger" as-child>
      <slot name="trigger" />
    </DialogTrigger>

    <DialogPortal>
      <!-- 遮罩层 -->
      <DialogOverlay
        v-if="modal"
        :style="{ zIndex, top, bottom }"
        :class="[
          'fixed inset-x-0',
          'data-[state=open]:animate-overlay-in data-[state=closed]:animate-overlay-out',
          cover ? 'bg-black/30 backdrop-blur-xl' : 'bg-black/40',
        ]"
      />

      <!-- 抽屉面板：非模态抽屉不因焦点移出而关闭，避免会话切换时的焦点迁移误触发关闭 -->
      <DialogContent
        :class="panelClass"
        :style="{ width, top, bottom, zIndex }"
        @focus-outside.prevent
      >
        <!-- 无障碍标题（始终存在，视觉隐藏） -->
        <DialogTitle class="sr-only">{{ title ?? "抽屉" }}</DialogTitle>
        <DialogDescription class="sr-only">{{ description ?? "" }}</DialogDescription>

        <!-- 头部 -->
        <div
          v-if="showHeader && ($slots.header || title || closable)"
          class="flex items-center shrink-0 px-4 py-3"
        >
          <div class="flex-1 min-w-0">
            <slot name="header">
              <span v-if="title" class="text-sm font-semibold truncate">{{ title }}</span>
            </slot>
          </div>
          <DialogClose v-if="closable" as-child>
            <SButton
              :type="cover ? 'cover' : 'default'"
              variant="ghost"
              size="small"
              circle
              class="ml-auto shrink-0 focus-visible:ring-2 focus-visible:ring-primary/40"
              :title="closeLabelText"
              :aria-label="closeLabelText"
            >
              <template #icon>
                <IconLucideX />
              </template>
            </SButton>
          </DialogClose>
        </div>

        <!-- 内容 -->
        <div class="flex-1 min-h-0" :class="contentClass ?? 'overflow-y-auto'">
          <slot />
        </div>

        <!-- 底部操作 -->
        <div v-if="$slots.footer" class="shrink-0 px-4 py-3 flex items-center justify-end gap-2">
          <slot name="footer" :close="() => setOpen(false)" />
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
