import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { neteaseCall } from "@/apis/netease";
import type { VideoItem } from "@/types/video";

const cache = vi.hoisted(() => ({
  getItem: vi.fn<(key: string) => Promise<unknown>>(async () => null),
  setItem: vi.fn<(key: string, value: unknown) => Promise<void>>(async () => undefined),
}));

vi.mock("localforage", () => ({
  default: { createInstance: () => cache },
}));

import { useUserStore } from "./user";

const profile = { userId: 1, nickname: "测试用户" };
const song = (id: number) => ({ id, name: String(id), ar: [], al: { id: 0 }, dt: 1000 });
const playlist = { id: 10, name: "我喜欢的音乐", creator: profile };

describe("平台用户会话与喜欢列表", () => {
  const call = vi.fn();
  const clearSession = vi.fn(async () => undefined);
  let bodies: Record<string, Record<string, unknown>>;

  beforeEach(() => {
    setActivePinia(createPinia());
    cache.getItem.mockReset().mockResolvedValue(null);
    cache.setItem.mockClear();
    clearSession.mockClear();
    bodies = {
      login_status: { data: { code: 200, account: { id: 1 }, profile } },
      login_refresh: { code: 200 },
      user_subcount: { code: 200, createdPlaylistCount: 1 },
      user_playlist: { code: 200, playlist: [playlist] },
      likelist: { code: 200, ids: [1, 2] },
      album_sublist: { code: 200, data: [] },
      artist_sublist: { code: 200, data: [] },
      user_level: { code: 200, data: { level: 1 } },
      playlist_detail: {
        code: 200,
        playlist: { ...playlist, trackIds: [{ id: 1 }, { id: 2 }], tracks: [song(1)] },
      },
      song_detail: { code: 200, songs: [] },
      like_v1: { code: 200 },
      song_like: { code: 200 },
    };
    call.mockReset().mockImplementation(async (_platform, name) => ({
      ok: true,
      status: 200,
      body: bodies[name],
    }));
    Object.defineProperty(window, "api", {
      configurable: true,
      value: { apis: { call, clearSession } },
    });
  });

  const loggedInStore = () => {
    const store = useUserStore();
    store.profile = { ...profile };
    store.lastRefreshAt = Date.now();
    return store;
  };

  it("传输层成功包装的登录失效仍然立即清除账号", async () => {
    const store = loggedInStore();
    bodies.user_subcount = { code: 302, msg: "需要登录" };

    await expect(neteaseCall("user_subcount")).rejects.toThrow();

    expect(store.isLoggedIn).toBe(false);
    expect(clearSession).toHaveBeenCalledWith("netease");
    expect(call.mock.calls.some(([, name]) => name === "login_status")).toBe(false);
  });

  it("登录状态查询业务 502 保留离线资料", async () => {
    const store = loggedInStore();
    bodies.login_status = { code: 502, msg: "服务暂时不可用" };

    expect(await store.fetchStatus()).toBe(true);
    expect(store.profile?.userId).toBe(1);
    expect(clearSession).not.toHaveBeenCalled();
  });

  it("游客账号会清掉持久化的旧登录标记", async () => {
    const store = loggedInStore();
    bodies.login_status = { data: { code: 200, account: { anonimous: true }, profile: null } };

    expect(await store.fetchStatus()).toBe(false);
    expect(store.isLoggedIn).toBe(false);
  });

  it("退出后返回的旧内容请求不会恢复收藏", async () => {
    const store = loggedInStore();
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const implementation = call.getMockImplementation()!;
    call.mockImplementation((platform, name, params) =>
      name === "album_sublist" ? pending : implementation(platform, name, params),
    );
    const loading = store.loadContent(1);
    await vi.waitFor(() =>
      expect(call.mock.calls.some(([, name]) => name === "album_sublist")).toBe(true),
    );

    await store.invalidateSession();
    finish({ ok: true, status: 200, body: { code: 200, data: [{ id: 99, name: "旧专辑" }] } });
    await loading;

    expect(store.profile).toBeNull();
    expect(store.albums).toEqual([]);
    expect(store.playlists).toEqual([]);
    expect(store.likedSongIds.size).toBe(0);
  });

  it("歌曲详情缺失不会被当成取消红心", async () => {
    const store = loggedInStore();
    await store.loadContent(1);
    await store.ensureLikedPlaylist();

    expect([...store.likedSongIds]).toEqual(["1", "2"]);
    expect(store.likedPlaylistTracks.map(({ id }) => id)).toEqual(["1"]);
    call.mockClear();
    await store.ensureLikedPlaylist();
    expect(call.mock.calls.filter(([, name]) => name === "playlist_detail")).toHaveLength(0);
  });

  it("再次进入喜欢页会发现外部新增的红心", async () => {
    const store = loggedInStore();
    await store.loadContent(1);
    await store.ensureLikedPlaylist();
    bodies.likelist = { code: 200, ids: [1, 2, 3] };
    bodies.playlist_detail = {
      code: 200,
      playlist: {
        ...playlist,
        trackIds: [{ id: 3 }, { id: 1 }, { id: 2 }],
        tracks: [song(3), song(1)],
      },
    };

    await store.ensureLikedPlaylist();

    expect(store.isLiked("3")).toBe(true);
    expect(store.likedPlaylistTracks.map(({ id }) => id)).toEqual(["3", "1"]);
  });

  it("强制刷新失败时保留原有喜欢曲目", async () => {
    const store = loggedInStore();
    await store.loadContent(1);
    await store.ensureLikedPlaylist();
    bodies.playlist_detail = { code: 502, msg: "网关错误" };

    await store.ensureLikedPlaylist(true);

    expect(store.likedPlaylistTracks.map(({ id }) => id)).toEqual(["1"]);
    expect([...store.likedSongIds]).toEqual(["1", "2"]);
    expect(store.likedPlaylistLoading).toBe(false);
  });

  it("后台旧红心响应不会覆盖刚完成的操作", async () => {
    const store = loggedInStore();
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const implementation = call.getMockImplementation()!;
    call.mockImplementation((platform, name, params) =>
      name === "likelist" ? pending : implementation(platform, name, params),
    );
    const loading = store.loadContent(1);
    await vi.waitFor(() =>
      expect(call.mock.calls.some(([, name]) => name === "likelist")).toBe(true),
    );

    expect(await store.toggleLike("3")).toBe(true);
    finish({ ok: true, status: 200, body: { code: 200, ids: [1, 2] } });
    await loading;

    expect(store.isLiked("3")).toBe(true);
  });

  it("连续触发喜欢同步只发送一组请求", async () => {
    const store = loggedInStore();
    await store.loadContent(1);
    call.mockClear();

    await Promise.all([store.ensureLikedPlaylist(), store.ensureLikedPlaylist()]);

    expect(call.mock.calls.filter(([, name]) => name === "likelist")).toHaveLength(1);
    expect(call.mock.calls.filter(([, name]) => name === "playlist_detail")).toHaveLength(1);
  });

  it("业务 200 直接更新红心和缓存，不要求合成确认字段", async () => {
    const store = loggedInStore();
    bodies.song_like = { code: 200 };
    expect(await store.toggleLike("3")).toBe(true);
    expect(store.isLiked("3")).toBe(true);
    expect(cache.setItem).toHaveBeenCalled();
    expect(call.mock.calls.some(([, name]) => name === "like_v1" || name === "like")).toBe(false);
  });

  it("取消红心依据业务 200 更新状态", async () => {
    const store = loggedInStore();
    store.likedSongIds = new Set(["3"]);
    bodies.song_like = { code: 200 };
    expect(await store.toggleLike("3")).toBe(true);
    expect(store.isLiked("3")).toBe(false);
    expect(call).toHaveBeenCalledWith("netease", "song_like", { id: "3", like: false, uid: 1 });
  });

  it("重复点击同一曲目只发一次收藏写入", async () => {
    const store = loggedInStore();
    let finish!: (value: unknown) => void;
    call.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const first = store.toggleLike("3");
    expect(store.isLiked("3")).toBe(true);
    expect(store.isLikePending("3")).toBe(true);
    expect(await store.toggleLike("3")).toBe(false);
    finish({ ok: true, status: 200, body: { code: 200 } });
    expect(await first).toBe(true);
    expect(call.mock.calls.filter(([, name]) => name === "song_like")).toHaveLength(1);
    expect(store.isLikePending("3")).toBe(false);
  });

  it("旧账号写入完成后不能恢复新账号红心", async () => {
    const store = loggedInStore();
    let finish!: (value: unknown) => void;
    call.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = store.toggleLike("3");
    await store.invalidateSession();
    store.profile = { ...profile, userId: 2 };
    finish({ ok: true, status: 200, body: { code: 200 } });
    expect(await pending).toBe(false);
    expect(store.isLiked("3")).toBe(false);
    expect(cache.setItem.mock.calls.some(([key]) => key === "liked-song-ids")).toBe(false);
  });

  it("会话替换后旧红心请求结束会释放保护并重新同步远端列表", async () => {
    const store = loggedInStore();
    let finish!: (value: unknown) => void;
    call.mockImplementation(async (_platform, name) => {
      if (name === "song_like") {
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pending = store.toggleLike("3");
    store.markSessionReplaced();
    expect(store.isLikePending("3")).toBe(true);

    finish({ ok: false, status: 502, body: { code: 502 }, error: "请求失败" });
    expect(await pending).toBe(false);
    expect(store.isLikePending("3")).toBe(false);
    await vi.waitFor(() =>
      expect(call.mock.calls.some(([, name]) => name === "likelist")).toBe(true),
    );
    expect([...store.likedSongIds]).toEqual(["1", "2"]);
  });

  it("校正期间完成的新红心不会被旧列表响应覆盖", async () => {
    const store = loggedInStore();
    let finishOldLike!: (value: unknown) => void;
    let finishNewLike!: (value: unknown) => void;
    let finishStaleResync!: (value: unknown) => void;
    let likeCount = 0;
    let likelistCount = 0;
    call.mockImplementation(async (_platform, name) => {
      if (name === "song_like") {
        likeCount++;
        return new Promise((resolve) => {
          if (likeCount === 1) finishOldLike = resolve;
          else finishNewLike = resolve;
        });
      }
      if (name === "likelist") {
        likelistCount++;
        if (likelistCount === 1) {
          return new Promise((resolve) => {
            finishStaleResync = resolve;
          });
        }
        return { ok: true, status: 200, body: { code: 200, ids: [1, 2] } };
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const oldLike = store.toggleLike("3");
    store.markSessionReplaced();
    finishOldLike({ ok: false, status: 502, body: { code: 502 } });
    expect(await oldLike).toBe(false);
    await vi.waitFor(() => expect(likelistCount).toBe(1));

    const newLike = store.toggleLike("4");
    finishNewLike({ ok: true, status: 200, body: { code: 200 } });
    expect(await newLike).toBe(true);
    expect(store.isLiked("4")).toBe(true);

    /** 校正请求发出后新红心已结束，返回的旧列表必须丢弃并重新读取 */
    finishStaleResync({ ok: true, status: 200, body: { code: 200, ids: ["3"] } });
    await vi.waitFor(() => expect(likelistCount).toBe(2));
    await vi.waitFor(() => expect([...store.likedSongIds]).toEqual(["1", "2"]));
  });

  it("红心校正请求失败后会退避重试", async () => {
    vi.useFakeTimers();
    try {
      const store = loggedInStore();
      let finishLike!: (value: unknown) => void;
      let likelistCount = 0;
      call.mockImplementation(async (_platform, name) => {
        if (name === "song_like") {
          return new Promise((resolve) => {
            finishLike = resolve;
          });
        }
        if (name === "likelist") {
          likelistCount++;
          if (likelistCount === 1) {
            return { ok: false, status: 502, body: { code: 502 }, error: "请求失败" };
          }
          return { ok: true, status: 200, body: { code: 200, ids: [1, 2] } };
        }
        return { ok: true, status: 200, body: bodies[name] };
      });

      const pending = store.toggleLike("3");
      store.markSessionReplaced();
      finishLike({ ok: false, status: 502, body: { code: 502 } });
      expect(await pending).toBe(false);

      await vi.advanceTimersByTimeAsync(0);
      expect(likelistCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(likelistCount).toBe(2);
      expect([...store.likedSongIds]).toEqual(["1", "2"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("会话再次替换时，过期的红心校正会为当前会话重新发起", async () => {
    const store = loggedInStore();
    let finishLike!: (value: unknown) => void;
    let finishFirstLikelist!: (value: unknown) => void;
    let likelistCount = 0;
    call.mockImplementation(async (_platform, name) => {
      if (name === "song_like") {
        return new Promise((resolve) => {
          finishLike = resolve;
        });
      }
      if (name === "likelist") {
        likelistCount++;
        if (likelistCount === 1) {
          return new Promise((resolve) => {
            finishFirstLikelist = resolve;
          });
        }
        return { ok: true, status: 200, body: { code: 200, ids: [1, 2] } };
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pending = store.toggleLike("3");
    store.markSessionReplaced();
    finishLike({ ok: false, status: 502, body: { code: 502 } });
    expect(await pending).toBe(false);
    await vi.waitFor(() => expect(likelistCount).toBe(1));

    store.markSessionReplaced();
    finishFirstLikelist({ ok: true, status: 200, body: { code: 200, ids: [1, 2, 3] } });
    await vi.waitFor(() => expect(likelistCount).toBe(2));
    await vi.waitFor(() => expect([...store.likedSongIds]).toEqual(["1", "2"]));
  });

  it("账号变更前发出的红心请求失败后会使旧列表快照失效", async () => {
    const store = loggedInStore();
    let finishLike!: (value: unknown) => void;
    let finishSnapshot!: (value: unknown) => void;
    let likelistCount = 0;
    call.mockImplementation(async (_platform, name) => {
      if (name === "song_like") {
        return new Promise((resolve) => {
          finishLike = resolve;
        });
      }
      if (name === "likelist") {
        likelistCount++;
        if (likelistCount === 1) {
          return new Promise((resolve) => {
            finishSnapshot = resolve;
          });
        }
        return { ok: true, status: 200, body: { code: 200, ids: [1, 2, 3] } };
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pendingLike = store.toggleLike("3");
    store.markSessionReplaced();
    const loading = store.loadContent(1);
    await vi.waitFor(() => expect(likelistCount).toBe(1));

    finishLike({ ok: true, status: 200, body: { code: 200 } });
    expect(await pendingLike).toBe(false);
    await vi.waitFor(() => expect(likelistCount).toBe(2));
    await vi.waitFor(() => expect([...store.likedSongIds]).toEqual(["1", "2", "3"]));

    finishSnapshot({ ok: true, status: 200, body: { code: 200, ids: [1, 2] } });
    await loading;
    expect([...store.likedSongIds]).toEqual(["1", "2", "3"]);
  });

  it("账号切换后旧账号失败的红心请求不作废新账号的红心列表", async () => {
    const store = loggedInStore();
    let finishLike!: (value: unknown) => void;
    let finishSnap!: (value: unknown) => void;
    call.mockImplementation(async (_platform, name) => {
      if (name === "song_like") {
        return new Promise((resolve) => {
          finishLike = resolve;
        });
      }
      if (name === "likelist") {
        return new Promise((resolve) => {
          finishSnap = resolve;
        });
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pendingLike = store.toggleLike("3");
    bodies.login_status = {
      data: { code: 200, account: { id: 2 }, profile: { userId: 2, nickname: "账号二" } },
    };
    await store.fetchStatus();
    await vi.waitFor(() =>
      expect(call.mock.calls.some(([, name]) => name === "likelist")).toBe(true),
    );

    finishLike({ ok: true, status: 200, body: { code: 500, msg: "操作失败" } });
    expect(await pendingLike).toBe(false);
    finishSnap({ ok: true, status: 200, body: { code: 200, ids: [9, 10] } });

    await vi.waitFor(() => expect([...store.likedSongIds]).toEqual(["9", "10"]));
  });

  it("会话替换校正红心后会刷新已加载的喜欢歌单", async () => {
    const store = loggedInStore();
    await store.loadContent(1);
    await store.ensureLikedPlaylist();
    expect(store.likedPlaylistTracks.map(({ id }) => id)).toEqual(["1"]);

    bodies.likelist = { code: 200, ids: [1, 2, 3] };
    bodies.playlist_detail = {
      code: 200,
      playlist: {
        ...playlist,
        trackIds: [{ id: 1 }, { id: 2 }, { id: 3 }],
        tracks: [song(1), song(3)],
      },
    };
    let finish!: (value: unknown) => void;
    call.mockImplementation(async (_platform, name) => {
      if (name === "song_like") {
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pending = store.toggleLike("4");
    store.markSessionReplaced();
    finish({ ok: false, status: 502, body: { code: 502 }, error: "请求失败" });
    expect(await pending).toBe(false);

    await vi.waitFor(() =>
      expect(store.likedPlaylistTracks.map(({ id }) => id)).toEqual(["1", "3"]),
    );
  });

  it("视频点赞在账号切换后返回未执行", async () => {
    const store = loggedInStore();
    let finish!: (value: unknown) => void;
    call.mockImplementation(async (_platform, name) => {
      if (name === "resource_like") {
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pending = store.toggleVideoLike("mv", "123", true);
    store.markSessionReplaced();
    finish({ ok: true, status: 200, body: { code: 200 } });

    expect(await pending).toBe(false);
    const request = call.mock.calls.find(([, name]) => name === "resource_like");
    expect(request?.[2]).toMatchObject({
      threadId: "R_MV_5_123",
      t: 1,
      _expectedUserId: 1,
    });
  });

  it("401 不会自动改写喜欢歌单", async () => {
    const store = loggedInStore();
    store.playlists = [{ id: "10", name: "我喜欢的音乐" }];
    call.mockResolvedValueOnce({ ok: false, status: 401, body: { code: 401 }, error: "受限" });
    expect(await store.toggleLike("3")).toBe(false);
    expect(call.mock.calls.some(([, name]) => name === "playlist_tracks")).toBe(false);
    expect(store.isLiked("3")).toBe(false);
  });

  it("并行操作不会把另一首在途歌曲写进红心缓存", async () => {
    const store = loggedInStore();
    const finish: Array<(value: unknown) => void> = [];
    call.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
    const first = store.toggleLike("3");
    const second = store.toggleLike("4");
    expect([...store.likedSongIds]).toEqual(["3", "4"]);
    expect(cache.setItem).not.toHaveBeenCalled();
    finish[0]({ ok: true, status: 200, body: { code: 200 } });
    expect(await first).toBe(true);
    const saved = cache.setItem.mock.calls.find(([key]) => key === "liked-song-ids")![1] as {
      ids: string[];
    };
    expect(saved.ids).toEqual(["3"]);
    finish[1]({
      ok: false,
      error: "请求失败",
      status: 502,
      body: { code: 502 },
    });
    expect(await second).toBe(false);
    expect([...store.likedSongIds]).toEqual(["3"]);
  });

  it("添加红心立即生效，失败恢复原状态且不落缓存", async () => {
    const store = loggedInStore();
    let finish!: (value: unknown) => void;
    call.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const pending = store.toggleLike("3");
    expect(store.isLiked("3")).toBe(true);
    expect(cache.setItem).not.toHaveBeenCalled();

    finish({ ok: false, status: 502, body: { code: 502 }, error: "请求失败" });
    expect(await pending).toBe(false);
    expect(store.isLiked("3")).toBe(false);
    expect(store.isLikePending("3")).toBe(false);
    expect(cache.setItem).not.toHaveBeenCalled();
  });

  it("取消红心立即生效，失败恢复红心和喜欢列表", async () => {
    const store = loggedInStore();
    store.likedSongIds = new Set(["3"]);
    store.likedPlaylistTracks = [
      { id: "3", title: "3", source: "netease", artists: [], duration: 1000 },
    ];
    let finish!: (value: unknown) => void;
    call.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const pending = store.toggleLike("3");
    expect(store.isLiked("3")).toBe(false);

    finish({ ok: false, status: 502, body: { code: 502 }, error: "请求失败" });
    expect(await pending).toBe(false);
    expect(store.isLiked("3")).toBe(true);
    expect(store.likedPlaylistTracks.map(({ id }) => id)).toEqual(["3"]);
    expect(cache.setItem).not.toHaveBeenCalled();
  });

  it("并行取消未完成时，其他歌曲成功的缓存仍保留原红心", async () => {
    const store = loggedInStore();
    store.likedSongIds = new Set(["1"]);
    const finish: Array<(value: unknown) => void> = [];
    call.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
    const removing = store.toggleLike("1");
    const adding = store.toggleLike("3");
    expect([...store.likedSongIds]).toEqual(["3"]);

    finish[1]({ ok: true, status: 200, body: { code: 200 } });
    expect(await adding).toBe(true);
    const saved = cache.setItem.mock.calls.find(([key]) => key === "liked-song-ids")![1] as {
      ids: string[];
    };
    expect(new Set(saved.ids)).toEqual(new Set(["1", "3"]));

    finish[0]({ ok: false, status: 502, body: { code: 502 }, error: "请求失败" });
    expect(await removing).toBe(false);
    expect(new Set(store.likedSongIds)).toEqual(new Set(["1", "3"]));
  });

  it("收藏期间新发起的内容同步不会覆盖红心或保存临时状态", async () => {
    const store = loggedInStore();
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => (finish = resolve));
    const implementation = call.getMockImplementation()!;
    call.mockImplementation((platform, name, params) =>
      name === "song_like" ? pending : implementation(platform, name, params),
    );
    cache.getItem.mockImplementation(async (key) =>
      key === "liked-song-ids" ? { userId: 1, ids: ["1", "2"], cachedAt: 0 } : null,
    );
    const liking = store.toggleLike("3");

    await store.loadContent(1);
    expect(store.isLiked("3")).toBe(true);
    expect(cache.setItem.mock.calls.some(([key]) => key === "liked-song-ids")).toBe(false);

    finish({ ok: true, status: 200, body: { code: 200 } });
    expect(await liking).toBe(true);
    expect(store.isLiked("3")).toBe(true);
  });

  it("旧账号的失败不能回滚新账号红心或释放新账号的在途保护", async () => {
    const store = loggedInStore();
    const finish: Array<(value: unknown) => void> = [];
    call.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
    const oldRequest = store.toggleLike("3");
    store.clearContent();
    store.profile = { ...profile, userId: 2 };
    const newRequest = store.toggleLike("3");
    expect(store.isLiked("3")).toBe(true);

    finish[0]({ ok: false, status: 502, body: { code: 502 }, error: "请求失败" });
    expect(await oldRequest).toBe(false);
    expect(store.isLiked("3")).toBe(true);
    expect(store.isLikePending("3")).toBe(true);
    expect(await store.toggleLike("3")).toBe(false);

    finish[1]({ ok: true, status: 200, body: { code: 200 } });
    expect(await newRequest).toBe(true);
    expect(store.isLikePending("3")).toBe(false);
    expect(call.mock.calls.filter(([, name]) => name === "song_like")).toHaveLength(2);
  });

  it("加入喜欢歌单逐曲提交，部分失败只保存已成功的歌曲", async () => {
    const store = loggedInStore();
    store.playlists = [{ id: "10", name: "我喜欢的音乐" }];
    const implementation = call.getMockImplementation()!;
    call.mockImplementation((platform, name, params) => {
      if (name === "song_like" && params.id === "4") {
        return Promise.resolve({ ok: false, status: 502, body: { code: 502 }, error: "请求失败" });
      }
      return implementation(platform, name, params);
    });
    await expect(store.addTracksToPlaylist("10", ["3", "4"])).rejects.toThrow("请求失败");
    expect([...store.likedSongIds]).toEqual(["3"]);
    expect(call.mock.calls.some(([, name]) => name === "playlist_tracks")).toBe(false);
  });

  it("从喜欢歌单移除歌曲复用成功的取消红心流程", async () => {
    const store = loggedInStore();
    store.playlists = [{ id: "10", name: "我喜欢的音乐" }];
    store.likedSongIds = new Set(["3"]);
    bodies.song_like = { code: 200 };
    await store.removeTracksFromPlaylist("10", ["3", "3"]);
    expect(store.isLiked("3")).toBe(false);
    expect(call.mock.calls.filter(([, name]) => name === "song_like")).toHaveLength(1);
    expect(call.mock.calls.some(([, name]) => name === "playlist_tracks")).toBe(false);
  });

  it("后续收藏失败不会夺走前序取消收藏的本地回退路径", async () => {
    const store = loggedInStore();
    const mv: VideoItem = {
      id: "m1",
      kind: "mv",
      title: "MV",
      playCount: 0,
      duration: 1000,
      artists: [],
    };
    store.mvs = [mv];
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });
    call.mockImplementation(async (_platform, name, params) => {
      if (name === "mv_sub") {
        if (params?.t !== 1) {
          markAStarted();
          await gateA;
          return { ok: true, status: 200, body: { code: 200 } };
        }
        return { ok: true, status: 200, body: { code: 500 } };
      }
      if (name === "mv_sublist") {
        return { ok: false, status: 500, body: { code: 500 }, error: "请求失败" };
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pendingA = store.toggleMvSubscribe("m1", false);
    await aStarted;
    const pendingB = store.toggleMvSubscribe("m1", true);
    const expectationB = expect(pendingB).rejects.toThrow();
    releaseA();
    await pendingA;
    await expectationB;

    expect(store.mvs.some((item) => item.id === "m1")).toBe(false);
  });

  it("账号切换后排队中的收藏返回未执行", async () => {
    const store = loggedInStore();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });
    call.mockImplementation(async (_platform, name) => {
      if (name === "mv_sub") {
        markAStarted();
        await gateA;
        return { ok: true, status: 200, body: { code: 200 } };
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pendingA = store.toggleMvSubscribe("m1", true);
    await aStarted;
    const pendingB = store.toggleMvSubscribe("m1", false);
    const resultA = expect(pendingA).resolves.toBe(false);
    const resultB = expect(pendingB).resolves.toBe(false);
    store.clearContent();
    releaseA();

    await resultA;
    await resultB;
    expect(call.mock.calls.filter(([, name]) => name === "mv_sub")).toHaveLength(1);
  });

  it("会话替换后排队中的收藏返回未执行", async () => {
    const store = loggedInStore();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });
    call.mockImplementation(async (_platform, name) => {
      if (name === "mv_sub") {
        markAStarted();
        await gateA;
        return { ok: true, status: 200, body: { code: 200 } };
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pendingA = store.toggleMvSubscribe("m1", true);
    await aStarted;
    const pendingB = store.toggleMvSubscribe("m1", false);
    const resultA = expect(pendingA).resolves.toBe(false);
    const resultB = expect(pendingB).resolves.toBe(false);
    store.markSessionReplaced();
    releaseA();

    await resultA;
    await resultB;
    expect(call.mock.calls.filter(([, name]) => name === "mv_sub")).toHaveLength(1);
  });

  it("全量刷新提交的列表不会被在途收藏同步覆盖", async () => {
    const store = loggedInStore();
    const makeMv = (id: string): VideoItem => ({
      id,
      kind: "mv",
      title: id,
      playCount: 0,
      duration: 1000,
      artists: [],
    });
    store.mvs = [makeMv("m1"), makeMv("m2")];
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });
    let sublistCalls = 0;
    call.mockImplementation(async (_platform, name) => {
      if (name === "mv_sub") return { ok: true, status: 200, body: { code: 200 } };
      if (name === "mv_sublist") {
        sublistCalls += 1;
        if (sublistCalls === 1) {
          markAStarted();
          await gateA;
          return {
            ok: true,
            status: 200,
            body: {
              code: 200,
              data: [{ id: "m1", name: "m1", duration: 1000 }],
              count: 1,
              hasMore: false,
            },
          };
        }
        return {
          ok: true,
          status: 200,
          body: {
            code: 200,
            data: [{ id: "m2", name: "m2", duration: 1000 }],
            count: 1,
            hasMore: false,
          },
        };
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pendingA = store.toggleMvSubscribe("m1", true);
    await aStarted;
    await store.loadContent(1);
    await vi.waitFor(() => expect(store.mvs.map((item) => item.id)).toEqual(["m2"]));

    releaseA();
    await pendingA;

    expect(store.mvs.map((item) => item.id)).toEqual(["m2"]);
  });

  it("较新列表已提交时不再应用旧取消回退", async () => {
    const store = loggedInStore();
    const makeMv = (id: string): VideoItem => ({
      id,
      kind: "mv",
      title: id,
      playCount: 0,
      duration: 1000,
      artists: [],
    });
    store.mvs = [makeMv("m1"), makeMv("m2")];
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });
    let sublistCalls = 0;
    call.mockImplementation(async (_platform, name) => {
      if (name === "mv_sub") return { ok: true, status: 200, body: { code: 200 } };
      if (name === "mv_sublist") {
        sublistCalls += 1;
        if (sublistCalls === 1) {
          markAStarted();
          await gateA;
          return {
            ok: true,
            status: 200,
            body: {
              code: 200,
              data: [{ id: "m2", name: "m2", duration: 1000 }],
              count: 1,
              hasMore: false,
            },
          };
        }
        return {
          ok: true,
          status: 200,
          body: {
            code: 200,
            data: [{ id: "m1", name: "m1", duration: 1000 }],
            count: 1,
            hasMore: false,
          },
        };
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pendingA = store.toggleMvSubscribe("m1", false);
    await aStarted;
    await store.toggleMvSubscribe("m2", false);
    expect(store.mvs.map((item) => item.id)).toEqual(["m1"]);

    releaseA();
    await pendingA;

    expect(store.mvs.map((item) => item.id)).toEqual(["m1"]);
  });

  it("较新列表已提交时旧刷新失败不再回退", async () => {
    const store = loggedInStore();
    const makeMv = (id: string): VideoItem => ({
      id,
      kind: "mv",
      title: id,
      playCount: 0,
      duration: 1000,
      artists: [],
    });
    store.mvs = [makeMv("m1"), makeMv("m2")];
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });
    let sublistCalls = 0;
    call.mockImplementation(async (_platform, name) => {
      if (name === "mv_sub") return { ok: true, status: 200, body: { code: 200 } };
      if (name === "mv_sublist") {
        sublistCalls += 1;
        if (sublistCalls === 1) {
          markAStarted();
          await gateA;
          return { ok: false, status: 500, body: { code: 500 }, error: "请求失败" };
        }
        return {
          ok: true,
          status: 200,
          body: {
            code: 200,
            data: [{ id: "m1", name: "m1", duration: 1000 }],
            count: 1,
            hasMore: false,
          },
        };
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pendingA = store.toggleMvSubscribe("m1", false);
    await aStarted;
    await store.toggleMvSubscribe("m2", false);
    expect(store.mvs.map((item) => item.id)).toEqual(["m1"]);

    releaseA();
    await pendingA;

    expect(store.mvs.map((item) => item.id)).toEqual(["m1"]);
  });

  it("全量刷新提交的列表不会被旧取消回退删除", async () => {
    const store = loggedInStore();
    const makeMv = (id: string): VideoItem => ({
      id,
      kind: "mv",
      title: id,
      playCount: 0,
      duration: 1000,
      artists: [],
    });
    store.mvs = [makeMv("m1"), makeMv("m2")];
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });
    let sublistCalls = 0;
    call.mockImplementation(async (_platform, name) => {
      if (name === "mv_sub") return { ok: true, status: 200, body: { code: 200 } };
      if (name === "mv_sublist") {
        sublistCalls += 1;
        if (sublistCalls === 1) {
          markAStarted();
          await gateA;
          return {
            ok: true,
            status: 200,
            body: {
              code: 200,
              data: [{ id: "m2", name: "m2", duration: 1000 }],
              count: 1,
              hasMore: false,
            },
          };
        }
        if (sublistCalls === 2) {
          return { ok: false, status: 500, body: { code: 500 }, error: "请求失败" };
        }
        return {
          ok: true,
          status: 200,
          body: {
            code: 200,
            data: [{ id: "m1", name: "m1", duration: 1000 }],
            count: 1,
            hasMore: false,
          },
        };
      }
      return { ok: true, status: 200, body: bodies[name] };
    });

    const pendingA = store.toggleMvSubscribe("m1", false);
    await aStarted;
    await store.toggleMvSubscribe("m2", false);
    await store.loadContent(1);
    await vi.waitFor(() => expect(store.mvs.map((item) => item.id)).toEqual(["m1"]));

    releaseA();
    await pendingA;

    expect(store.mvs.map((item) => item.id)).toEqual(["m1"]);
  });
});
