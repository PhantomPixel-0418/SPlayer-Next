<script setup lang="ts">
defineOptions({ name: "VideoPage" });

import type { MusicCommentItem } from "@shared/types/comment";
import type { CoverItem } from "@/types/artist";
import type { VideoDetail, VideoKind, VideoSource } from "@/types/video";
import { getRelatedVideos, getVideoComments, getVideoDetail, getVideoSources } from "@/apis/video";
import { videoToCoverItem } from "@/utils/format/video";
import { getVideoShareUrl } from "@/utils/format/shareUrl";
import { navigateToVideo } from "@/utils/navigate";
import { formatCompact } from "@/utils/format";
import { formatDate } from "@/utils/time";
import MusicCommentCard from "@/components/comments/MusicCommentCard.vue";
import { useUserStore } from "@/stores/user";
import { useStatusStore } from "@/stores/status";
import { useCopyText } from "@/composables/useCopyText";
import { toast } from "@/composables/useToast";
import { useFloatingPlayerBar } from "@/composables/useFloatingPlayerBar";
import * as playerCore from "@/core/player";
import artistFallback from "@/assets/images/artist.jpg";
import plyrSprite from "@/assets/images/plyr.svg?url";
import blankVideo from "@/assets/media/blank.mp4?url";
import Plyr from "plyr";
import "plyr/dist/plyr.css";
import IconLucideMessageCircle from "~icons/lucide/message-circle";
import IconLucideCalendarDays from "~icons/lucide/calendar-days";
import IconMaterialSymbolsThumbUpOutlineRounded from "~icons/material-symbols/thumb-up-outline-rounded";
import IconMaterialSymbolsThumbUpRounded from "~icons/material-symbols/thumb-up-rounded";
import IconLucideShare2 from "~icons/lucide/share-2";
import IconLucideClapperboard from "~icons/lucide/clapperboard";
import IconLucideTriangleAlert from "~icons/lucide/triangle-alert";
import IconMaterialSymbolsFavoriteRounded from "~icons/material-symbols/favorite-rounded";
import IconMaterialSymbolsFavoriteOutlineRounded from "~icons/material-symbols/favorite-outline-rounded";

const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const status = useStatusStore();
const user = useUserStore();
const { copy } = useCopyText();
const { isFloatingBar } = useFloatingPlayerBar();

/** 视频类型 */
const kind = computed<VideoKind>(() => (route.query.type === "video" ? "video" : "mv"));
/** 视频 id */
const videoId = computed(() => String(route.query.id ?? "").trim());

const videoRef = shallowRef<HTMLVideoElement | null>(null);
/** 播放器宿主 key，重试时强制重新挂载 video 节点 */
const playerKey = ref(0);
const videoPlayer = shallowRef<Plyr | null>(null);
const detail = shallowRef<VideoDetail | null>(null);
const sources = shallowRef<VideoSource[]>([]);
const related = shallowRef<CoverItem[]>([]);
const loading = ref(false);
const error = ref("");
/** 播放地址加载中，详情与评论可先行展示 */
const sourcesLoading = ref(false);
/** 播放地址为空时的可重试错误态 */
const sourceError = ref(false);
const sourceRetrying = ref(false);
/** 视频是否正在播放，用于暂停之后才进入播放状态的音乐 */
const videoPlaying = ref(false);
const errorOverlayRef = ref<HTMLDivElement | null>(null);
/** 页面加载代次，切歌或切账号时丢弃旧响应，评论与互动请求只受它控制 */
let loadToken = 0;
/** 播放源请求代次，重试播放地址时只推进它，不使当前页的评论与互动请求失效 */
let sourceToken = 0;

const detailRef = computed(() => detail.value);
const artist = computed(() => detail.value?.artists[0]);
/** 当前登录账号标识，用于账号切换后刷新互动状态 */
const accountId = computed(() => user.profile?.userId ?? null);
const publishText = computed(() => {
  const time = detail.value?.publishTime;
  if (!time) return "";
  return formatDate(typeof time === "number" ? time : Date.parse(time));
});
const descExpanded = ref(false);

const playerOptions: Plyr.Options = {
  controls: [
    "play-large",
    "play",
    "progress",
    "current-time",
    "mute",
    "volume",
    "captions",
    "settings",
    "pip",
    "fullscreen",
  ],
  settings: ["captions", "quality", "speed"],
  ratio: "16:9",
  invertTime: false,
  autoplay: true,
  /** 使用本地图标与空白视频，避免桌面端依赖 Plyr CDN */
  iconUrl: plyrSprite,
  blankVideo,
  /** 全屏目标设为外层容器，保证错误覆盖层随播放器一起全屏 */
  fullscreen: { container: ".video-player" },
  quality: {
    default: 1080,
    options: [1080, 720, 480, 240],
  },
  i18n: {
    play: t("video.player.play"),
    pause: t("video.player.pause"),
    speed: t("video.player.speed"),
    settings: t("video.player.settings"),
    normal: t("video.player.normal"),
    quality: t("video.player.quality"),
    pip: t("video.player.pip"),
    enterFullscreen: t("video.player.enterFullscreen"),
    exitFullscreen: t("video.player.exitFullscreen"),
    mute: t("video.player.mute"),
    unmute: t("video.player.unmute"),
  },
  tooltips: { controls: true },
};

/** 视频开始播放时暂停音乐，避免与 MV 声音叠加 */
const pauseMusic = (): void => {
  if (status.isPlaying) void playerCore.pause();
};

/** 音乐在视频播放期间才进入播放状态时，同样暂停，避免声音叠加 */
watch(
  () => status.isPlaying,
  (playing) => {
    if (playing && videoPlaying.value) pauseMusic();
  },
);

/** Plyr 类型声明未暴露运行时配置，更新清晰度白名单需直接访问 config */
type PlyrWithConfig = Plyr & { config: Plyr.Options };

/** 按清晰度从高到低排列的播放源 */
const sortedSources = computed(() => [...sources.value].sort((a, b) => b.quality - a.quality));

/** 已尝试失败的清晰度，媒体错误时依次降档 */
const attemptedQualities = new Set<number>();
/** 当前清晰度，媒体错误时 media.currentSrc 可能为空，需自行记录 */
let currentQuality: number | null = null;

/** 应用当前清晰度列表到 Plyr */
const applySource = (): void => {
  const current = videoPlayer.value;
  const data = detail.value;
  if (!current || !data || !sources.value.length) return;
  const sorted = sortedSources.value;
  const qualityOptions = [...new Set(sorted.map((item) => item.quality))];
  /** 清晰度菜单按 config.quality.options 白名单过滤，需同步实际可用档位 */
  const player = current as PlyrWithConfig;
  player.config.quality = {
    ...player.config.quality,
    default: qualityOptions[0] ?? 1080,
    options: qualityOptions,
  };
  current.source = {
    type: "video",
    title: data.title,
    poster: data.cover,
    sources: sorted.map((item) => ({
      src: item.url,
      type: "video/mp4",
      size: item.quality,
    })),
  };
  /** Plyr 可能已按上次选择或默认值选档，优先记录真实档位 */
  const selected = Number((player.config.quality as { selected?: number }).selected);
  currentQuality = Number.isFinite(selected) ? selected : (qualityOptions[0] ?? null);
};

/** 初始化 Plyr */
const initPlayer = (): void => {
  if (!videoRef.value || videoPlayer.value) return;
  const instance = new Plyr(videoRef.value, playerOptions);
  instance.on("playing", () => {
    videoPlaying.value = true;
    sourceError.value = false;
    pauseMusic();
  });
  instance.on("pause", () => {
    videoPlaying.value = false;
  });
  instance.on("ended", () => {
    videoPlaying.value = false;
  });
  instance.on("qualitychange", (event: Event) => {
    const quality = Number((event as CustomEvent<{ quality?: number }>).detail?.quality);
    if (Number.isFinite(quality)) currentQuality = quality;
  });
  /** 媒体加载失败时先自动降档，全部档位都失败再进入可重试错误态 */
  instance.on("error", () => {
    if (videoPlayer.value !== instance) return;
    const quality = Number(instance.quality);
    const failed = Number.isFinite(quality) ? quality : currentQuality;
    if (failed != null) attemptedQualities.add(failed);
    const next = sortedSources.value.find((item) => !attemptedQualities.has(item.quality));
    if (next) {
      currentQuality = next.quality;
      /** 写入实例当前媒体元素：Plyr 换源会重建 video，模板 ref 可能指向已移除的旧节点 */
      const media = (instance as unknown as { media?: HTMLVideoElement & { quality?: number } })
        .media;
      if (media) media.quality = next.quality;
      return;
    }
    videoPlaying.value = false;
    sourceError.value = true;
  });
  videoPlayer.value = instance;
  applySource();
};

/** 全屏时错误覆盖层在 Plyr 焦点循环之外，出错后主动聚焦以便键盘操作 */
let focusBeforeError: HTMLElement | null = null;
watch(sourceError, async (failed) => {
  if (failed) {
    if (!videoPlayer.value?.fullscreen.active) return;
    focusBeforeError =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await nextTick();
    errorOverlayRef.value?.focus();
    return;
  }
  if (focusBeforeError?.isConnected) focusBeforeError.focus();
  focusBeforeError = null;
});

/**
 * 详情中的可用清晰度
 * @param data - 视频详情
 * @returns 清晰度列表
 */
const detailQualities = (data: VideoDetail): number[] =>
  data.qualities.length ? data.qualities.map((item) => item.br) : [1080, 720, 480, 240];

/**
 * 加载播放地址，详情已先行展示
 * @param data - 视频详情
 */
const loadSources = async (data: VideoDetail): Promise<void> => {
  const token = ++sourceToken;
  sourcesLoading.value = true;
  try {
    const list = await getVideoSources(kind.value, videoId.value, detailQualities(data));
    if (token !== sourceToken) return;
    sources.value = list;
    sourceError.value = !list.length;
    if (list.length) applySource();
  } catch {
    if (token === sourceToken) sourceError.value = true;
  } finally {
    if (token === sourceToken) sourcesLoading.value = false;
  }
};

/** 重新获取播放地址并重建播放器，不重新加载详情与评论 */
const retrySources = async (): Promise<void> => {
  const data = detail.value;
  if (!data || sourceRetrying.value) return;
  /** 只推进播放源代次，使在途的 loadSources 结果过期，不影响评论与互动请求 */
  const token = ++sourceToken;
  sourceRetrying.value = true;
  sourceError.value = false;
  videoPlaying.value = false;
  sourcesLoading.value = true;
  attemptedQualities.clear();
  currentQuality = null;
  try {
    const list = await getVideoSources(kind.value, videoId.value, detailQualities(data));
    if (token !== sourceToken) return;
    sources.value = list;
    if (!list.length) {
      sourceError.value = true;
      return;
    }
    /** 完整销毁后重建，避免复用实例累积指向已移除媒体元素的监听器 */
    const player = videoPlayer.value;
    videoPlayer.value = null;
    player?.destroy();
    /** Plyr 销毁后可见节点可能是克隆节点，更新宿主 key 让 Vue 重新挂载 video */
    playerKey.value++;
    await nextTick();
    if (videoRef.value) initPlayer();
    else sourceError.value = true;
  } catch {
    if (token === sourceToken) sourceError.value = true;
  } finally {
    if (token === sourceToken) {
      sourceRetrying.value = false;
      sourcesLoading.value = false;
    }
  }
};

/** 评论分页状态（对齐歌曲评论：按页翻页） */
interface CommentState {
  list: MusicCommentItem[];
  total: number;
  page: number;
  loading: boolean;
  loaded: boolean;
  /** 加载失败信息，用于区分「无评论」与「加载失败」 */
  error: string;
  /** 失败页，重试时回到该页 */
  failedPage: number;
  /** 各页最后一条评论的时间，作为下一页的时间游标 */
  pageLastTimes: number[];
}

type CommentTabKey = "hot" | "new";

const COMMENT_LIMIT = 20;

const commentTab = ref<CommentTabKey>("hot");
const comments = reactive<Record<CommentTabKey, CommentState>>({
  hot: {
    list: [],
    total: 0,
    page: 1,
    loading: false,
    loaded: false,
    error: "",
    failedPage: 1,
    pageLastTimes: [],
  },
  new: {
    list: [],
    total: 0,
    page: 1,
    loading: false,
    loaded: false,
    error: "",
    failedPage: 1,
    pageLastTimes: [],
  },
});
/** 各分类评论请求代次，用于丢弃过期响应 */
const commentRequests: Record<CommentTabKey, number> = { hot: 0, new: 0 };

const commentTabs = computed(() =>
  (["hot", "new"] as CommentTabKey[]).map((key) => ({
    key,
    label: `${t(`video.comments.${key}`)} (${comments[key].total})`,
  })),
);
const activePage = computed(() => comments[commentTab.value]);
/** 按当前分类总数计算页数 */
const commentMaxPage = computed(() =>
  Math.max(1, Math.ceil(activePage.value.total / Math.max(1, COMMENT_LIMIT))),
);

/** 重置评论分页 */
const resetComments = (): void => {
  for (const key of ["hot", "new"] as CommentTabKey[]) {
    commentRequests[key] += 1;
    const state = comments[key];
    state.list = [];
    state.total = 0;
    state.page = 1;
    state.loading = false;
    state.loaded = false;
    state.error = "";
    state.failedPage = 1;
    state.pageLastTimes = [];
  }
  commentTab.value = "hot";
};

/**
 * 加载视频评论
 * @param tab - 评论分类
 * @param page - 页码
 * @param refresh - 是否绕过响应缓存
 */
const loadComments = async (tab: CommentTabKey, page = 1, refresh = false): Promise<void> => {
  const state = comments[tab];
  if (!videoId.value || state.loading) return;
  const token = loadToken;
  const request = ++commentRequests[tab];
  state.loading = true;
  state.error = "";
  try {
    const offset = (page - 1) * COMMENT_LIMIT;
    /** 最新评论接口的 offset 上限为 5000，超出后改用目标页前页最后一条评论的时间游标 */
    const before = tab === "new" && offset >= 5000 ? (state.pageLastTimes[page - 1] ?? 0) : 0;
    const data = await getVideoComments(
      kind.value,
      videoId.value,
      before ? 0 : offset,
      COMMENT_LIMIT,
      tab === "hot",
      refresh,
      before,
    );
    if (token !== loadToken || request !== commentRequests[tab]) return;
    state.list = data.list;
    state.total = data.total;
    state.page = page;
    state.loaded = true;
    /** 刷新后旧页游标失效，需从最新一页重新建立 */
    if (refresh) state.pageLastTimes = [];
    const lastTime = data.list[data.list.length - 1]?.time;
    if (lastTime) state.pageLastTimes[page] = lastTime;
  } catch (err) {
    if (token !== loadToken || request !== commentRequests[tab]) return;
    state.error = err instanceof Error && err.message ? err.message : t("video.comments.failed");
    state.failedPage = page;
    toast.error(state.error);
  } finally {
    if (token === loadToken && request === commentRequests[tab]) state.loading = false;
  }
};

/** 重试上一次失败的评论页 */
const retryComments = (): void => {
  const state = comments[commentTab.value];
  void loadComments(commentTab.value, state.failedPage);
};

/** 刷新评论（与歌曲评论一致，同时重拉两个分类的首屏以刷新 tab 计数） */
const refreshComments = async (): Promise<void> => {
  for (const key of ["hot", "new"] as CommentTabKey[]) {
    /** 使在途请求失效并解除 loading 占用，保证刷新可以覆盖进行中的加载 */
    commentRequests[key] += 1;
    comments[key].loading = false;
    comments[key].loaded = false;
  }
  if (commentTab.value !== "hot") commentTab.value = "hot";
  await Promise.all((["hot", "new"] as CommentTabKey[]).map((key) => loadComments(key, 1, true)));
};

/** 切换评论分类时按需加载 */
watch(commentTab, (tab) => {
  if (!comments[tab].loaded) void loadComments(tab, 1);
});

/**
 * 切换评论页码
 * @param delta - 相对当前页的偏移，-1 为上一页，1 为下一页
 */
const changeCommentPage = async (delta: number): Promise<void> => {
  const next = Math.min(commentMaxPage.value, Math.max(1, activePage.value.page + delta));
  if (next === activePage.value.page) return;
  await loadComments(commentTab.value, next);
};

/**
 * 加载相关推荐（按歌手拉取同歌手 MV，接口未个性化时 simi_mv 恒定返回同一组访谈）
 * @param token - 加载代次，用于丢弃切换视频后的旧响应
 * @param artistId - 当前视频的歌手 id，缺失时走通用相关接口
 */
const loadRelated = async (token: number, artistId?: string): Promise<void> => {
  try {
    const items = await getRelatedVideos(kind.value, videoId.value, artistId);
    if (token !== loadToken) return;
    related.value = items.map(videoToCoverItem);
  } catch {
    related.value = [];
  }
};

/**
 * 拉取视频详情、播放地址、相关推荐与热门评论
 */
const loadVideo = async (): Promise<void> => {
  const token = ++loadToken;
  /** 切视频或切账号时推进播放源代次，使上一个视频的在途播放源请求失效 */
  sourceToken++;
  loading.value = true;
  error.value = "";
  sourceError.value = false;
  sourceRetrying.value = false;
  sourcesLoading.value = false;
  videoPlaying.value = false;
  detail.value = null;
  sources.value = [];
  related.value = [];
  descExpanded.value = false;
  attemptedQualities.clear();
  currentQuality = null;
  resetComments();
  /** 视频元素随后会重建，旧实例绑定在已移除的元素上，必须销毁 */
  const player = videoPlayer.value;
  videoPlayer.value = null;
  player?.destroy();
  if (!videoId.value) {
    loading.value = false;
    error.value = t("video.notFound");
    return;
  }
  try {
    const data = await getVideoDetail(kind.value, videoId.value);
    if (token !== loadToken) return;
    detail.value = data;
    loading.value = false;
    /** 视频元素在 loading 结束后才进入 DOM，需等渲染刷新再初始化 */
    void nextTick(initPlayer);
    void loadRelated(token, data.artists[0]?.id);
    void Promise.all((["hot", "new"] as CommentTabKey[]).map((key) => loadComments(key, 1)));
    /** 播放地址逐档请求较慢，独立加载，避免阻塞详情、评论与相关推荐 */
    void loadSources(data);
  } catch (err) {
    if (token !== loadToken) return;
    loading.value = false;
    sourcesLoading.value = false;
    error.value = err instanceof Error && err.message ? err.message : t("video.loadFailed");
  }
};

watch([videoId, kind], loadVideo, { immediate: true });

/** 切换账号后重新加载详情，避免沿用上一个账号的点赞 / 收藏状态 */
watch(accountId, () => {
  void loadVideo();
});

onBeforeUnmount(() => {
  loadToken++;
  sourceToken++;
  videoPlaying.value = false;
  const player = videoPlayer.value;
  videoPlayer.value = null;
  player?.destroy();
});

/** 当前视频的操作键，按视频区分进行中的点赞/收藏 */
const actionKey = computed(() => `${kind.value}:${videoId.value}`);
const likeBusyKeys = reactive(new Set<string>());
const subBusyKeys = reactive(new Set<string>());
const likeBusy = computed(() => likeBusyKeys.has(actionKey.value));
const subBusy = computed(() => subBusyKeys.has(actionKey.value));

const toggleLike = async (): Promise<void> => {
  const current = detail.value;
  const key = actionKey.value;
  if (!current || likeBusyKeys.has(key)) return;
  likeBusyKeys.add(key);
  const token = loadToken;
  const next = !current.liked;
  try {
    const applied = await user.toggleVideoLike(kind.value, videoId.value, next);
    /** 请求期间账号已切换时，不能把旧账号的结果写回当前页面 */
    if (!applied) return;
    /** 切换视频后丢弃过期结果；只更新点赞字段，避免覆盖并发的收藏结果 */
    const latest = detail.value;
    if (token !== loadToken || !latest) return;
    detail.value = {
      ...latest,
      liked: next,
      likedCount: Math.max(0, latest.likedCount + (next ? 1 : -1)),
    };
  } catch (err) {
    if (token !== loadToken) return;
    toast.error(err instanceof Error && err.message ? err.message : t("video.actionFailed"));
  } finally {
    likeBusyKeys.delete(key);
  }
};

/** 收藏状态：接口未返回时以用户收藏列表为准 */
const subscribed = computed(
  () =>
    detail.value?.subscribed ??
    (kind.value === "mv" && user.mvs.some((item) => item.id === videoId.value)),
);

const toggleSubscribe = async (): Promise<void> => {
  const current = detail.value;
  const key = actionKey.value;
  if (!current || subBusyKeys.has(key)) return;
  subBusyKeys.add(key);
  const token = loadToken;
  const next = !subscribed.value;
  try {
    if (kind.value === "mv") {
      const applied = await user.toggleMvSubscribe(videoId.value, next);
      /** 账号切换后排队中的收藏会被跳过，此时不能更新界面状态 */
      if (!applied) return;
    } else {
      const applied = await user.toggleVideoSubscribe(videoId.value, next);
      /** 请求期间账号已切换时，不能把旧账号的结果写回当前页面 */
      if (!applied) return;
    }
    /** 切换视频后丢弃过期结果；只更新收藏字段，避免覆盖并发的点赞结果 */
    const latest = detail.value;
    if (token !== loadToken || !latest) return;
    detail.value = {
      ...latest,
      subscribed: next,
      subCount: Math.max(0, latest.subCount + (next ? 1 : -1)),
    };
  } catch (err) {
    if (token !== loadToken) return;
    toast.error(err instanceof Error && err.message ? err.message : t("video.actionFailed"));
  } finally {
    subBusyKeys.delete(key);
  }
};

/** 分享链接 */
const shareUrl = computed(() => (videoId.value ? getVideoShareUrl(kind.value, videoId.value) : ""));

const share = (): void => {
  void copy(shareUrl.value);
};

/** 打开歌手页 */
const openArtist = (): void => {
  if (!artist.value?.id) return;
  router.push(`/artist/netease/${encodeURIComponent(artist.value.id)}`);
};

/**
 * 打开相关视频
 * @param item - 推荐列表条目；接口未给出类型时按 MV 处理
 */
const openRelated = (item: CoverItem): void => {
  navigateToVideo(item.id, item.videoKind ?? "mv");
};
</script>

<template>
  <div class="h-full overflow-y-auto [scrollbar-gutter:stable]">
    <div
      class="mx-auto flex max-w-[1100px] flex-col gap-6 px-6 pt-6"
      :class="isFloatingBar ? 'pb-28' : 'pb-10'"
    >
      <!-- 加载中 -->
      <div v-if="loading" class="flex min-h-80 items-center justify-center">
        <div class="text-center text-on-surface-variant/60">
          <SLoading class="text-4xl text-primary/70 mb-4 mx-auto block" />
          <div class="text-sm">{{ t("common.loading") }}</div>
        </div>
      </div>
      <!-- 错误态 -->
      <div v-else-if="error" class="flex min-h-80 items-center justify-center">
        <div class="text-center text-red-500/85">
          <IconLucideTriangleAlert class="size-14 mx-auto mb-4 opacity-50" />
          <div class="text-sm font-medium mb-1">{{ t("video.loadFailed") }}</div>
          <div class="text-xs opacity-80 break-all max-w-xs mb-4">{{ error }}</div>
          <SButton type="primary" variant="secondary" :disabled="!videoId" @click="loadVideo">
            <template #icon><IconLucideRefreshCw /></template>
            {{ t("common.retry") }}
          </SButton>
        </div>
      </div>
      <!-- 内容 -->
      <template v-else-if="detailRef">
        <!-- 标题与统计 -->
        <header class="flex flex-col gap-2">
          <h1 class="text-2xl font-bold leading-snug text-on-surface text-balance">
            {{ detailRef.title }}
          </h1>
          <div class="flex flex-wrap items-center gap-4 text-sm text-on-surface-variant/60">
            <span class="flex items-center gap-1.5">
              <IconLucideMessageCircle class="size-4" />
              {{ formatCompact(detailRef.commentCount, locale) }}
            </span>
            <span v-if="publishText" class="flex items-center gap-1.5">
              <IconLucideCalendarDays class="size-4" />
              {{ publishText }}
            </span>
          </div>
        </header>
        <!-- 播放器 -->
        <div
          :key="playerKey"
          class="video-player relative aspect-video w-full overflow-hidden rounded-2xl bg-black"
        >
          <video ref="videoRef" playsinline class="size-full" />
          <div
            v-if="sourcesLoading"
            class="pointer-events-none absolute inset-0 z-[5] flex items-center justify-center bg-black/40"
          >
            <SLoading class="text-3xl text-primary/80" />
          </div>
          <div
            v-if="sourceError"
            ref="errorOverlayRef"
            tabindex="-1"
            class="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/80 px-6 text-center text-white/80 outline-none"
          >
            <IconLucideTriangleAlert class="size-10 opacity-50" />
            <div class="text-sm">{{ t("video.playbackFailed") }}</div>
            <SButton
              type="primary"
              variant="secondary"
              size="small"
              :loading="sourceRetrying"
              @click="retrySources"
            >
              <template #icon><IconLucideRefreshCw /></template>
              {{ t("common.retry") }}
            </SButton>
          </div>
        </div>
        <!-- 歌手与操作 -->
        <div class="flex flex-wrap items-center justify-between gap-4">
          <button
            v-if="artist"
            type="button"
            class="group flex min-w-0 items-center gap-3 rounded-full border-none bg-transparent py-1 pl-1 pr-4 text-left"
            :class="artist.id ? 'transition-colors hover:bg-primary/10' : 'cursor-default'"
            :disabled="!artist.id"
            @click="openArtist"
          >
            <SImg
              :src="artist.avatar"
              :alt="artist.name"
              class="size-10 shrink-0 rounded-full"
              :fallback="artistFallback"
            />
            <span class="min-w-0">
              <span class="block truncate text-sm font-semibold text-on-surface">
                {{ artist.name }}
              </span>
              <span class="block text-xs text-on-surface-variant/50">
                {{ artist.id ? t("video.visitArtist") : t("video.author") }}
              </span>
            </span>
          </button>
          <div class="flex flex-wrap items-center gap-2">
            <SButton
              variant="secondary"
              round
              :loading="likeBusy"
              :disabled="!detailRef"
              @click="toggleLike"
            >
              <template #icon>
                <IconMaterialSymbolsThumbUpRounded
                  v-if="detailRef.liked"
                  class="size-4 text-primary"
                />
                <IconMaterialSymbolsThumbUpOutlineRounded v-else class="size-4" />
              </template>
              {{ formatCompact(detailRef.likedCount, locale) || t("video.like") }}
            </SButton>
            <SButton
              variant="secondary"
              round
              :loading="subBusy"
              :disabled="!detailRef"
              @click="toggleSubscribe"
            >
              <template #icon>
                <IconMaterialSymbolsFavoriteRounded v-if="subscribed" class="size-4 text-primary" />
                <IconMaterialSymbolsFavoriteOutlineRounded v-else class="size-4" />
              </template>
              {{ formatCompact(detailRef.subCount, locale) || t("video.subscribe") }}
            </SButton>
            <SButton variant="secondary" round @click="share">
              <template #icon><IconLucideShare2 class="size-4" /></template>
              {{ formatCompact(detailRef.shareCount, locale) || t("video.share") }}
            </SButton>
          </div>
        </div>
        <!-- 简介与标签（对齐旧版：详情就绪即显示，无简介给占位文案） -->
        <section class="flex flex-col gap-2">
          <button
            v-if="detailRef.description"
            type="button"
            class="block w-full cursor-pointer whitespace-pre-line border-none bg-transparent p-0 text-left text-sm leading-relaxed text-on-surface-variant/70"
            :class="descExpanded ? '' : 'line-clamp-3'"
            :aria-expanded="descExpanded"
            @click="descExpanded = !descExpanded"
          >
            {{ detailRef.description }}
          </button>
          <p v-else class="text-sm text-on-surface-variant/50">
            {{ t("video.noDescription") }}
          </p>
          <div v-if="detailRef.tags.length" class="flex flex-wrap gap-2">
            <STag v-for="tag in detailRef.tags" :key="tag" type="default" round size="small">
              {{ tag }}
            </STag>
          </div>
        </section>
        <!-- 相关推荐 -->
        <section v-if="related.length > 0" class="flex flex-col gap-3">
          <h2 class="text-lg font-semibold text-on-surface">{{ t("video.related") }}</h2>
          <CoverList
            :items="related"
            type="video"
            :min-size="200"
            :virtual="false"
            :gap="16"
            @click="openRelated"
          />
        </section>
        <!-- 评论（内嵌，样式与行为对齐歌曲评论） -->
        <section class="flex flex-col gap-3">
          <div class="flex shrink-0 items-center justify-between gap-3">
            <div class="min-w-0 flex-1">
              <STabs v-model="commentTab" :tabs="commentTabs" type="bar" size="medium" />
            </div>
            <SButton
              variant="ghost"
              circle
              size="small"
              :loading="comments[commentTab].loading"
              @click="refreshComments"
            >
              <template #icon><IconLucideRefreshCw /></template>
            </SButton>
          </div>
          <!-- 评论加载失败（与无评论区分） -->
          <div
            v-if="comments[commentTab].error"
            class="flex flex-col items-start gap-2 rounded-xl bg-red-500/5 px-4 py-3"
          >
            <div class="text-sm text-red-500/85">{{ comments[commentTab].error }}</div>
            <SButton
              size="small"
              variant="secondary"
              :disabled="comments[commentTab].loading"
              @click="retryComments"
            >
              <template #icon><IconLucideRefreshCw /></template>
              {{ t("common.retry") }}
            </SButton>
          </div>
          <!-- 评论列表 -->
          <div v-if="comments[commentTab].list.length > 0" class="flex flex-col gap-1.5">
            <MusicCommentCard
              v-for="comment in comments[commentTab].list"
              :key="comment.id"
              :item="comment"
            />
          </div>
          <!-- 评论空态 / 加载 -->
          <div
            v-else-if="comments[commentTab].loading"
            class="flex flex-col items-center justify-center gap-3 rounded-xl py-10 text-sm text-on-surface-variant/60"
          >
            <SLoading class="size-6 text-primary/70" />
            {{ t("video.comments.loading") }}
          </div>
          <div
            v-else-if="!comments[commentTab].error"
            class="flex flex-col items-center justify-center gap-1 rounded-xl py-10"
          >
            <IconLucideMessageCircleOff class="size-10 opacity-25" />
            <div class="text-sm text-on-surface-variant/50">{{ t("video.comments.empty") }}</div>
          </div>
          <!-- 分页（最新评论多页；热门为单页） -->
          <div
            v-if="commentMaxPage > 1"
            class="flex items-center justify-between text-xs text-on-surface-variant"
          >
            <span>{{ t("comments.page", { page: activePage.page, total: commentMaxPage }) }}</span>
            <div class="flex gap-2">
              <SButton
                size="small"
                variant="secondary"
                :disabled="activePage.page <= 1 || comments[commentTab].loading"
                @click="changeCommentPage(-1)"
              >
                {{ t("common.prev") }}
              </SButton>
              <SButton
                size="small"
                variant="secondary"
                :disabled="activePage.page >= commentMaxPage || comments[commentTab].loading"
                @click="changeCommentPage(1)"
              >
                {{ t("common.next") }}
              </SButton>
            </div>
          </div>
        </section>
      </template>
      <!-- 无数据 -->
      <div v-else class="flex min-h-80 items-center justify-center">
        <div class="text-center text-on-surface-variant/50">
          <IconLucideClapperboard class="size-12 mx-auto mb-3 opacity-30" />
          <div class="text-sm">{{ t("video.empty") }}</div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.video-player {
  --plyr-color-main: rgb(var(--s-primary));
  --plyr-video-background: transparent;
  --plyr-control-radius: 8px;
  --plyr-font-family: inherit;
}

.video-player :deep(.plyr) {
  height: 100%;
  width: 100%;
}

.video-player:fullscreen {
  border-radius: 0;
}

.video-player:fullscreen :deep(.plyr) {
  height: 100%;
  width: 100%;
  border-radius: 0;
}

.video-player :deep(.plyr__control--overlaid) {
  background-color: rgb(var(--s-primary) / 0.26);
  backdrop-filter: blur(10px);
}

.video-player :deep(.plyr__control--overlaid:hover) {
  background-color: rgb(var(--s-primary) / 0.56);
}
</style>
