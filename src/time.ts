// 日本時間の扱い（タイムゾーンのデータベースに頼らず、+09:00 固定で扱う）

const OFFSET_MS = 9 * 60 * 60 * 1000;
const WEEK = "日月火水木金土";

const pad = (n: number) => String(n).padStart(2, "0");

/** 日本時間の壁時計の値 */
export function jstParts(d: Date) {
  const j = new Date(d.getTime() + OFFSET_MS);
  return {
    year: j.getUTCFullYear(),
    month: j.getUTCMonth() + 1,
    day: j.getUTCDate(),
    hour: j.getUTCHours(),
    minute: j.getUTCMinutes(),
    second: j.getUTCSeconds(),
    weekday: WEEK[j.getUTCDay()] as string,
  };
}

/** 2026-12-20T14:30:00+09:00 の形（秒未満は落とす） */
export function jstIso(d: Date): string {
  const p = jstParts(d);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}+09:00`;
}

/** 日本時間の日付（YYYY-MM-DD） */
export function jstDate(d: Date): string {
  return jstIso(d).slice(0, 10);
}

/** 12/20(日) 14:30 */
export function jstLabel(d: Date): string {
  const p = jstParts(d);
  return `${pad(p.month)}/${pad(p.day)}(${p.weekday}) ${pad(p.hour)}:${pad(p.minute)}`;
}

/** 14:30 */
export function jstHm(d: Date): string {
  const p = jstParts(d);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/**
 * 時刻つきの ISO 形式を読む。日付だけ（終日）なら undefined。
 * タイムゾーンがなければ日本時間とみなす。
 */
export function parseTime(v: unknown): Date | undefined {
  if (typeof v !== "string" || !v.includes("T")) return undefined;
  const s = v.trim();
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
  const d = new Date(hasZone ? s : `${s}+09:00`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export const minutes = (n: number) => n * 60_000;
