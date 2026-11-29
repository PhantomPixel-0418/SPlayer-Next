import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  likelist: vi.fn(),
  scrobble_v1: vi.fn(),
  record_recent_song: vi.fn(),
  user_record: vi.fn(),
  search: vi.fn(),
  login_status: vi.fn(),
  login_refresh: vi.fn(),
  mv_sub: vi.fn(),
  song_like: vi.fn(),
  artist_sub: vi.fn(),
  album_sub: vi.fn(),
  playlist_subscribe: vi.fn(),
  playlist_tracks: vi.fn(),
  getSessionCookies: vi.fn(() => ({ MUSIC_U: "test-session" })),
  saveSessionCookies: vi.fn(),
  clearSessionCookies: vi.fn(),
}));

vi.mock("@main/database/sessions", () => api);
vi.mock("@main/store", () => ({ store: { get: () => false } }));
vi.mock("@main/utils/logger", () => ({ neteaseLog: { info: vi.fn() } }));
vi.mock("./core/request", () => ({ createRequest: vi.fn() }));
vi.mock("./core/xeapi", () => ({ resetXeapiKey: vi.fn() }));
vi.mock("./core/webClient", () => ({ resetWebClientSession: vi.fn() }));
vi.mock("./core/device", () => ({
  getAnonymousToken: () => "",
  getDeviceId: () => "test-device",
  setAnonymousToken: vi.fn(),
  setDeviceId: vi.fn(),
}));
vi.mock("./modules", () => ({
  modules: {
    likelist: api.likelist,
    scrobble_v1: api.scrobble_v1,
    record_recent_song: api.record_recent_song,
    user_record: api.user_record,
    search: api.search,
    login_status: api.login_status,
    login_refresh: api.login_refresh,
    mv_sub: api.mv_sub,
    song_like: api.song_like,
    artist_sub: api.artist_sub,
    album_sub: api.album_sub,
    playlist_subscribe: api.playlist_subscribe,
    playlist_tracks: api.playlist_tracks,
  },
}));

import { callNetease, clearNeteaseCookies, setNeteaseCookies } from "./index";

const response = (code: number, cookie: string[] = []) => ({
  status: 200,
  body: { code, ids: [1] },
  cookie,
});

describe("平台主进程缓存与会话", () => {
  beforeEach(() => {
    clearNeteaseCookies();
    setNeteaseCookies({ MUSIC_U: "test-session" });
    api.saveSessionCookies.mockClear();
    api.clearSessionCookies.mockClear();
    api.likelist.mockReset().mockResolvedValue(response(200));
    api.scrobble_v1.mockReset().mockResolvedValue(response(200));
    api.record_recent_song.mockReset();
    api.user_record.mockReset();
    api.search.mockReset().mockResolvedValue(response(200));
    api.login_status.mockReset().mockResolvedValue(response(200));
    api.login_refresh.mockReset().mockResolvedValue(response(200));
    api.mv_sub.mockReset().mockResolvedValue(response(200));
    for (const name of [
      "song_like",
      "artist_sub",
      "album_sub",
      "playlist_subscribe",
      "playlist_tracks",
    ] as const) {
      api[name].mockReset().mockResolvedValue(response(200, ["sdkState=current; Path=/"]));
    }
  });

  it.each([
    "song_like",
    "artist_sub",
    "album_sub",
    "playlist_subscribe",
    "playlist_tracks",
  ] as const)("%s 不缓存业务写入并保留网页会话 Cookie", async (name) => {
    await callNetease(name, { id: 1 });
    await callNetease(name, { id: 1 });
    expect(api[name]).toHaveBeenCalledTimes(2);
    expect(api.saveSessionCookies).toHaveBeenCalledWith(
      "netease",
      expect.objectContaining({ sdkState: "current" }),
    );
  });

  it("NCBL 上报每次都发送，不能缓存重复播放的相同参数", async () => {
    await callNetease("scrobble_v1", { id: 1, time: 180 });
    await callNetease("scrobble_v1", { id: 1, time: 180 });
    expect(api.scrobble_v1).toHaveBeenCalledTimes(2);
  });

  it("红心列表每次从服务端读取", async () => {
    await callNetease("likelist", { uid: 1 });
    await callNetease("likelist", { uid: 1 });

    expect(api.likelist).toHaveBeenCalledTimes(2);
  });

  it.each(["record_recent_song", "user_record"] as const)(
    "%s 的前后查询直接读取服务端变化",
    async (name) => {
      const before = { status: 200, body: { code: 200, data: { list: [] } }, cookie: [] };
      const after = {
        status: 200,
        body: { code: 200, data: { list: [{ resourceId: 123, playTime: 1700000000000 }] } },
        cookie: [],
      };
      api[name].mockResolvedValueOnce(before).mockResolvedValueOnce(after);
      const params = { limit: 1, uid: 1, type: 1 };
      expect((await callNetease(name, params)).body).toEqual(before.body);
      expect((await callNetease(name, params)).body).toEqual(after.body);
      expect(api[name]).toHaveBeenCalledTimes(2);
      expect(api[name]).toHaveBeenCalledWith(
        expect.objectContaining({ cookie: { MUSIC_U: "test-session" } }),
        expect.any(Function),
      );
    },
  );

  it("业务 502 不会因为包装状态为 200 而被缓存", async () => {
    api.search.mockResolvedValue(response(502));

    await callNetease("search", { keywords: "test" });
    await callNetease("search", { keywords: "test" });

    expect(api.search).toHaveBeenCalledTimes(2);
  });

  it("正常公开响应仍然采用有界缓存", async () => {
    await callNetease("search", { keywords: "test" });
    await callNetease("search", { keywords: "test" });

    expect(api.search).toHaveBeenCalledTimes(1);
  });

  it("刷新开始后，更早的在途响应不会覆盖刷新结果", async () => {
    let finish!: (value: ReturnType<typeof response>) => void;
    api.search.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    api.search.mockResolvedValueOnce({ ...response(200), body: { code: 200, ids: [2] } });

    const pending = callNetease("search", { keywords: "race" });
    const refreshed = await callNetease("search", { keywords: "race", _noCache: true });
    finish({ ...response(200), body: { code: 200, ids: [1] } });
    await pending;

    const cached = await callNetease("search", { keywords: "race" });
    expect(refreshed.body).toEqual({ code: 200, ids: [2] });
    expect(cached.body).toEqual({ code: 200, ids: [2] });
    expect(api.search).toHaveBeenCalledTimes(2);
  });

  it("刷新任一缓存键都会使更早的在途响应失效", async () => {
    let finish!: (value: ReturnType<typeof response>) => void;
    api.search.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    api.search.mockResolvedValueOnce({ ...response(200), body: { code: 200, ids: [2] } });

    const pending = callNetease("search", { keywords: "stale" });
    await callNetease("search", { keywords: "other", _noCache: true });
    finish({ ...response(200), body: { code: 200, ids: [1] } });
    await pending;

    api.search.mockResolvedValueOnce({ ...response(200), body: { code: 200, ids: [3] } });
    const after = await callNetease("search", { keywords: "stale" });
    expect(after.body).toEqual({ code: 200, ids: [3] });
    expect(api.search).toHaveBeenCalledTimes(3);
  });

  it("刷新结果被后续刷新失效时，旧缓存不会继续命中", async () => {
    await callNetease("search", { keywords: "expire" });
    let finish!: (value: ReturnType<typeof response>) => void;
    api.search.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    api.search.mockResolvedValueOnce({ ...response(200), body: { code: 200, ids: [2] } });

    const pending = callNetease("search", { keywords: "expire", _noCache: true });
    await callNetease("search", { keywords: "other", _noCache: true });
    finish({ ...response(200), body: { code: 200, ids: [3] } });
    await pending;

    api.search.mockResolvedValueOnce({ ...response(200), body: { code: 200, ids: [4] } });
    const after = await callNetease("search", { keywords: "expire" });
    expect(after.body).toEqual({ code: 200, ids: [4] });
    expect(api.search).toHaveBeenCalledTimes(4);
  });

  it("登出后的旧续期响应不能恢复 MUSIC_U", async () => {
    let finish!: (value: ReturnType<typeof response>) => void;
    api.login_refresh.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = callNetease("login_refresh");

    clearNeteaseCookies();
    finish(response(200, ["MUSIC_U=old-session; Path=/"]));
    await pending;

    expect(api.saveSessionCookies).not.toHaveBeenCalled();
    expect(api.clearSessionCookies).toHaveBeenCalledWith("netease");
  });

  it("切换账号后的旧公开响应不会进入新账号缓存", async () => {
    let finish!: (value: ReturnType<typeof response>) => void;
    api.search.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = callNetease("search", { keywords: "test" });
    await vi.waitFor(() => expect(api.search).toHaveBeenCalledTimes(1));

    setNeteaseCookies({ MUSIC_U: "new-session" });
    finish(response(200));
    await pending;
    await callNetease("search", { keywords: "test" });

    expect(api.search).toHaveBeenCalledTimes(2);
  });

  it("账号身份未绑定时，写请求先确认账号再发送", async () => {
    api.login_status.mockResolvedValue({
      status: 200,
      body: { code: 200, data: { code: 200, profile: { userId: 7 } } },
      cookie: [],
    });

    const result = await callNetease("mv_sub", { mvid: "1", t: 1, _expectedUserId: 7 });
    expect(result.body).toEqual({ code: 200, ids: [1] });
    expect(api.login_status).toHaveBeenCalledTimes(1);
    expect(api.mv_sub).toHaveBeenCalledTimes(1);
    expect(api.mv_sub.mock.calls[0][0]).not.toHaveProperty("_expectedUserId");
  });

  it("账号身份确认失败时，写请求不会发送", async () => {
    api.login_status.mockRejectedValue(new Error("network down"));

    const result = await callNetease("mv_sub", { mvid: "1", t: 1, _expectedUserId: 7 });
    expect(result.status).toBe(409);
    expect(api.mv_sub).not.toHaveBeenCalled();
  });

  it("显式 cookie 的登录状态查询不会改写默认会话身份", async () => {
    api.login_status
      .mockResolvedValueOnce({
        status: 200,
        body: { code: 200, data: { code: 200, profile: { userId: 7 } } },
        cookie: [],
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { code: 200, data: { code: 200, profile: { userId: 8 } } },
        cookie: [],
      });

    await callNetease("login_status", { timestamp: 1, cookie: "MUSIC_U=other-session" });
    const rejected = await callNetease("mv_sub", { mvid: "1", t: 1, _expectedUserId: 7 });
    expect(rejected.status).toBe(409);
    expect(api.mv_sub).not.toHaveBeenCalled();
    expect(api.login_status).toHaveBeenCalledTimes(2);
  });

  it("登录状态临时失败不会清除已绑定账号", async () => {
    api.login_status.mockResolvedValueOnce({
      status: 200,
      body: { code: 200, data: { code: 200, profile: { userId: 7 } } },
      cookie: [],
    });
    await callNetease("login_status", { timestamp: 1 });

    api.login_status.mockResolvedValueOnce({
      status: 200,
      body: { code: 502, msg: "服务暂时不可用" },
      cookie: [],
    });
    await callNetease("login_status", { timestamp: 2 });

    const accepted = await callNetease("mv_sub", { mvid: "1", t: 1, _expectedUserId: 7 });
    expect(accepted.body).toEqual({ code: 200, ids: [1] });
    expect(api.mv_sub).toHaveBeenCalledTimes(1);
  });

  it("续期替换凭据后重新确认同一账号", async () => {
    api.login_status.mockResolvedValue({
      status: 200,
      body: { code: 200, data: { code: 200, profile: { userId: 7 } } },
      cookie: [],
    });
    api.login_refresh.mockResolvedValue(response(200, ["MUSIC_U=renewed-session; Path=/"]));
    await callNetease("login_status", { timestamp: 1 });

    await callNetease("login_refresh", { timestamp: 2 });
    expect(api.login_status).toHaveBeenCalledTimes(2);

    const accepted = await callNetease("mv_sub", { mvid: "1", t: 1, _expectedUserId: 7 });
    expect(accepted.body).toEqual({ code: 200, ids: [1] });
    expect(api.mv_sub).toHaveBeenCalledTimes(1);
  });

  it("会话替换后旧账号的写请求会被拒绝", async () => {
    api.login_status.mockResolvedValue({
      status: 200,
      body: { code: 200, data: { code: 200, profile: { userId: 7 } } },
      cookie: [],
    });
    await callNetease("login_status", { timestamp: 1 });

    setNeteaseCookies({ MUSIC_U: "replacement-session" });
    api.login_status.mockResolvedValue({
      status: 200,
      body: { code: 200, data: { code: 200, profile: { userId: 8 } } },
      cookie: [],
    });
    const rejected = await callNetease("mv_sub", { mvid: "1", t: 1, _expectedUserId: 7 });
    expect(rejected.status).toBe(409);
    expect(api.mv_sub).not.toHaveBeenCalled();

    const accepted = await callNetease("mv_sub", { mvid: "1", t: 1, _expectedUserId: 8 });
    expect(accepted.body).toEqual({ code: 200, ids: [1] });
    expect(api.mv_sub).toHaveBeenCalledTimes(1);
  });

  it("旧会话确认未完成时，新会话的写请求会重新确认当前账号", async () => {
    let finishOld!: (value: unknown) => void;
    let statusCount = 0;
    api.login_status.mockImplementation(async () => {
      statusCount++;
      if (statusCount === 1) {
        return new Promise((resolve) => {
          finishOld = resolve;
        });
      }
      return {
        status: 200,
        body: { code: 200, data: { code: 200, profile: { userId: 8 } } },
        cookie: [],
      };
    });

    const oldWrite = callNetease("mv_sub", { mvid: "1", t: 1, _expectedUserId: 7 });
    await vi.waitFor(() => expect(api.login_status).toHaveBeenCalledTimes(1));

    setNeteaseCookies({ MUSIC_U: "replacement-session" });
    const newWrite = callNetease("mv_sub", { mvid: "2", t: 1, _expectedUserId: 8 });
    await vi.waitFor(() => expect(api.login_status).toHaveBeenCalledTimes(2));
    expect((await newWrite).body).toEqual({ code: 200, ids: [1] });

    finishOld({
      status: 200,
      body: { code: 200, data: { code: 200, profile: { userId: 7 } } },
      cookie: [],
    });
    expect((await oldWrite).status).toBe(409);
    expect(api.mv_sub).toHaveBeenCalledTimes(1);
  });
});
