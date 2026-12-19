// 経路と所要時間：住所を座標にするのは Google Routes API、公共交通の経路は NAVITIME（RapidAPI）
import { jstIso } from "./time.js";

export type LatLon = [number, number];

export interface RouteConfig {
  home: LatLon;
  /** 出発地と行き先がこれより近ければ「移動不要」（m） */
  nearRadiusM: number;
  /** NAVITIME で経路がなく、これより近ければ徒歩で測る（m） */
  walkMaxM: number;
  /** 1 回の呼び出しで NAVITIME に問い合わせる上限 */
  maxNavitimeCalls: number;
}

export interface RouteKeys {
  google?: string;
  navitime?: string;
}

export interface Leg {
  id?: string;
  /** 「自宅」・空・省略なら自宅 */
  from?: string;
  to: string;
  /** 到着時刻（ISO 8601） */
  arrive: string;
}

export type LegResult =
  | { id?: string; ok: true; near: true }
  | { id?: string; ok: true; minutes: number; summary: string; source: "navitime" | "walk"; meters: number }
  | { id?: string; ok: false; error: string };

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const HOME_WORDS = new Set(["", "自宅", "家", "home"]);
export const isHome = (s: string | undefined) => HOME_WORDS.has((s ?? "").trim().toLowerCase());

export function haversineM(a: LatLon, b: LatLon): number {
  const r = 6_371_000;
  const rad = Math.PI / 180;
  const p1 = a[0] * rad;
  const p2 = b[0] * rad;
  const dp = p2 - p1;
  const dl = (b[1] - a[1]) * rad;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

/** 「35.73,139.55」のような座標の書き方なら読む */
export function parseLatLon(s: string): LatLon | undefined {
  const m = s.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return undefined;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lat, lon] : undefined;
}

class RouteError extends Error {}

async function readError(res: Response, name: string): Promise<never> {
  const body = (await res.text().catch(() => "")).slice(0, 300);
  throw new RouteError(`${name} ${res.status}: ${body}`);
}

/** 1 回の道具呼び出しの間だけ住所 → 座標を覚えておく */
export class RouteFinder {
  private readonly geo = new Map<string, LatLon | null>();
  private navitimeCalls = 0;

  constructor(
    private readonly cfg: RouteConfig,
    private readonly keys: RouteKeys,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  async run(legs: Leg[]): Promise<LegResult[]> {
    const out: LegResult[] = [];
    // 1 件の失敗で全体を止めない
    for (const leg of legs) {
      try {
        out.push(await this.one(leg));
      } catch (e) {
        out.push({ id: leg.id, ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return out;
  }

  private async one(leg: Leg): Promise<LegResult> {
    const { google, navitime } = this.keys;
    if (!google || !navitime) throw new RouteError("API キー（Google Maps / NAVITIME）がプラグインの設定に入っていません");
    if (typeof leg.to !== "string" || !leg.to.trim()) throw new RouteError("行き先（to）がありません");
    const arrive = new Date(leg.arrive);
    if (Number.isNaN(arrive.getTime())) throw new RouteError(`到着時刻（arrive）が読めません: ${leg.arrive}`);

    const o = await this.geocode(leg.from);
    if (!o) throw new RouteError(`住所を座標にできません: ${leg.from}`);
    const d = await this.geocode(leg.to);
    if (!d) throw new RouteError(`住所を座標にできません: ${leg.to}`);

    const dist = haversineM(o, d);
    if (dist < this.cfg.nearRadiusM) return { id: leg.id, ok: true, near: true };

    if (this.navitimeCalls >= this.cfg.maxNavitimeCalls) throw new RouteError(`NAVITIME の 1 回の上限（${this.cfg.maxNavitimeCalls} 件）に達しました`);
    this.navitimeCalls++;
    const n = await this.navitime(o, d, arrive);
    if (n) return { id: leg.id, ok: true, minutes: Math.round(n.secs / 60), summary: n.summary, source: "navitime", meters: n.meters };

    if (dist < this.cfg.walkMaxM) {
      const w = await this.routesApi(o, d, "WALK");
      if (w) return { id: leg.id, ok: true, minutes: Math.round(w.secs / 60), summary: "徒歩", source: "walk", meters: w.meters };
    }
    throw new RouteError("経路が見つかりません");
  }

  /** 住所 → 座標。Routes API の車の経路の終点を使う（Routes API だけで済ませるため） */
  private async geocode(addr: string | undefined): Promise<LatLon | null> {
    if (isHome(addr)) return this.cfg.home;
    const a = (addr as string).trim();
    const ll = parseLatLon(a);
    if (ll) return ll;
    if (!this.geo.has(a)) {
      const r = await this.routesApi(this.cfg.home, a, "DRIVE");
      this.geo.set(a, r?.end ?? null);
    }
    return this.geo.get(a) ?? null;
  }

  private async routesApi(origin: LatLon | string, dest: LatLon | string, mode: "DRIVE" | "WALK") {
    const wp = (x: LatLon | string) => (typeof x === "string" ? { address: x } : { location: { latLng: { latitude: x[0], longitude: x[1] } } });
    const res = await this.fetchFn("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": this.keys.google as string,
        "X-Goog-FieldMask": "routes.duration,routes.distanceMeters,routes.legs.endLocation",
      },
      body: JSON.stringify({ origin: wp(origin), destination: wp(dest), travelMode: mode, languageCode: "ja", regionCode: "JP" }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) await readError(res, "Routes API");
    const data = (await res.json()) as {
      routes?: { duration?: string; distanceMeters?: number; legs?: { endLocation?: { latLng?: { latitude?: number; longitude?: number } } }[] }[];
    };
    const r0 = data.routes?.[0];
    if (!r0) return undefined;
    const ll = r0.legs?.at(-1)?.endLocation?.latLng;
    const end: LatLon | null = ll && typeof ll.latitude === "number" && typeof ll.longitude === "number" ? [ll.latitude, ll.longitude] : null;
    return { secs: Number.parseInt(String(r0.duration ?? "0s"), 10) || 0, meters: r0.distanceMeters ?? 0, end };
  }

  private async navitime(start: LatLon, goal: LatLon, arrive: Date) {
    const q = new URLSearchParams({
      start: `${start[0]},${start[1]}`,
      goal: `${goal[0]},${goal[1]}`,
      goal_time: jstIso(arrive).slice(0, 19),
      order: "time",
      limit: "1",
    });
    const host = "navitime-route-totalnavi.p.rapidapi.com";
    const res = await this.fetchFn(`https://${host}/route_transit?${q}`, {
      headers: { "X-RapidAPI-Key": this.keys.navitime as string, "X-RapidAPI-Host": host },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) await readError(res, "NAVITIME");
    const data = (await res.json()) as {
      items?: {
        summary?: { move?: { time?: number; distance?: number } };
        sections?: { type?: string; move?: string; line_name?: string; transport?: { name?: string } }[];
      }[];
    };
    const it = data.items?.[0];
    if (!it) return undefined;
    const lines: string[] = [];
    for (const sec of it.sections ?? []) {
      if (sec.type !== "move" || !sec.move || sec.move === "walk") continue;
      const name = sec.line_name || sec.transport?.name;
      if (name && lines.at(-1) !== name) lines.push(name);
    }
    const move = it.summary?.move ?? {};
    return { secs: Number(move.time ?? 0) * 60, meters: Number(move.distance ?? 0), summary: lines.length ? lines.join(" → ") : "徒歩" };
  }
}
