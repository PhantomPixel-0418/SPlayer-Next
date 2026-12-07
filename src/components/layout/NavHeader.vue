<script setup lang="ts">
import { useSettingsDialog } from "@/settings/useSettingsDialog";
import { toast } from "@/composables/useToast";
import { useWindowControls } from "@/composables/useWindowControls";
import { useThemeStore } from "@/stores/theme";
import { useUpdateStore } from "@/stores/update";
import { useMessageStore } from "@/stores/message";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useUserStore } from "@/stores/user";
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import IconSun from "~icons/lucide/sun";
import IconMoon from "~icons/lucide/moon";
import IconMonitor from "~icons/lucide/monitor";
import IconRefreshCw from "~icons/lucide/refresh-cw";
import IconTerminal from "~icons/lucide/terminal";
import IconSettings from "~icons/lucide/settings";
import IconScaling from "~icons/lucide/scaling";

const router = useRouter();
const { t } = useI18n();
const { show: showSettings } = useSettingsDialog();
const theme = useThemeStore();
const update = useUpdateStore();
const message = useMessageStore();
const media = useMediaStore();
const settings = useSettingsStore();
const user = useUserStore();
const messageOpen = ref(false);
const messageConversationOpen = ref(false);
const { isBorderless } = useWindowControls();
const BACKGROUND_MESSAGE_POLL_INTERVAL_MS = 30 * 1000;
const MESSAGE_DRAWER_Z_INDEX = 40;

/** 消息抽屉底部避让播放条，浮动模式含额外留白 */
const messageDrawerBottom = computed(() => {
  if (!media.track) return "12px";
  return settings.appearance.layoutMode === "floating" ? "116px" : "92px";
});

/** 一键标记所有消息已读 */
const markAllMessagesRead = async (): Promise<void> => {
  const userId = user.profile?.userId;
  if (!userId) return;
  try {
    await message.markAllRead(userId);
    toast.success(t("messages.markAllReadDone"));
  } catch (cause) {
    toast.error(cause instanceof Error ? cause.message : String(cause));
  }
};

/** 界面缩放弹窗开关 */
const uiZoomOpen = ref(false);

const themeIcon = computed(() => {
  if (theme.mode === "light") return IconMoon;
  if (theme.mode === "dark") return IconMonitor;
  return IconSun;
});

const themeLabel = computed(() => {
  if (theme.mode === "light") return t("settings.themeMode.dark");
  if (theme.mode === "dark") return t("settings.themeMode.system");
  return t("settings.themeMode.light");
});

const menuItems = computed<DropdownMenuItem[]>(() => [
  {
    key: "theme",
    label: themeLabel.value,
    icon: themeIcon.value,
    disabled: theme.appearanceStyle === "image",
  },
  { key: "uiZoom", label: t("uiZoom.title"), icon: IconScaling },
  { key: "reload", label: t("nav.reload"), icon: IconRefreshCw, separator: true },
  { key: "devtools", label: t("nav.devtools"), icon: IconTerminal },
  { key: "settings", label: t("nav.globalSettings"), icon: IconSettings },
]);

const onMenuSelect = (key: string): void => {
  if (key === "theme") theme.cycleMode();
  else if (key === "reload") location.reload();
  else if (key === "devtools") window.api.system.toggleDevTools();
  else if (key === "uiZoom") uiZoomOpen.value = true;
  else if (key === "settings") showSettings();
};

watch(
  () => user.profile?.userId,
  (userId, previousUserId) => {
    if (previousUserId && userId !== previousUserId) {
      messageOpen.value = false;
      messageConversationOpen.value = false;
      message.clear();
    }
    if (!userId) {
      messageOpen.value = false;
      messageConversationOpen.value = false;
      message.clear();
      return;
    }
    message.setActiveAccount(userId);
    void message.refreshUnread(userId).catch(() => undefined);
  },
  { immediate: true },
);

const documentVisibility = useDocumentVisibility();
const { pause: pauseBackgroundMessagePolling, resume: resumeBackgroundMessagePolling } =
  useIntervalFn(
    () => {
      const userId = user.profile?.userId;
      if (
        !userId ||
        (messageOpen.value &&
          !messageConversationOpen.value &&
          documentVisibility.value === "visible")
      ) {
        return;
      }
      void message.refreshUnread(userId).catch(() => undefined);
    },
    BACKGROUND_MESSAGE_POLL_INTERVAL_MS,
    { immediate: false },
  );

watch(
  [() => user.isLoggedIn, messageOpen, messageConversationOpen, documentVisibility],
  ([loggedIn, open, conversationOpen, visibility]) => {
    if (loggedIn && (!open || visibility !== "visible" || conversationOpen)) {
      resumeBackgroundMessagePolling();
    } else {
      pauseBackgroundMessagePolling();
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  pauseBackgroundMessagePolling();
});
</script>

<template>
  <div class="app-drag-region flex h-full min-w-0 flex-1 items-center justify-between">
    <!-- 左侧 -->
    <div class="flex min-w-0 shrink-0 items-center gap-2 sm:gap-3">
      <SButton
        class="app-no-drag shrink-0"
        variant="tertiary"
        circle
        :size="40"
        :icon-size="20"
        @click="router.back()"
      >
        <template #icon><IconLucideChevronLeft /></template>
      </SButton>
      <SButton
        class="app-no-drag shrink-0"
        variant="tertiary"
        circle
        :size="40"
        :icon-size="20"
        @click="router.forward()"
      >
        <template #icon><IconLucideChevronRight /></template>
      </SButton>
      <NavSearch />
      <SButton
        v-if="update.hasUpdate"
        class="app-no-drag lt-md:hidden shrink-0"
        variant="tertiary"
        circle
        :size="40"
        :icon-size="20"
        :title="t('update.dialogTitle')"
        @click="update.openDialog()"
      >
        <template #icon><IconLucideCircleArrowUp /></template>
      </SButton>
    </div>
    <!-- 中间 -->
    <div class="h-full min-w-4 flex-1" />
    <!-- 右侧 -->
    <div class="flex shrink-0 items-center gap-2 sm:gap-3">
      <NavUser />
      <SDrawer
        v-if="user.isLoggedIn"
        v-model:open="messageOpen"
        :modal="false"
        :title="t('messages.title')"
        :width="'min(420px, calc(100vw - 24px))'"
        top="76px"
        :bottom="messageDrawerBottom"
        :show-header="!messageConversationOpen"
        :closable="!messageConversationOpen"
        :close-label="t('common.close')"
        :z-index="MESSAGE_DRAWER_Z_INDEX"
        content-class="overflow-hidden"
      >
        <template #trigger>
          <SButton
            class="app-no-drag relative shrink-0"
            :type="messageOpen ? 'primary' : 'default'"
            variant="tertiary"
            circle
            static
            :size="40"
            :title="t('messages.title')"
            :aria-label="t('messages.title')"
          >
            <template #icon><IconLucideBell /></template>
            <span
              v-if="message.totalUnread > 0"
              class="pointer-events-none absolute -right-0.5 -top-0.5 inline-flex min-w-4 items-center justify-center rounded-full bg-primary px-1 py-0.5 text-[9px] font-bold leading-none text-on-primary shadow-sm"
            >
              {{ message.totalUnread > 99 ? "99+" : message.totalUnread }}
            </span>
          </SButton>
        </template>
        <template v-if="!messageConversationOpen" #header>
          <div class="flex w-full items-center justify-between gap-3">
            <h2 class="truncate text-base font-semibold">{{ t("messages.title") }}</h2>
            <SButton
              variant="text"
              size="small"
              class="shrink-0"
              :loading="message.loading"
              :disabled="message.totalUnread === 0"
              :title="t('messages.markAllRead')"
              @click="markAllMessagesRead"
            >
              <template #icon><IconLucideCheckCheck /></template>
              {{ t("messages.markAllRead") }}
            </SButton>
          </div>
        </template>
        <MessageCenterDialog
          class="h-full min-h-0"
          :open="messageOpen"
          @navigate="messageOpen = false"
          @close="messageOpen = false"
          @conversation-change="messageConversationOpen = $event"
        />
      </SDrawer>
      <SDropdownMenu :items="menuItems" @select="onMenuSelect">
        <template #trigger>
          <SButton class="app-no-drag" variant="tertiary" circle :size="40">
            <template #icon><IconLucideSettings /></template>
          </SButton>
        </template>
      </SDropdownMenu>
      <SDivider v-if="isBorderless" vertical />
      <WindowControls />
    </div>
    <UiZoomDialog v-model:open="uiZoomOpen" />
  </div>
</template>
