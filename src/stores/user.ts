import localforage from "localforage";
import type { Album, Artist, Playlist, Track } from "@shared/types/player";
import type { UserProfile, UserSubcount } from "@/types/user";
import { clearNeteaseSession, NeteaseApiError, onNeteaseAuthFailure } from "@/apis/netease";
import { isExplicitNeteaseAuthFailure } from "@/apis/neteaseAuth";
import {
  fetchLoginStatus,
  refreshLogin as refreshLoginApi,
  logoutNetease,
} from "@/apis/login/netease";
import {
  fetchLikelist,
  fetchSubcount,
  fetchUserAlbums,
  fetchUserArtists,
  fetchUserLevel,
  fetchUserPlaylists,
  toggleLikeSong,
} from "@/apis/user/netease";
import {
  fetchPlaylist,
  createPlaylist as apiCreatePlaylist,
  deletePlaylist as apiDeletePlaylist,
  updatePlaylistName,
  updatePlaylistDesc,
  addToPlaylist,
  removeFromPlaylist,
  subscribePlaylist,
} from "@/apis/playlist/netease";
import { subscribeAlbum } from "@/apis/album/netease";
import { subscribeArtist } from "@/apis/artist/netease";
import { fetchUserCloud, deleteCloudSongs, matchCloudSong } from "@/apis/cloud/netease";
import { fetchAllSubscribedMvs, setVideoLiked, setVideoSubscribed } from "@/apis/video";
import type { VideoItem, VideoKind } from "@/types/video";

/** 登录 cookie 保活间隔 */
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 红心校正失败后的最大重试次数 */
const LIKED_RESYNC_MAX_RETRIES = 3;
/** 红心校正重试的初始退避时间（毫秒） */
const LIKED_RESYNC_RETRY_BASE_MS = 1000;

/** 「我喜欢的音乐」歌单曲目 */
const LIKED_PLAYLIST_CACHE_KEY = "liked-playlist";
/** 用户红心 id 列表 */
const LIKED_SONG_IDS_CACHE_KEY = "liked-song-ids";
/** 用户歌单元数据列表 */
const PLAYLISTS_CACHE_KEY = "playlists";
/** 云盘曲目缓存 */
const CLOUD_CACHE_KEY = "cloud-tracks";

interface LikedPlaylistCache {
  playlistId: string;
  tracks: Track[];
  trackIds?: string[];
  cachedAt: number;
}

interface LikedSongIdsCache {
  userId: number;
  ids: string[];
  cachedAt: number;
}

interface PlaylistsCache {
  userId: number;
  playlists: Playlist[];
  cachedAt: number;
}

interface CloudCache {
  userId: number;
  tracks: Track[];
  count: number;
  size: number;
  maxSize: number;
  cachedAt: number;
}

const cacheDb = localforage.createInstance({ name: "splayer", storeName: "user-cache" });

const EMPTY_SUBCOUNT: UserSubcount = {
  createdPlaylistCount: 0,
  subPlaylistCount: 0,
  artistCount: 0,
};

export const useUserStore = defineStore(
  "user",
  () => {
    /** 用户基础资料 */
    const profile = ref<UserProfile | null>(null);
    /** 上一次 login_refresh 时间戳（毫秒） */
    const lastRefreshAt = ref<number>(0);
    /** 上一次尝试刷新时间戳（毫秒） */
    let lastRefreshAttemptAt = 0;
    let statusRequestId = 0;
    let contentRequestId = 0;
    let accountVersion = 0;
    /** 登录会话已被替换但内容尚未按新账号重建，此时在途红心请求需要远端校正 */
    let sessionReplaced = false;
    let contentHydrated = false;
    let likedSongIdsVersion = 0;
    /** 收藏 MV 列表代次，避免全量拉取的旧快照覆盖收藏操作结果 */
    let mvListVersion = 0;
    /** 同一 MV 的收藏请求串行执行，避免请求乱序导致本地列表与远端不一致 */
    const mvSubscribeTasks = new Map<string, Promise<boolean>>();
    let likedPlaylistSongIds: string[] | null = null;
    let likedPlaylistSyncPromise: Promise<void> | null = null;
    let invalidationPromise: Promise<void> | null = null;
    /** 仅保留在途曲目的原始状态，用于失败回滚和排除缓存中的临时状态 */
    const pendingLikes = new Map<string, { wasLiked: boolean }>();
    /** 会话替换后重新同步远端红心的单飞请求 */
    let likedResyncPromise: Promise<void> | null = null;
    /** 红心校正失败后的重试次数与定时器 */
    let likedResyncRetryCount = 0;
    let likedResyncRetryTimer: ReturnType<typeof setTimeout> | null = null;
    /** 是否已登录 */
    const isLoggedIn = computed(() => profile.value !== null);
    /** 全部歌单 */
    const playlists = shallowRef<Playlist[]>([]);
    /** 红心歌曲 id 集合 */
    const likedSongIds = shallowRef<Set<string>>(new Set());
    /** 收藏专辑 */
    const albums = shallowRef<Album[]>([]);
    /** 收藏歌手 */
    const artists = shallowRef<Artist[]>([]);
    /** 收藏 MV */
    const mvs = shallowRef<VideoItem[]>([]);
    /** 用户等级 */
    const level = ref<number | undefined>(undefined);
    /** 订阅计数 */
    const subcount = ref<UserSubcount>(EMPTY_SUBCOUNT);
    /** 「我喜欢的音乐」歌单 */
    const likedPlaylistTracks = shallowRef<Track[]>([]);
    /** 是否在拉取歌单曲目 */
    const likedPlaylistLoading = ref(false);
    /** 当前 tracks 关联的 playlistId */
    let currentLikedPlaylistId: string | null = null;
    /** 进行中的拉取 */
    let likedPlaylistAbort: AbortController | null = null;

    /** 云盘曲目 */
    const cloudTracks = shallowRef<Track[]>([]);
    /** 云盘曲目总数（服务端返回，可能 > tracks.length 在拉取过程中） */
    const cloudCount = ref(0);
    /** 已用容量（字节） */
    const cloudSize = ref(0);
    /** 总容量（字节） */
    const cloudMaxSize = ref(0);
    /** 是否在拉取云盘 */
    const cloudLoading = ref(false);
    /** 进行中的云盘拉取 */
    let cloudAbort: AbortController | null = null;

    /** 「我喜欢的音乐」歌单 id */
    const likedPlaylistId = computed<string | null>(() => playlists.value[0]?.id ?? null);

    /** 自建歌单 */
    const createdPlaylists = computed<Playlist[]>(() => {
      const n = subcount.value.createdPlaylistCount || 0;
      if (n <= 0) return playlists.value.slice(0, 1);
      return playlists.value.slice(0, n);
    });

    /** 收藏歌单 */
    const subscribedPlaylists = computed<Playlist[]>(() => {
      const n = subcount.value.createdPlaylistCount || 0;
      return playlists.value.slice(n > 0 ? n : 1);
    });

    /** 是否红心 */
    const isLiked = (trackId: string): boolean => likedSongIds.value.has(trackId);

    /** 持久化已完成的红心状态，在途曲目仍按原始状态保存 */
    const persistLikedSongIds = (): void => {
      const userId = profile.value?.userId;
      if (!userId) return;
      const ids = new Set(likedSongIds.value);
      for (const [trackId, { wasLiked }] of pendingLikes) {
        if (wasLiked) ids.add(trackId);
        else ids.delete(trackId);
      }
      const payload: LikedSongIdsCache = {
        userId,
        ids: [...ids],
        cachedAt: Date.now(),
      };
      cacheDb.setItem(LIKED_SONG_IDS_CACHE_KEY, payload).catch(() => {});
    };

    /**
     * 两组红心 id 是否一致
     * @param ids - 歌曲 id 列表
     */
    const hasSameLikedSongIds = (ids: Iterable<string>): boolean => {
      const next = new Set(ids);
      if (next.size !== likedSongIds.value.size) return false;
      for (const id of next) {
        if (!likedSongIds.value.has(id)) return false;
      }
      return true;
    };

    /** 取消待执行的红心校正重试并重置次数 */
    const clearLikedResyncRetry = (): void => {
      if (likedResyncRetryTimer) {
        clearTimeout(likedResyncRetryTimer);
        likedResyncRetryTimer = null;
      }
      likedResyncRetryCount = 0;
    };

    /**
     * 应用远端红心 id 列表，在途操作结束前保留本地临时状态
     * @param ids - 歌曲 id 列表
     */
    const applyLikedSongIds = (ids: Iterable<string>): void => {
      if (pendingLikes.size > 0) return;
      /** 已应用远端权威列表，无需再等红心请求结束校正 */
      sessionReplaced = false;
      clearLikedResyncRetry();
      const next = [...ids];
      if (hasSameLikedSongIds(next)) return;
      likedSongIds.value = new Set(next);
      persistLikedSongIds();
    };

    /** 当前已加载的喜欢歌单是否与红心 id 集合一致 */
    const isLikedPlaylistFresh = (): boolean =>
      likedPlaylistSongIds !== null && hasSameLikedSongIds(likedPlaylistSongIds);

    /** 清空所有用户内容 */
    const clearContent = (): void => {
      accountVersion++;
      sessionReplaced = false;
      clearLikedResyncRetry();
      pendingLikes.clear();
      contentRequestId++;
      contentHydrated = false;
      likedSongIdsVersion++;
      mvListVersion++;
      likedPlaylistSongIds = null;
      likedPlaylistSyncPromise = null;
      playlists.value = [];
      likedSongIds.value = new Set();
      albums.value = [];
      artists.value = [];
      mvs.value = [];
      level.value = undefined;
      subcount.value = EMPTY_SUBCOUNT;
      likedPlaylistAbort?.abort();
      likedPlaylistTracks.value = [];
      likedPlaylistLoading.value = false;
      currentLikedPlaylistId = null;
      cloudAbort?.abort();
      cloudTracks.value = [];
      cloudCount.value = 0;
      cloudSize.value = 0;
      cloudMaxSize.value = 0;
      cloudLoading.value = false;
    };

    /** 清除渲染端账号状态 */
    const resetAccountState = (): void => {
      profile.value = null;
      lastRefreshAt.value = 0;
      lastRefreshAttemptAt = 0;
      clearContent();
    };

    /**
     * 标记登录会话已被替换，使排队中的账号操作立即失效
     * 保留当前界面数据，等 fetchStatus 返回后再按新账号刷新
     */
    const markSessionReplaced = (): void => {
      accountVersion++;
      sessionReplaced = true;
      clearLikedResyncRetry();
      statusRequestId++;
      contentRequestId++;
      likedSongIdsVersion++;
      mvListVersion++;
    };

    /** 清除失效凭据并切换到游客会话 */
    const invalidateSession = async (): Promise<void> => {
      statusRequestId += 1;
      resetAccountState();
      if (invalidationPromise) return invalidationPromise;
      invalidationPromise = clearNeteaseSession()
        .catch((err) => {
          console.warn("[user] clear expired netease session failed:", err);
        })
        .finally(() => {
          invalidationPromise = null;
        });
      return invalidationPromise;
    };

    /** 从缓存填充喜欢歌单 */
    const hydrateLikedPlaylistFromCache = async (playlistId: string): Promise<void> => {
      try {
        const cached = await cacheDb.getItem<LikedPlaylistCache>(LIKED_PLAYLIST_CACHE_KEY);
        if (currentLikedPlaylistId !== playlistId || !profile.value) return;
        if (cached && cached.playlistId === playlistId) {
          likedPlaylistTracks.value = cached.tracks;
          likedPlaylistSongIds = cached.trackIds ?? null;
        }
      } catch {
        console.error("[user] hydrate liked playlist from cache failed");
      }
    };

    /**
     * 持久化喜欢歌单曲目缓存
     * @param playlistId - 歌单 id
     * @param tracks - 歌单曲目
     */
    const persistLikedPlaylistCache = (playlistId: string, tracks: Track[]): void => {
      const payload: LikedPlaylistCache = {
        playlistId,
        tracks: tracks.map((track) => ({ ...track })),
        trackIds: likedPlaylistSongIds ?? undefined,
        cachedAt: Date.now(),
      };
      cacheDb.setItem(LIKED_PLAYLIST_CACHE_KEY, payload).catch(() => {});
    };

    /** 拉取最新喜欢歌单曲目 */
    const refreshLikedPlaylist = async (playlistId: string): Promise<void> => {
      likedPlaylistAbort?.abort();
      const controller = new AbortController();
      likedPlaylistAbort = controller;
      const likedVersion = likedSongIdsVersion;
      if (likedPlaylistTracks.value.length === 0) likedPlaylistLoading.value = true;
      try {
        const accumulated: Track[] = [];
        let trackIds: string[] = [];
        await fetchPlaylist(playlistId, {
          signal: controller.signal,
          onTrackIds: (ids) => {
            trackIds = ids;
          },
          onBatch: (batch) => {
            if (controller.signal.aborted || likedVersion !== likedSongIdsVersion) return;
            accumulated.push(...batch);
          },
        });
        if (controller.signal.aborted || likedVersion !== likedSongIdsVersion) return;
        likedPlaylistTracks.value = accumulated;
        likedPlaylistSongIds = trackIds;
        persistLikedPlaylistCache(playlistId, accumulated);
      } catch (err) {
        if (!controller.signal.aborted) console.warn("[user] refresh liked playlist failed:", err);
      } finally {
        if (likedPlaylistAbort === controller) likedPlaylistLoading.value = false;
      }
    };

    /**
     * 会话替换后在途红心请求结束，重新读取远端列表校正本地状态
     * @param uid - 当前登录账号 id
     * @param version - 发起同步时的账号代次
     */
    const resyncLikedSongIds = (uid: number, version: number): void => {
      if (likedResyncPromise) return;
      const likedVersion = likedSongIdsVersion;
      likedResyncPromise = (async () => {
        /** 校正期间又有红心操作结束时，需要重新读取而不是丢弃后不管 */
        let stale = false;
        try {
          const ids = await fetchLikelist(uid);
          if (version !== accountVersion || profile.value?.userId !== uid) return;
          if (likedVersion !== likedSongIdsVersion || pendingLikes.size > 0) {
            stale = true;
            return;
          }
          applyLikedSongIds(ids);
          /** 已加载的喜欢歌单可能与校正后的 id 集合不一致，按现有路径重新拉取 */
          const playlistId = likedPlaylistId.value;
          if (playlistId && currentLikedPlaylistId === playlistId && !isLikedPlaylistFresh()) {
            void refreshLikedPlaylist(playlistId);
          }
        } catch (err) {
          console.warn("[user] resync liked songs failed:", err);
          /** 拉取失败时保持待校正状态，按退避间隔重试；用尽后等下一次内容同步兜底 */
          if (
            version === accountVersion &&
            sessionReplaced &&
            pendingLikes.size === 0 &&
            profile.value?.userId === uid &&
            !likedResyncRetryTimer &&
            likedResyncRetryCount < LIKED_RESYNC_MAX_RETRIES
          ) {
            const delay = LIKED_RESYNC_RETRY_BASE_MS * 2 ** likedResyncRetryCount;
            likedResyncRetryCount++;
            likedResyncRetryTimer = setTimeout(() => {
              likedResyncRetryTimer = null;
              if (!sessionReplaced || pendingLikes.size > 0 || !profile.value) return;
              resyncLikedSongIds(profile.value.userId, accountVersion);
            }, delay);
          }
        } finally {
          likedResyncPromise = null;
          /** 仍有待校正状态或本次结果因换号失效，且没有在途红心时重试 */
          const needsResync = stale || version !== accountVersion;
          if (needsResync && sessionReplaced && pendingLikes.size === 0 && profile.value) {
            resyncLikedSongIds(profile.value.userId, accountVersion);
          }
        }
      })();
    };

    /**
     * 进入喜欢歌单时核对远端红心列表，避免外部增删被本地缓存掩盖
     * @param force - 强制刷新曲目
     */
    const ensureLikedPlaylist = (force = false): Promise<void> => {
      if (likedPlaylistSyncPromise) return likedPlaylistSyncPromise;
      const uid = profile.value?.userId;
      const playlistId = likedPlaylistId.value;
      if (!uid || !playlistId) return Promise.resolve();
      const requestId = accountVersion;
      const likedVersion = likedSongIdsVersion;
      const pending = (async () => {
        try {
          const firstVisit = currentLikedPlaylistId !== playlistId;
          if (firstVisit) {
            currentLikedPlaylistId = playlistId;
            likedPlaylistTracks.value = [];
            likedPlaylistSongIds = null;
            await hydrateLikedPlaylistFromCache(playlistId);
          }
          const ids = await fetchLikelist(uid);
          if (
            requestId !== accountVersion ||
            likedVersion !== likedSongIdsVersion ||
            profile.value?.userId !== uid
          )
            return;
          applyLikedSongIds(ids);
          if (force || firstVisit || !isLikedPlaylistFresh())
            await refreshLikedPlaylist(playlistId);
        } catch (err) {
          console.warn("[user] sync liked playlist failed:", err);
        }
      })();
      likedPlaylistSyncPromise = pending;
      void pending.finally(() => {
        if (likedPlaylistSyncPromise === pending) likedPlaylistSyncPromise = null;
      });
      return pending;
    };

    /** 恢复云盘缓存 */
    const hydrateCloudFromCache = async (userId: number): Promise<void> => {
      try {
        const cached = await cacheDb.getItem<CloudCache>(CLOUD_CACHE_KEY);
        if (!cached || cached.userId !== userId || cached.tracks.length === 0) return;
        cloudTracks.value = cached.tracks;
        cloudCount.value = cached.count;
        cloudSize.value = cached.size;
        cloudMaxSize.value = cached.maxSize;
      } catch {
        console.error("[user] hydrate cloud from cache failed");
      }
    };

    /** 把当前云盘状态写回 */
    const persistCloudCache = (): void => {
      const userId = profile.value?.userId;
      if (!userId) return;
      const payload: CloudCache = {
        userId,
        tracks: cloudTracks.value.map((track) => ({ ...track })),
        count: cloudCount.value,
        size: cloudSize.value,
        maxSize: cloudMaxSize.value,
        cachedAt: Date.now(),
      };
      cacheDb.setItem(CLOUD_CACHE_KEY, payload).catch(() => {});
    };

    /** 分页获取云盘全部曲目 */
    const refreshCloud = async (): Promise<void> => {
      cloudAbort?.abort();
      const controller = new AbortController();
      cloudAbort = controller;
      if (cloudTracks.value.length === 0) cloudLoading.value = true;
      try {
        const accumulated: Track[] = [];
        let offset = 0;
        const limit = 500;
        while (true) {
          if (controller.signal.aborted) return;
          const page = await fetchUserCloud(offset, limit);
          if (controller.signal.aborted) return;
          cloudCount.value = page.count;
          cloudSize.value = page.size;
          cloudMaxSize.value = page.maxSize;
          accumulated.push(...page.tracks);
          cloudTracks.value = [...accumulated];
          if (!page.hasMore || page.tracks.length < limit) break;
          offset += page.tracks.length;
        }
        if (!controller.signal.aborted) persistCloudCache();
      } catch (err) {
        console.warn("[user] cloud load failed:", err);
      } finally {
        if (!controller.signal.aborted) cloudLoading.value = false;
      }
    };

    /**
     * 确保云盘曲目已就绪
     * @param force - true 时无论是否有缓存都重新拉取
     */
    const ensureCloud = async (force = false): Promise<void> => {
      const userId = profile.value?.userId;
      if (!userId) return;
      if (!force && cloudTracks.value.length > 0) return;
      if (cloudTracks.value.length === 0) await hydrateCloudFromCache(userId);
      await refreshCloud();
    };

    /**
     * 从云盘删除歌曲
     * @param trackIds - 曲目 id 列表
     */
    const removeCloudTracks = async (trackIds: string[]): Promise<void> => {
      if (trackIds.length === 0) return;
      await deleteCloudSongs(trackIds);
      const removeSet = new Set(trackIds);
      cloudTracks.value = cloudTracks.value.filter((track) => !removeSet.has(track.id));
      cloudCount.value = Math.max(0, cloudCount.value - trackIds.length);
      persistCloudCache();
    };

    /**
     * 纠正云盘歌曲信息匹配
     * @param sid - 原云盘歌曲 ID
     * @param matchedTrack - 验证通过的目标曲目
     */
    const matchCloudTrack = async (sid: string, matchedTrack: Track): Promise<void> => {
      const userId = profile.value?.userId;
      if (!userId) throw new Error("Not logged in");
      await matchCloudSong(userId, sid, matchedTrack.id);
      const nextTrack: Track = { ...matchedTrack, cloud: true };
      cloudTracks.value = cloudTracks.value.map((track) => (track.id === sid ? nextTrack : track));
      persistCloudCache();
    };

    /** 从缓存恢复轻量内容 */
    const hydrateContentFromCache = async (userId: number): Promise<void> => {
      if (contentHydrated) return;
      const version = accountVersion;
      const likedVersion = likedSongIdsVersion;
      try {
        const [cachedIds, cachedPlaylists] = await Promise.all([
          cacheDb.getItem<LikedSongIdsCache>(LIKED_SONG_IDS_CACHE_KEY),
          cacheDb.getItem<PlaylistsCache>(PLAYLISTS_CACHE_KEY),
        ]);
        if (version !== accountVersion || profile.value?.userId !== userId) return;
        contentHydrated = true;
        if (
          cachedIds?.userId === userId &&
          likedVersion === likedSongIdsVersion &&
          pendingLikes.size === 0
        ) {
          likedSongIds.value = new Set(cachedIds.ids);
        }
        if (cachedPlaylists?.userId === userId && playlists.value.length === 0) {
          playlists.value = cachedPlaylists.playlists;
        }
      } catch {
        console.error("[user] hydrate content from cache failed");
      }
    };

    /**
     * 拉取并应用用户歌单
     * @param uid - 用户 ID
     */
    const fetchAndApplyPlaylists = async (uid: number): Promise<void> => {
      const requestId = contentRequestId;
      const sub = await fetchSubcount();
      if (requestId !== contentRequestId || profile.value?.userId !== uid) return;
      subcount.value = sub;
      const total = (sub.createdPlaylistCount || 0) + (sub.subPlaylistCount || 0) || 50;
      const list = await fetchUserPlaylists(uid, total);
      if (requestId !== contentRequestId || profile.value?.userId !== uid) return;
      playlists.value = list;
      const payload: PlaylistsCache = {
        userId: uid,
        playlists: list,
        cachedAt: Date.now(),
      };
      cacheDb.setItem(PLAYLISTS_CACHE_KEY, payload).catch(() => {});
    };

    /**
     * 全量拉取用户内容
     * 并行发起，失败的子任务不会阻塞其他类目
     */
    const loadContent = async (uid: number): Promise<void> => {
      if (!uid || profile.value?.userId !== uid) return;
      const requestId = ++contentRequestId;
      const likedVersion = likedSongIdsVersion;
      /** 递增版本，使在途的收藏列表同步不能覆盖本次全量结果 */
      const mvVersion = ++mvListVersion;
      /** 缓存即时上屏，不阻塞后续网络 */
      await hydrateContentFromCache(uid);
      if (requestId !== contentRequestId || profile.value?.userId !== uid) return;
      /** MV 需全量分页，独立提交以免阻塞其他收藏内容上屏 */
      void fetchAllSubscribedMvs()
        .then((list) => {
          if (
            requestId !== contentRequestId ||
            profile.value?.userId !== uid ||
            mvVersion !== mvListVersion
          ) {
            return;
          }
          mvs.value = list;
        })
        .catch((reason) => console.warn("[user] content load failed:", reason));
      const settled = await Promise.allSettled([
        fetchAndApplyPlaylists(uid),
        fetchLikelist(uid),
        fetchUserAlbums(),
        fetchUserArtists(),
        fetchUserLevel(),
      ]);
      if (requestId !== contentRequestId || profile.value?.userId !== uid) return;
      const [_plRes, likeRes, albumRes, artistRes, levelRes] = settled;
      if (likeRes.status === "fulfilled" && likedVersion === likedSongIdsVersion) {
        applyLikedSongIds(likeRes.value);
      }
      if (albumRes.status === "fulfilled") albums.value = albumRes.value;
      if (artistRes.status === "fulfilled") artists.value = artistRes.value;
      if (levelRes.status === "fulfilled") level.value = levelRes.value;
      for (const result of settled) {
        if (result.status === "rejected") {
          console.warn("[user] content load failed:", result.reason);
        }
      }
      const playlistId = likedPlaylistId.value;
      if (playlistId && currentLikedPlaylistId === playlistId && !isLikedPlaylistFresh()) {
        refreshLikedPlaylist(playlistId);
      }
    };

    /**
     * 乐观更新红心，失败仅回滚当前曲目，成功后再保存稳定状态
     * @param trackId - 曲目全局 ID
     * @param like - 目标红心状态
     */
    const applySongLike = async (trackId: string, like: boolean): Promise<void> => {
      const uid = profile.value?.userId;
      if (!uid) throw new Error("请先登录音乐平台");
      if (pendingLikes.has(trackId)) throw new Error("该曲目的红心操作正在进行");
      const operation = { wasLiked: likedSongIds.value.has(trackId) };
      pendingLikes.set(trackId, operation);
      const requestId = accountVersion;
      likedSongIdsVersion++;
      const next = new Set(likedSongIds.value);
      if (like) next.add(trackId);
      else next.delete(trackId);
      likedSongIds.value = next;
      try {
        await toggleLikeSong(trackId, like, uid);
        if (requestId !== accountVersion || !profile.value) {
          throw new Error("平台账号已变更");
        }
        likedSongIdsVersion++;
        pendingLikes.delete(trackId);
        persistLikedSongIds();
        if (!like) {
          likedPlaylistTracks.value = likedPlaylistTracks.value.filter(
            (track) => track.id !== trackId,
          );
        }
      } catch (err) {
        /** 仅当当前操作仍在进行中时才使旧列表快照失效；账号已切换时 clearContent 已清空在途操作，不应作废新账号的列表 */
        if (pendingLikes.get(trackId) === operation) likedSongIdsVersion++;
        if (requestId === accountVersion) {
          const rollback = new Set(likedSongIds.value);
          if (operation.wasLiked) rollback.add(trackId);
          else rollback.delete(trackId);
          likedSongIds.value = rollback;
        }
        throw err;
      } finally {
        if (pendingLikes.get(trackId) === operation) pendingLikes.delete(trackId);
        /** 会话替换后旧请求不会再回滚界面，所有在途红心结束后用远端列表校正 */
        if (sessionReplaced && pendingLikes.size === 0 && profile.value) {
          resyncLikedSongIds(profile.value.userId, accountVersion);
        }
      }
    };

    /**
     * 切换红心状态
     * @param trackId - 曲目全局 ID
     * @returns 请求是否成功
     */
    const toggleLike = async (trackId: string): Promise<boolean> => {
      if (!profile.value || pendingLikes.has(trackId)) return false;
      const version = accountVersion;
      try {
        await applySongLike(trackId, !likedSongIds.value.has(trackId));
        const playlistId = likedPlaylistId.value;
        if (playlistId && currentLikedPlaylistId === playlistId)
          void refreshLikedPlaylist(playlistId);
        return true;
      } catch (err) {
        if (version !== accountVersion || !profile.value) return false;
        console.warn("[user] toggle like failed:", err);
        return false;
      }
    };

    /** 重新获取歌单列表 */
    const refreshPlaylists = async (): Promise<void> => {
      const uid = profile.value?.userId;
      if (!uid) return;
      try {
        await fetchAndApplyPlaylists(uid);
      } catch (err) {
        console.warn("[user] refreshPlaylists failed:", err);
      }
    };

    /**
     * 新建歌单
     * @param name - 歌单名称
     * @param privacy - 歌单隐私设置，0 为公开，10 为私密
     */
    const createPlaylist = async (name: string, privacy: 0 | 10 = 0): Promise<Playlist> => {
      const created = await apiCreatePlaylist(name, privacy);
      await refreshPlaylists();
      return created;
    };

    /**
     * 删除自建歌单
     * @param id - 歌单 ID
     */
    const deletePlaylist = async (id: string): Promise<void> => {
      await apiDeletePlaylist(id);
      await refreshPlaylists();
    };

    /**
     * 改歌单名/描述
     * @param id - 歌单 ID
     * @param data - 包含要更新的名称和描述
     */
    const updatePlaylist = async (
      id: string,
      data: { name?: string; description?: string },
    ): Promise<void> => {
      const tasks: Promise<void>[] = [];
      if (typeof data.name === "string") tasks.push(updatePlaylistName(id, data.name));
      if (typeof data.description === "string")
        tasks.push(updatePlaylistDesc(id, data.description));
      if (tasks.length === 0) return;
      await Promise.all(tasks);
      await refreshPlaylists();
    };

    /**
     * 加歌到歌单
     * @param playlistId - 歌单 ID
     * @param trackIds - 曲目 ID 列表
     * @returns 成功添加的曲目数量
     */
    const addTracksToPlaylist = async (playlistId: string, trackIds: string[]): Promise<number> => {
      const version = accountVersion;
      if (playlistId === likedPlaylistId.value) {
        const ids = [...new Set(trackIds)];
        try {
          for (const id of ids) {
            if (version !== accountVersion) throw new Error("平台账号已变更");
            await applySongLike(id, true);
          }
          await refreshPlaylists();
          return ids.length;
        } finally {
          if (version === accountVersion && currentLikedPlaylistId === playlistId) {
            void refreshLikedPlaylist(playlistId);
          }
        }
      }
      const count = await addToPlaylist(playlistId, trackIds);
      if (version !== accountVersion) return count;
      if (count <= 0) return 0;
      await refreshPlaylists();
      return count;
    };

    /**
     * 从歌单移除曲目
     * @param playlistId - 歌单 ID
     * @param trackIds - 曲目 ID 列表
     */
    const removeTracksFromPlaylist = async (
      playlistId: string,
      trackIds: string[],
    ): Promise<void> => {
      const version = accountVersion;
      if (playlistId === likedPlaylistId.value) {
        try {
          for (const id of new Set(trackIds)) {
            if (version !== accountVersion) throw new Error("平台账号已变更");
            await applySongLike(id, false);
          }
          await refreshPlaylists();
          return;
        } finally {
          if (version === accountVersion && currentLikedPlaylistId === playlistId) {
            void refreshLikedPlaylist(playlistId);
          }
        }
      }
      await removeFromPlaylist(playlistId, trackIds);
      if (version !== accountVersion) return;
      await refreshPlaylists();
    };

    /** 订阅 / 取消订阅他人歌单 */
    const togglePlaylistSubscribe = async (
      playlistId: string,
      subscribe: boolean,
    ): Promise<void> => {
      await subscribePlaylist(playlistId, subscribe);
      await refreshPlaylists();
    };

    /** 收藏 / 取消收藏专辑 */
    const toggleAlbumSubscribe = async (albumId: string, subscribe: boolean): Promise<void> => {
      await subscribeAlbum(albumId, subscribe);
      albums.value = await fetchUserAlbums();
    };

    /** 收藏 / 取消收藏歌手 */
    const toggleArtistSubscribe = async (artistId: string, subscribe: boolean): Promise<void> => {
      await subscribeArtist(artistId, subscribe);
      artists.value = await fetchUserArtists();
    };

    /**
     * 收藏 / 取消收藏 MV
     * @returns 是否实际执行了收藏请求（账号切换后排队中的操作会被跳过）
     */
    const toggleMvSubscribe = (mvId: string, subscribe: boolean): Promise<boolean> => {
      const version = accountVersion;
      /** 入队时绑定账号，主进程据此拒绝会话被替换后才发出的旧请求 */
      const expectedUserId = profile.value?.userId;
      const previous = mvSubscribeTasks.get(mvId) ?? Promise.resolve();
      const task = previous
        /** 前序请求失败不影响后续操作，错误仍由各自的返回值抛出 */
        .catch(() => {})
        .then(async () => {
          if (version !== accountVersion) return false;
          if (!expectedUserId) throw new Error("请先登录音乐平台");
          await setVideoSubscribed("mv", mvId, subscribe, expectedUserId);
          if (version !== accountVersion) return false;
          /** 使在途的全量拉取失效，避免旧快照覆盖本次结果 */
          const listVersion = ++mvListVersion;
          /** 取消成功立即本地移除，列表同步失败时不会残留 */
          if (!subscribe) mvs.value = mvs.value.filter((item) => item.id !== mvId);
          try {
            const list = await fetchAllSubscribedMvs();
            if (version === accountVersion && listVersion === mvListVersion) mvs.value = list;
          } catch (err) {
            /** 收藏已生效，列表同步失败不回滚，待下次内容同步恢复 */
            console.warn("[user] refresh subscribed mvs failed:", err);
          }
          return version === accountVersion;
        });
      mvSubscribeTasks.set(mvId, task);
      return task.finally(() => {
        if (mvSubscribeTasks.get(mvId) === task) mvSubscribeTasks.delete(mvId);
      });
    };

    /**
     * 收藏 / 取消收藏普通视频
     * @param videoId - 视频 id
     * @param subscribe - 目标收藏状态
     * @returns 请求完成时账号是否未切换
     */
    const toggleVideoSubscribe = async (videoId: string, subscribe: boolean): Promise<boolean> => {
      const version = accountVersion;
      const expectedUserId = profile.value?.userId;
      if (!expectedUserId) throw new Error("请先登录音乐平台");
      await setVideoSubscribed("video", videoId, subscribe, expectedUserId);
      return version === accountVersion;
    };

    /**
     * 点赞 / 取消点赞视频
     * @param kind - 视频类型
     * @param videoId - 视频 id
     * @param liked - 目标点赞状态
     * @returns 请求完成时账号是否未切换
     */
    const toggleVideoLike = async (
      kind: VideoKind,
      videoId: string,
      liked: boolean,
    ): Promise<boolean> => {
      const version = accountVersion;
      const expectedUserId = profile.value?.userId;
      if (!expectedUserId) throw new Error("请先登录音乐平台");
      await setVideoLiked(kind, videoId, liked, expectedUserId);
      return version === accountVersion;
    };

    /** 同步用户内容 */
    const syncContent = (uid: number | undefined): void => {
      if (uid) void loadContent(uid);
      else clearContent();
    };

    /** 续期 cookie */
    const refresh = async (): Promise<void> => {
      const version = accountVersion;
      lastRefreshAttemptAt = Date.now();
      try {
        const renewed = await refreshLoginApi();
        if (renewed && version === accountVersion && profile.value) {
          lastRefreshAt.value = Date.now();
        }
      } catch (err) {
        console.warn("[user] refresh netease session failed:", err);
      }
    };

    /** 校验 cookie 并同步最新 profile 与用户内容 */
    const fetchStatus = async (reloadContent = true): Promise<boolean> => {
      const requestId = ++statusRequestId;
      try {
        const latest = await fetchLoginStatus();
        if (requestId !== statusRequestId) return profile.value !== null;
        if (latest) {
          const previousUserId = profile.value?.userId;
          profile.value = latest;
          if (previousUserId && previousUserId !== latest.userId) clearContent();
          if (reloadContent || previousUserId !== latest.userId) syncContent(latest.userId);
          const lastRefresh = Math.max(lastRefreshAt.value, lastRefreshAttemptAt);
          if (Date.now() - lastRefresh > REFRESH_INTERVAL_MS) void refresh();
          return true;
        }
        await invalidateSession();
        return false;
      } catch (err) {
        if (requestId !== statusRequestId) return profile.value !== null;
        if (
          err instanceof NeteaseApiError &&
          isExplicitNeteaseAuthFailure({
            status: err.status,
            body: err.body,
            message: err.message,
          })
        ) {
          await invalidateSession();
          return false;
        }
        /** 网络失败保留缓存的 profile，不强制登出（离线可用性） */
        return profile.value !== null;
      }
    };

    onNeteaseAuthFailure(() => {
      void invalidateSession();
    });

    /** 登出 */
    const logout = async (): Promise<void> => {
      try {
        await logoutNetease();
      } catch {
        console.error("[user] logout failed");
      }
      await invalidateSession();
    };

    return {
      profile,
      lastRefreshAt,
      isLoggedIn,
      fetchStatus,
      invalidateSession,
      markSessionReplaced,
      logout,

      playlists,
      likedSongIds,
      albums,
      artists,
      mvs,
      level,
      subcount,
      likedPlaylistId,
      likedPlaylistTracks,
      likedPlaylistLoading,
      createdPlaylists,
      subscribedPlaylists,
      isLiked,
      loadContent,
      toggleLike,
      isLikePending: (trackId: string): boolean => pendingLikes.has(trackId),
      ensureLikedPlaylist,
      clearContent,

      cloudTracks,
      cloudCount,
      cloudSize,
      cloudMaxSize,
      cloudLoading,
      ensureCloud,
      refreshCloud,
      removeCloudTracks,
      matchCloudTrack,

      createPlaylist,
      deletePlaylist,
      updatePlaylist,
      addTracksToPlaylist,
      removeTracksFromPlaylist,
      togglePlaylistSubscribe,
      toggleAlbumSubscribe,
      toggleArtistSubscribe,
      toggleMvSubscribe,
      toggleVideoSubscribe,
      toggleVideoLike,
    };
  },
  {
    persist: {
      storage: localStorage,
      pick: ["profile", "lastRefreshAt", "level"],
    },
  },
);
