// Bot が使う道具
import type { ToolDefinition, ToolDriver, ToolResult } from "@karakuri/plugin-sdk";
import { type Fetch, type Leg, RouteFinder, type RouteKeys } from "./route.js";
import { routeConfig, travelConfig } from "./settings.js";
import { type CalendarEvent, checkTravel, type TravelState } from "./travel.js";

export const STATE_KEY = "travel_state";

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "route_time",
    label: "経路と所要時間",
    description:
      "出発地から行き先まで、指定の時刻に着く公共交通の所要時間・経路・距離を調べます（近ければ徒歩）。出発地と行き先がほぼ同じ場所なら near: true（移動不要）を返します。複数の区間をまとめて渡せます。",
    defaultAction: "allow",
    inputSchema: {
      type: "object",
      properties: {
        legs: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "答えと対応づけるための任意の ID" },
              from: { type: "string", description: "出発地の住所か「緯度,経度」。省略か「自宅」なら自宅" },
              to: { type: "string", description: "行き先の住所か「緯度,経度」" },
              arrive: { type: "string", description: "到着時刻（ISO 8601。タイムゾーンがなければ日本時間）" },
            },
            required: ["to", "arrive"],
          },
        },
      },
      required: ["legs"],
    },
  },
  {
    name: "travel_check",
    label: "移動予定と重なりの確認",
    description:
      "カレンダーの予定の一覧から、足すべき移動予定（経路と所要時間を調べて出発時刻を決めたもの）と、予定の重なり・間に合わない移動を返します。カレンダーには書き込みません。create の各予定は、calendar・summary・start・end・description をそのまま使って作ります。一度返した移動予定と指摘は、次からは返しません。nothing が true なら報告することはありません。",
    defaultAction: "allow",
    inputSchema: {
      type: "object",
      properties: {
        events: {
          type: "array",
          description: "これから先の予定。取り消された予定は除く。終日の予定は無視する",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "カレンダーの予定 ID" },
              title: { type: "string" },
              start: { type: "string", description: "開始（時刻つきの ISO 8601）" },
              end: { type: "string", description: "終了（時刻つきの ISO 8601）" },
              location: { type: "string" },
              calendar: { type: "string", enum: ["main", "travel"], description: "「移動時間」カレンダーの予定なら travel" },
              description: { type: "string" },
            },
            required: ["id", "start", "end"],
          },
        },
      },
      required: ["events"],
    },
  },
];

const text = (body: unknown): ToolResult => ({ content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body, null, 1) }] });
const fail = (msg: string): ToolResult => ({ ...text(msg), isError: true });

export interface Deps {
  settings(): Promise<Record<string, unknown>>;
  keys(): Promise<RouteKeys>;
  kv: { get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void> };
  invalid(m: string): Error;
  fetch?: Fetch;
  now?: () => Date;
}

export function createToolDriver(deps: Deps): ToolDriver {
  // travel_check の記録を読み書きする間は 1 本ずつ
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => undefined);
    return p;
  };

  const finder = async () => {
    const v = await deps.settings();
    const cfg = routeConfig(v);
    if (!cfg) return { error: "自宅の緯度・経度がプラグインの設定に入っていません", finder: undefined, settings: v } as const;
    return { finder: new RouteFinder(cfg, await deps.keys(), deps.fetch), settings: v } as const;
  };

  return {
    kind: "route",
    label: "経路と移動時間",
    description: "公共交通の所要時間と、カレンダーの予定に足す移動予定（API キーや自宅の位置はプラグインの設定画面で設定します）",
    multiple: false,
    fields: [],
    parseConfig: () => ({}),

    async discover() {
      return TOOL_DEFINITIONS;
    },

    async execute(_p, tool, rawArgs) {
      const a = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
      switch (tool) {
        case "route_time": {
          if (!Array.isArray(a.legs) || !a.legs.length) throw deps.invalid("legs に 1 件以上の区間を入れてください");
          const f = await finder();
          if (!f.finder) return fail(f.error);
          return text(await f.finder.run(a.legs as Leg[]));
        }
        case "travel_check": {
          if (!Array.isArray(a.events)) throw deps.invalid("events に予定の配列を入れてください");
          const f = await finder();
          if (!f.finder) return fail(f.error);
          const cfg = travelConfig(f.settings);
          if (!cfg.travelCalendar) return fail("「移動時間」カレンダーの ID がプラグインの設定に入っていません");
          return serial(async () => {
            const state = (await deps.kv.get<TravelState>(STATE_KEY)) ?? { reported: [] };
            const r = await checkTravel(cfg, state, a.events as CalendarEvent[], (legs) => f.finder.run(legs), deps.now?.());
            await deps.kv.set(STATE_KEY, state);
            return text(r);
          });
        }
        default:
          throw deps.invalid(`知らない道具です: ${tool}`);
      }
    },
  };
}
