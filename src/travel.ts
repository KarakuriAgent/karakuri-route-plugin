// 移動予定の決まり（hermes の travel_check.py・予定マンの travel.py と同じ）
// - 背景の予定（background_titles）は重なりの対象にしない
// - 移動時間を作らない期間（no_travel_ranges）は作らない（重なりは見る）
// - 予定の 15 分前〜1 分後に終わる移動予定がすでにあれば作らない
// - 出発地は、同じ日の直前の場所つき予定。なければ自宅。同じ場所なら作らない
// - 一度作った移動予定は、消されていても作り直さない。同じ指摘は 2 度しない
import type { Leg, LegResult } from "./route.js";
import { jstDate, jstHm, jstIso, jstLabel, jstParts, minutes, parseTime } from "./time.js";

export const MARKER = "[auto-travel]";
const REPORTED_MAX = 1000;

export interface TravelConfig {
  /** 「移動時間」カレンダーの ID */
  travelCalendar: string;
  bufferMinutes: number;
  backgroundTitles: string[];
  /** Yahoo!乗換案内のリンクで、自宅の代わりに使う駅 */
  homeStation: string;
  noTravelRanges: DateRange[];
}

export interface DateRange {
  start: string;
  end: string;
  reason?: string;
}

export interface CalendarEvent {
  id: string;
  title?: string;
  start: string;
  end: string;
  location?: string;
  /** main か travel（「移動時間」カレンダー） */
  calendar?: string;
  description?: string;
}

export interface TravelState {
  reported: string[];
  last_run?: string;
}

export interface CreateEvent {
  calendar: string;
  summary: string;
  start: string;
  end: string;
  description: string;
  report: string;
}

export interface TravelResult {
  create: CreateEvent[];
  conflicts: string[];
  notes: string[];
  nothing: boolean;
}

interface Item {
  id: string;
  title: string;
  s: Date;
  t: Date;
  loc: string;
  travel: boolean;
  bg: boolean;
}

interface Pending {
  ev: Item;
  prev?: Item;
  origin: string;
}

const short = (loc: string) => (loc ? (loc.split(",")[0] ?? "").trim().slice(0, 30) : "");

/** 「2026-11-18..2026-11-24 理由」「2026-11-18 理由」を読む。読めなければ undefined */
export function parseRange(line: string): DateRange | undefined {
  const m = line.trim().match(/^(\d{4}-\d{2}-\d{2})(?:\s*(?:\.\.|〜|~|–|-|\s)\s*(\d{4}-\d{2}-\d{2}))?\s*(.*)$/);
  if (!m) return undefined;
  const start = m[1] as string;
  const end = m[2] ?? start;
  return { start, end, ...(m[3] ? { reason: m[3] } : {}) };
}

function inRanges(ranges: DateRange[], when: Date): boolean {
  const d = jstDate(when);
  return ranges.some((r) => r.start <= d && d <= r.end);
}

export function yahooLink(from: string, to: string, arrive: Date): string {
  const p = jstParts(arrive);
  const q = new URLSearchParams({
    from,
    to,
    y: String(p.year),
    m: String(p.month).padStart(2, "0"),
    d: String(p.day).padStart(2, "0"),
    hh: String(p.hour).padStart(2, "0"),
    m1: String(Math.floor(p.minute / 10)),
    m2: String(p.minute % 10),
    type: "4",
  });
  return `https://transit.yahoo.co.jp/search/result?${q}`;
}

function toItems(cfg: TravelConfig, events: CalendarEvent[]): Item[] {
  const items: Item[] = [];
  for (const e of events) {
    const s = parseTime(e.start);
    const t = parseTime(e.end);
    if (!s || !t || !e.id) continue;
    const title = e.title || "(無題)";
    const travel = e.calendar === "travel" || (e.description ?? "").includes(MARKER) || title.startsWith("🚃") || title.startsWith("移動");
    const bg = cfg.backgroundTitles.some((b) => b && title.startsWith(b));
    items.push({ id: String(e.id), title, s, t, loc: (e.location ?? "").trim(), travel, bg });
  }
  return items.sort((a, b) => a.s.getTime() - b.s.getTime() || a.t.getTime() - b.t.getTime());
}

/** 移動が要る予定を選び、経路の問い合わせ（legs）を作る */
export function planLegs(cfg: TravelConfig, reported: Set<string>, items: Item[], now: Date): Map<string, Pending> {
  const pending = new Map<string, Pending>();
  for (const ev of items) {
    if (ev.travel || !ev.loc || ev.s < now || inRanges(cfg.noTravelRanges, ev.s)) continue;
    const from = ev.s.getTime() - minutes(15);
    const to = ev.s.getTime() + minutes(1);
    if (items.some((o) => o.travel && from <= o.t.getTime() && o.t.getTime() <= to)) continue;
    const day = jstDate(ev.s);
    const prevs = items.filter((o) => !o.travel && o !== ev && o.loc && o.s < ev.s && jstDate(o.s) === day);
    const prev = prevs.reduce<Item | undefined>((m, o) => (!m || o.t > m.t ? o : m), undefined);
    if (prev && prev.loc === ev.loc) continue;
    const tag = `travel:${ev.id}:${jstIso(ev.s)}`;
    if (reported.has(`made:${tag}`)) continue;
    pending.set(tag, { ev, prev, origin: prev ? short(prev.loc) : "自宅" });
  }
  return pending;
}

/** 新しい重なりを見つける */
export function findConflicts(reported: Set<string>, items: Item[], now: Date): string[] {
  const out: string[] = [];
  const fg = items.filter((x) => !x.bg && x.t > now).sort((a, b) => a.s.getTime() - b.s.getTime());
  fg.forEach((x, i) => {
    for (const y of fg.slice(i + 1)) {
      if (y.s >= x.t) break;
      if (x.travel && y.travel) continue;
      const tag = `dup:${[`${x.id}@${jstIso(x.s)}`, `${y.id}@${jstIso(y.s)}`].sort().join(":")}`;
      if (reported.has(tag)) continue;
      reported.add(tag);
      const kind = x.travel || y.travel ? "移動中に予定" : "ダブルブッキング";
      out.push(`${kind}: ${jstLabel(x.s)}–${jstHm(x.t)} ${x.title} と ${jstLabel(y.s)}–${jstHm(y.t)} ${y.title}`);
    }
  });
  return out;
}

/**
 * 予定の一覧から、作る移動予定・重なり・うまくいかなかったことを返す。
 * route は経路の問い合わせ（RouteFinder.run）。state は書き換える。
 */
export async function checkTravel(
  cfg: TravelConfig,
  state: TravelState,
  events: CalendarEvent[],
  route: (legs: Leg[]) => Promise<LegResult[]>,
  now: Date = new Date(),
): Promise<TravelResult> {
  const reported = new Set(state.reported);
  const items = toItems(cfg, events);
  const pending = planLegs(cfg, reported, items, now);
  const conflicts = findConflicts(reported, items, now);

  const create: CreateEvent[] = [];
  const notes: string[] = [];
  if (pending.size) {
    const legs: Leg[] = [...pending].map(([id, p]) => ({ id, from: p.prev?.loc ?? "自宅", to: p.ev.loc, arrive: p.ev.s.toISOString() }));
    const results = await route(legs);
    const byId = new Map(results.map((r) => [r.id, r]));
    for (const [tag, p] of pending) {
      const r = byId.get(tag);
      const s = p.ev.s;
      const label = `${jstLabel(s)} ${p.ev.title}（${short(p.ev.loc)}）`;
      if (!r) {
        notes.push(`経路の答えがなかった予定: ${label}`);
        continue;
      }
      if (!r.ok) {
        if (!reported.has(tag)) {
          notes.push(`移動時間の取得に失敗: ${label} — ${r.error}`);
          reported.add(tag);
        }
        continue;
      }
      if ("near" in r || r.minutes < 5) continue;
      const total = Math.ceil((r.minutes + cfg.bufferMinutes) / 5) * 5;
      const tStart = new Date(s.getTime() - minutes(total));
      const yFrom = p.origin === "自宅" ? cfg.homeStation || "自宅" : p.origin;
      const summary = `🚃 移動 → ${short(p.ev.loc)}`;
      create.push({
        calendar: cfg.travelCalendar,
        summary,
        start: jstIso(tStart),
        end: jstIso(s),
        description: [
          MARKER,
          `出発地: ${p.origin}`,
          `行き先: ${p.ev.loc}`,
          `経路: ${r.summary}`,
          `所要 ${r.minutes} 分 + 余裕 ${cfg.bufferMinutes} 分（${r.source === "walk" ? "徒歩" : "NAVITIME"} の見積もり、${jstHm(s)} 着）`,
          `Yahoo!乗換案内で確認: ${yahooLink(yFrom, short(p.ev.loc), s)}`,
        ].join("\n"),
        report: `${jstLabel(tStart)}–${jstHm(s)} ${summary}（${p.origin}から ${r.summary}、所要${r.minutes}分+余裕${cfg.bufferMinutes}分） ← ${p.ev.title}`,
      });
      reported.add(`made:${tag}`);
      if (p.prev && tStart < p.prev.t) {
        conflicts.push(`移動が間に合いません: ${p.prev.title}（〜${jstHm(p.prev.t)}）→ ${p.ev.title}（${jstHm(s)}〜）。移動に ${total} 分必要`);
      }
    }
  }

  state.reported = [...reported].sort().slice(-REPORTED_MAX);
  state.last_run = jstIso(now);
  return { create, conflicts, notes, nothing: !create.length && !conflicts.length && !notes.length };
}
