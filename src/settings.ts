import type { PluginSettingField } from "@karakuri/plugin-sdk";
import type { RouteConfig } from "./route.js";
import { type DateRange, parseRange, type TravelConfig } from "./travel.js";

export const SETTING_FIELDS: PluginSettingField[] = [
  { name: "google_maps_api_key", label: "Google Maps の API キー", type: "secret", required: true, hint: "Routes API を有効にしたキー。住所を座標にし、徒歩の時間を測ります" },
  { name: "navitime_api_key", label: "NAVITIME の API キー（RapidAPI）", type: "secret", required: true, hint: "RapidAPI の NAVITIME Route(totalnavi) のキー。公共交通の経路に使います" },
  { name: "home_lat", label: "自宅の緯度", type: "number", required: true, hint: "例: 35.6812" },
  { name: "home_lon", label: "自宅の経度", type: "number", required: true, hint: "例: 139.7671" },
  { name: "home_station", label: "自宅の最寄り駅", type: "text", hint: "移動予定に添える Yahoo!乗換案内のリンクで、出発地に使います" },
  { name: "near_radius_m", label: "近いとみなす距離（m）", type: "number", defaultValue: 400, hint: "出発地と行き先がこれより近ければ「移動不要」" },
  { name: "walk_max_m", label: "徒歩にする距離（m）", type: "number", defaultValue: 1500, hint: "公共交通の経路がなく、これより近ければ徒歩で測ります" },
  { name: "max_navitime_calls", label: "1 回あたりの NAVITIME の上限", type: "number", defaultValue: 30, hint: "道具を 1 回呼ぶごとに問い合わせる最大件数" },
  { name: "travel_calendar", label: "「移動時間」カレンダーの ID", type: "text", hint: "travel_check が作る移動予定の入れ先。例: xxxx@group.calendar.google.com" },
  { name: "buffer_minutes", label: "移動予定の余裕（分）", type: "number", defaultValue: 10, hint: "所要時間に足す分。足したあと 5 分単位に切り上げます" },
  { name: "background_titles", label: "重なりを見ない予定", type: "list", hint: "この言葉で始まる件名の予定は重なりの対象にしません（例: 出社、在宅）" },
  { name: "no_travel_ranges", label: "移動予定を作らない期間", type: "list", hint: "1 行に 1 つ。「2026-11-18..2026-11-24 旅行」の形。重なりは見ます" },
];

const num = (v: unknown, fallback: number) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : fallback;
};
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const list = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

export function parseSettings(raw: Record<string, unknown>, invalid: (m: string) => Error): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of SETTING_FIELDS) {
    if (f.type === "secret") continue;
    const v = raw[f.name];
    if (v === undefined || v === null || v === "") continue;
    if (f.type === "number") {
      const n = num(v, Number.NaN);
      if (!Number.isFinite(n)) throw invalid(`${f.label} は数で入れてください`);
      out[f.name] = n;
    } else if (f.type === "list") out[f.name] = list(v);
    else out[f.name] = str(v);
  }
  const lat = out.home_lat as number | undefined;
  const lon = out.home_lon as number | undefined;
  if (lat !== undefined && Math.abs(lat) > 90) throw invalid("自宅の緯度は -90〜90 で入れてください");
  if (lon !== undefined && Math.abs(lon) > 180) throw invalid("自宅の経度は -180〜180 で入れてください");
  for (const name of ["near_radius_m", "walk_max_m", "max_navitime_calls", "buffer_minutes"]) {
    const n = out[name] as number | undefined;
    if (n !== undefined && n < 0) throw invalid(`${SETTING_FIELDS.find((f) => f.name === name)?.label} は 0 以上にしてください`);
  }
  for (const line of (out.no_travel_ranges as string[] | undefined) ?? []) {
    if (!parseRange(line)) throw invalid(`移動予定を作らない期間が読めません: ${line}（「2026-11-18..2026-11-24 理由」の形）`);
  }
  return out;
}

export function routeConfig(v: Record<string, unknown>): RouteConfig | undefined {
  const lat = num(v.home_lat, Number.NaN);
  const lon = num(v.home_lon, Number.NaN);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  return {
    home: [lat, lon],
    nearRadiusM: num(v.near_radius_m, 400),
    walkMaxM: num(v.walk_max_m, 1500),
    maxNavitimeCalls: Math.floor(num(v.max_navitime_calls, 30)),
  };
}

export function travelConfig(v: Record<string, unknown>): TravelConfig {
  return {
    travelCalendar: str(v.travel_calendar),
    bufferMinutes: num(v.buffer_minutes, 10),
    backgroundTitles: list(v.background_titles),
    homeStation: str(v.home_station),
    noTravelRanges: list(v.no_travel_ranges)
      .map(parseRange)
      .filter((r): r is DateRange => !!r),
  };
}
