import { describe, expect, it } from "vitest";
import { type Fetch, haversineM, parseLatLon, RouteFinder } from "../src/route.js";
import { parseSettings, routeConfig, travelConfig } from "../src/settings.js";
import { checkTravel, parseRange, type TravelConfig, type TravelState } from "../src/travel.js";
import { createToolDriver } from "../src/tools.js";
import { jstIso, parseTime } from "../src/time.js";

const HOME: [number, number] = [35.0, 139.0];
const CFG = { home: HOME, nearRadiusM: 400, walkMaxM: 1500, maxNavitimeCalls: 30 };
const KEYS = { google: "g", navitime: "n" };

/** 住所ごとの座標と、NAVITIME の答えを決めた偽の fetch */
function fakeFetch(places: Record<string, [number, number]>, navitime: (goal: string) => unknown = () => null) {
  const calls: string[] = [];
  const fn: Fetch = async (url, init) => {
    calls.push(url);
    if (url.startsWith("https://routes.googleapis.com")) {
      const body = JSON.parse(String(init?.body));
      if (body.travelMode === "WALK") return Response.json({ routes: [{ duration: "600s", distanceMeters: 800 }] });
      const ll = places[body.destination.address];
      return Response.json(ll ? { routes: [{ duration: "1s", legs: [{ endLocation: { latLng: { latitude: ll[0], longitude: ll[1] } } }] }] } : {});
    }
    const goal = new URL(url).searchParams.get("goal") ?? "";
    const item = navitime(goal);
    return Response.json({ items: item ? [item] : [] });
  };
  return { fn, calls };
}

const NAVI = {
  summary: { move: { time: 42, distance: 15000 } },
  sections: [
    { type: "point" },
    { type: "move", move: "walk" },
    { type: "move", move: "local_train", line_name: "西武新宿線" },
    { type: "move", move: "local_train", line_name: "西武新宿線" },
    { type: "move", move: "superexpress_train", transport: { name: "山手線" } },
  ],
};

describe("RouteFinder", () => {
  it("公共交通の所要時間と経路を返す", async () => {
    const f = fakeFetch({ 新宿: [35.69, 139.7] }, () => NAVI);
    const r = await new RouteFinder(CFG, KEYS, f.fn).run([{ id: "a", from: "自宅", to: "新宿", arrive: "2026-12-20T14:30:00+09:00" }]);
    expect(r).toEqual([{ id: "a", ok: true, minutes: 42, summary: "西武新宿線 → 山手線", source: "navitime", meters: 15000 }]);
    const navUrl = new URL(f.calls.find((u) => u.includes("navitime")) as string);
    expect(navUrl.searchParams.get("goal_time")).toBe("2026-12-20T14:30:00");
    expect(navUrl.searchParams.get("start")).toBe("35,139");
  });

  it("近ければ移動不要、経路がなく近ければ徒歩", async () => {
    const f = fakeFetch({ 近所: [35.001, 139.0], 少し先: [35.01, 139.0], 遠く: [36, 139] });
    const r = await new RouteFinder(CFG, KEYS, f.fn).run([
      { id: "near", to: "近所", arrive: "2026-12-20T10:00:00+09:00" },
      { id: "walk", to: "少し先", arrive: "2026-12-20T10:00:00+09:00" },
      { id: "none", to: "遠く", arrive: "2026-12-20T10:00:00+09:00" },
      { id: "bad", to: "どこでもない", arrive: "2026-12-20T10:00:00+09:00" },
    ]);
    expect(r[0]).toEqual({ id: "near", ok: true, near: true });
    expect(r[1]).toEqual({ id: "walk", ok: true, minutes: 10, summary: "徒歩", source: "walk", meters: 800 });
    expect(r[2]).toMatchObject({ id: "none", ok: false, error: "経路が見つかりません" });
    expect(r[3]).toMatchObject({ id: "bad", ok: false, error: "住所を座標にできません: どこでもない" });
  });

  it("同じ住所は 1 回だけ座標にし、NAVITIME の上限を守る", async () => {
    const f = fakeFetch({ 新宿: [35.69, 139.7] }, () => NAVI);
    const legs = [1, 2, 3].map((i) => ({ id: String(i), to: "新宿", arrive: "2026-12-20T14:30:00+09:00" }));
    const r = await new RouteFinder({ ...CFG, maxNavitimeCalls: 2 }, KEYS, f.fn).run(legs);
    expect(r.map((x) => x.ok)).toEqual([true, true, false]);
    expect(f.calls.filter((u) => u.includes("googleapis")).length).toBe(1);
  });

  it("キーがなければ各区間がエラー、座標の書き方はそのまま使う", async () => {
    const r = await new RouteFinder(CFG, {}, fakeFetch({}).fn).run([{ to: "新宿", arrive: "2026-12-20T14:30:00+09:00" }]);
    expect(r[0]).toMatchObject({ ok: false });
    expect(parseLatLon("35.5, 139.25")).toEqual([35.5, 139.25]);
    expect(parseLatLon("新宿")).toBeUndefined();
    expect(Math.round(haversineM([35, 139], [36, 139]))).toBe(111195);
  });
});

const TCFG: TravelConfig = {
  travelCalendar: "travel@group",
  bufferMinutes: 10,
  backgroundTitles: ["出社", "在宅"],
  homeStation: "西武柳沢",
  noTravelRanges: [{ start: "2026-12-25", end: "2026-12-26" }],
};
const NOW = new Date("2026-12-19T07:00:00+09:00");
const ev = (id: string, title: string, start: string, end: string, location = "", calendar = "main") => ({ id, title, start, end, location, calendar });

describe("checkTravel", () => {
  it("移動予定を作り、記録して 2 度目は返さない", async () => {
    const state: TravelState = { reported: [] };
    const events = [ev("e1", "打ち合わせ", "2026-12-20T14:30:00+09:00", "2026-12-20T15:30:00+09:00", "新宿, 東京都")];
    const route = async (legs: { id?: string }[]) => legs.map((l) => ({ id: l.id, ok: true as const, minutes: 42, summary: "西武新宿線", source: "navitime" as const, meters: 1 }));
    const r = await checkTravel(TCFG, state, events, route, NOW);
    expect(r.create).toHaveLength(1);
    const c = r.create[0];
    // 42 + 10 = 52 → 55 分前
    expect(c).toMatchObject({ calendar: "travel@group", summary: "🚃 移動 → 新宿", start: "2026-12-20T13:35:00+09:00", end: "2026-12-20T14:30:00+09:00" });
    expect(c?.description).toContain("[auto-travel]");
    expect(c?.description).toContain("from=%E8%A5%BF%E6%AD%A6%E6%9F%B3%E6%B2%A2");
    expect(c?.report).toBe("12/20(日) 13:35–14:30 🚃 移動 → 新宿（自宅から 西武新宿線、所要42分+余裕10分） ← 打ち合わせ");
    // travel.py と同じ形の記録
    expect(state.reported).toContain("made:travel:e1:2026-12-20T14:30:00+09:00");
    expect(r.nothing).toBe(false);

    const again = await checkTravel(TCFG, state, events, async () => { throw new Error("呼ばれない"); }, NOW);
    expect(again).toEqual({ create: [], conflicts: [], notes: [], nothing: true });
  });

  it("直前の場所から出発し、間に合わなければ指摘する", async () => {
    const state: TravelState = { reported: [] };
    const events = [
      ev("a", "会議", "2026-12-20T10:00:00+09:00", "2026-12-20T12:00:00+09:00", "渋谷"),
      ev("b", "食事", "2026-12-20T12:30:00+09:00", "2026-12-20T13:30:00+09:00", "池袋"),
    ];
    let seen: { from?: string; to: string }[] = [];
    const r = await checkTravel(TCFG, state, events, async (legs) => {
      seen = legs;
      return legs.map((l) => ({ id: l.id, ok: true as const, minutes: 30, summary: "山手線", source: "navitime" as const, meters: 1 }));
    }, NOW);
    expect(seen.map((l) => [l.from, l.to])).toEqual([["自宅", "渋谷"], ["渋谷", "池袋"]]);
    expect(r.conflicts).toEqual(["移動が間に合いません: 会議（〜12:00）→ 食事（12:30〜）。移動に 40 分必要"]);
  });

  it("移動予定がある・同じ場所・期間外・近い・過去の予定には作らない", async () => {
    const state: TravelState = { reported: [] };
    const events = [
      ev("t", "🚃 移動 → 渋谷", "2026-12-20T09:20:00+09:00", "2026-12-20T09:55:00+09:00", "", "travel"),
      ev("a", "会議", "2026-12-20T10:00:00+09:00", "2026-12-20T11:00:00+09:00", "渋谷"),
      ev("b", "続き", "2026-12-20T11:00:00+09:00", "2026-12-20T12:00:00+09:00", "渋谷"),
      ev("c", "休暇中", "2026-12-25T10:00:00+09:00", "2026-12-25T11:00:00+09:00", "箱根"),
      ev("d", "昨日", "2026-12-18T10:00:00+09:00", "2026-12-18T11:00:00+09:00", "上野"),
      ev("e", "近所", "2026-12-21T10:00:00+09:00", "2026-12-21T11:00:00+09:00", "公園"),
      ev("f", "終日", "2026-12-22", "2026-12-23", "大阪"),
    ];
    const asked: string[] = [];
    const r = await checkTravel(TCFG, state, events, async (legs) => {
      asked.push(...legs.map((l) => l.to));
      return legs.map((l) => ({ id: l.id, ok: true as const, near: true as const }));
    }, NOW);
    expect(asked).toEqual(["公園"]);
    expect(r.nothing).toBe(true);
  });

  it("重なりを 1 度だけ指摘し、背景の予定は見ない。失敗も 1 度だけ", async () => {
    const state: TravelState = { reported: [] };
    const events = [
      ev("bg", "出社", "2026-12-20T09:00:00+09:00", "2026-12-20T18:00:00+09:00"),
      ev("x", "A", "2026-12-20T10:00:00+09:00", "2026-12-20T11:00:00+09:00"),
      ev("y", "B", "2026-12-20T10:30:00+09:00", "2026-12-20T11:30:00+09:00", "どこか"),
    ];
    const route = async (legs: { id?: string }[]) => legs.map((l) => ({ id: l.id, ok: false as const, error: "経路が見つかりません" }));
    const r = await checkTravel(TCFG, state, events, route, NOW);
    expect(r.conflicts).toEqual(["ダブルブッキング: 12/20(日) 10:00–11:00 A と 12/20(日) 10:30–11:30 B"]);
    expect(r.notes).toEqual(["移動時間の取得に失敗: 12/20(日) 10:30 B（どこか） — 経路が見つかりません"]);
    const again = await checkTravel(TCFG, state, events, route, NOW);
    expect(again.nothing).toBe(true);
  });
});

describe("設定と道具", () => {
  it("設定を読み、まちがいを断る", () => {
    const invalid = (m: string) => new Error(m);
    const v = parseSettings({ home_lat: "35.7", home_lon: 139.5, background_titles: ["出社", " "], no_travel_ranges: ["2026-11-18..2026-11-24 旅行"], home_station: "" }, invalid);
    expect(v).toEqual({ home_lat: 35.7, home_lon: 139.5, background_titles: ["出社"], no_travel_ranges: ["2026-11-18..2026-11-24 旅行"] });
    expect(routeConfig(v)).toEqual({ home: [35.7, 139.5], nearRadiusM: 400, walkMaxM: 1500, maxNavitimeCalls: 30 });
    expect(travelConfig(v).noTravelRanges).toEqual([{ start: "2026-11-18", end: "2026-11-24", reason: "旅行" }]);
    expect(() => parseSettings({ home_lat: 100 }, invalid)).toThrow();
    expect(() => parseSettings({ no_travel_ranges: ["来週"] }, invalid)).toThrow();
    expect(parseRange("2026-12-01")).toEqual({ start: "2026-12-01", end: "2026-12-01" });
  });

  it("時刻を日本時間で扱う", () => {
    expect(jstIso(new Date("2026-12-20T05:30:00Z"))).toBe("2026-12-20T14:30:00+09:00");
    expect(parseTime("2026-12-20T14:30:00")?.toISOString()).toBe("2026-12-20T05:30:00.000Z");
    expect(parseTime("2026-12-20")).toBeUndefined();
  });

  it("travel_check は記録を保存する", async () => {
    const store = new Map<string, unknown>();
    const f = fakeFetch({ 新宿: [35.69, 139.7] }, () => NAVI);
    const driver = createToolDriver({
      settings: async () => ({ home_lat: 35, home_lon: 139, travel_calendar: "cal" }),
      keys: async () => KEYS,
      kv: { get: async <T>(k: string) => store.get(k) as T | undefined, set: async (k, v) => void store.set(k, v) },
      invalid: (m) => new Error(m),
      fetch: f.fn,
      now: () => NOW,
    });
    const args = { events: [ev("e1", "打ち合わせ", "2026-12-20T14:30:00+09:00", "2026-12-20T15:30:00+09:00", "新宿")] };
    const r = await driver.execute({} as never, "travel_check", args, {} as never);
    const body = JSON.parse((r.content[0] as { text: string }).text);
    expect(body.create[0].calendar).toBe("cal");
    expect((store.get("travel_state") as TravelState).reported).toEqual(["made:travel:e1:2026-12-20T14:30:00+09:00"]);

    const missing = createToolDriver({ settings: async () => ({}), keys: async () => KEYS, kv: { get: async () => undefined, set: async () => {} }, invalid: (m) => new Error(m) });
    const e = await missing.execute({} as never, "route_time", { legs: [{ to: "新宿", arrive: "2026-12-20T14:30:00+09:00" }] }, {} as never);
    expect(e.isError).toBe(true);
  });
});
