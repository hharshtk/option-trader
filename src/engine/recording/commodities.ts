// The commodity recorder: on every weekday it holds the nearest MCX futures of each commodity in
// COMMODITIES on the main feed in Full mode (last trade, volume, OI and 5-level depth), from 15
// minutes before MCX opens to 23:59 IST, so the evening session is journaled like the NIFTY day.
// Every contract is described in the main journal (an `instruments` control record with exchange
// "MCX"), so a day can be read after its contracts have expired.
//
// MCX's hours live here, not in config/engine/calendar.json: every segment in the calendar blocks
// replays while it is open, and MCX is open until nearly midnight. MCX holidays aren't listed; on
// one the contracts are held and nothing arrives. During a replay the live feed is swapped out,
// so nothing is recorded until it comes back.
//
// The contracts go on the main socket, not one of their own: prod and a dev engine already use
// four of Dhan's five sockets during NSE hours, and a commodity socket on each would make six,
// at which Dhan cuts the oldest.

import type { CommodityStatus } from "../../lib/engine/protocol.ts";
import type { FeedHub } from "../../lib/live/feed/feed-hub.ts";
import { instrumentKey, parseInstrumentKey, type Instrument } from "../../lib/live/feed/packets.ts";
import type { Journal } from "../journal/writer.ts";
import type { Health } from "../telemetry/health.ts";
import type { Logger } from "../telemetry/logger.ts";
import type { IndexFuture } from "./futures.ts";

const MINUTE_MS = 60_000;
/** MCX opens at 09:00 IST. */
const OPEN_MINUTE = 9 * 60;
/** The window opens 15 minutes before MCX does. */
const START_MINUTE = OPEN_MINUTE - 15;
/**
 * MCX closes at 23:30 IST, or 23:55 from November to March while the US is on standard time. The
 * window runs to 23:59 either way, so the whole session lands in the day's journal file.
 */
const END_MINUTE = 23 * 60 + 59;
const RETRY_MS = 2 * MINUTE_MS;

/** Dhan's underlying symbols: crude oil, gold mini, natural gas and silver mini. */
export const COMMODITIES: readonly string[] = ["CRUDEOIL", "GOLDM", "NATURALGAS", "SILVERM"];
/** Nearest futures held per commodity, so the roll to the next month is recorded on both sides. */
export const FUTURES_EACH = 2;

export interface CommodityRecorder {
  /** Call once a second. */
  tick(): void;
  status(): CommodityStatus;
  shutdown(): void;
}

interface Leg {
  name: string;
  futures: IndexFuture[];
  problem: string | null;
}

interface Day {
  date: string;
  window: { start: number; end: number };
  legs: Leg[];
  loading: boolean;
  loadedAt: number;
  /** Instruments held on the hub, and which hub holds them (a replay swaps the hub out). */
  held: Map<string, Instrument>;
  heldOn: object | null;
  /** Keys already described in the journal. */
  described: Set<string>;
}

export function createCommodityRecorder({
  log,
  health,
  now,
  istDate,
  hub,
  journal,
  loadFutures,
  commodities = COMMODITIES,
}: {
  log: Logger;
  health: Health;
  now: () => number;
  /** The IST date of an instant, YYYY-MM-DD. */
  istDate: (time: number) => string;
  /** The live feed's hub; null during a replay, when nothing is recorded. */
  hub: () => Pick<FeedHub, "acquire" | "release"> | null;
  /** The main journal, for the `instruments` records. */
  journal: Pick<Journal, "control">;
  /** MCX futures of one commodity, nearest expiry first. */
  loadFutures: (marketDate: string, underlying: string) => Promise<{ futures: IndexFuture[]; problem: string | null }>;
  commodities?: readonly string[];
}): CommodityRecorder {
  let day: Day | null = null;

  function windowFor(time: number) {
    const date = istDate(time);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) return null;
    const midnight = Date.parse(`${date}T00:00:00+05:30`);
    return { date, start: midnight + START_MINUTE * MINUTE_MS, end: midnight + END_MINUTE * MINUTE_MS };
  }

  function dayProblem(current: Day) {
    const problems = current.legs.filter((leg) => leg.problem).map((leg) => `${leg.name}: ${leg.problem}`);
    return problems.length > 0 ? problems.join("; ") : null;
  }

  function releaseAll(current: Day) {
    const live = hub();
    if (live && current.heldOn === live && current.held.size > 0) live.release([...current.held.values()]);
    current.held.clear();
    current.heldOn = null;
  }

  async function load(current: Day) {
    current.loading = true;
    current.loadedAt = now();
    try {
      // One after another: the first may download Dhan's instrument file, which the rest then reuse.
      for (const leg of current.legs) {
        try {
          const { futures, problem } = await loadFutures(current.date, leg.name);
          if (day !== current) return;
          const picked = futures.slice(0, FUTURES_EACH);
          if (picked.map((f) => f.feedKey).join() !== leg.futures.map((f) => f.feedKey).join() && picked.length > 0) {
            log.info(`recording ${current.date}: ${picked.map((f) => f.name).join(", ")}`);
          }
          leg.futures = picked;
          leg.problem = problem;
          if (problem) log.warn(`${leg.name}: ${problem}`);
        } catch (error) {
          if (day !== current) return;
          leg.problem = `Could not load contracts: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
          log.warn(`${leg.name}: ${leg.problem}`);
        }
      }
    } finally {
      current.loading = false;
    }
  }

  function hold(current: Day) {
    const live = hub();
    if (!live) return;
    if (current.heldOn !== live) {
      // A new feed (back from a replay): nothing held carries over.
      current.held.clear();
      current.heldOn = live;
    }
    const added: Instrument[] = [];
    const names: Record<string, string> = {};
    const items: Record<string, unknown>[] = [];
    for (const leg of current.legs) {
      for (const future of leg.futures) {
        const instrument = parseInstrumentKey(future.feedKey);
        if (!instrument) continue;
        const key = instrumentKey(instrument);
        if (current.held.has(key)) continue;
        current.held.set(key, instrument);
        added.push(instrument);
        names[key] = future.name;
        if (!current.described.has(key)) {
          current.described.add(key);
          items.push({ key, kind: "future", exchange: "MCX", underlying: leg.name, name: future.name, expiry: future.expiry, lotSize: future.lotSize });
        }
      }
    }
    // Named, so the Live Feed page shows "CRUDEOIL DEC FUT" rather than its ID.
    if (added.length > 0) live.acquire(added, "full", names);
    if (items.length > 0) journal.control("instruments", { source: "commodities", date: current.date, items }, now());
  }

  function reportHealth(current: Day | null) {
    const problem = current ? dayProblem(current) : null;
    if (problem) health.set("commodities", "degraded", problem);
    else health.set("commodities", "ok");
  }

  return {
    tick() {
      const time = now();
      const today = windowFor(time);
      const active = today !== null && time >= today.start && time <= today.end && hub() !== null;

      if (!active || (day && day.date !== today?.date)) {
        if (day) {
          releaseAll(day);
          log.info(`recording ${day.date} stopped`);
          day = null;
        }
        if (!active) return reportHealth(null);
      }
      if (!today) return;

      if (!day) {
        day = {
          date: today.date,
          window: { start: today.start, end: today.end },
          legs: commodities.map((name) => ({ name, futures: [], problem: null })),
          loading: false,
          loadedAt: 0,
          held: new Map(),
          heldOn: null,
          described: new Set(),
        };
        void load(day);
      } else if (!day.loading && day.legs.some((leg) => leg.problem || leg.futures.length === 0) && time - day.loadedAt > RETRY_MS) {
        void load(day);
      }

      if (!day.loading) hold(day);
      reportHealth(day);
    },

    status() {
      const time = now();
      const today = windowFor(time);
      const live = hub() !== null;
      const legs = day?.legs ?? commodities.map((name) => ({ name, futures: [], problem: null }));
      const anyFutures = legs.some((leg) => leg.futures.length > 0);
      const problem = day ? dayProblem(day) : null;
      const state: CommodityStatus["state"] = !day ? "idle" : day.loading && !anyFutures ? "loading" : problem && !anyFutures ? "waiting" : "recording";
      const note = !live
        ? "Paused: the feed is replaying a recorded day"
        : !day
          ? today && time < today.start
            ? `Starts at ${clockOf(START_MINUTE)} IST, 15 minutes before MCX opens`
            : `MCX closed: starts at ${clockOf(START_MINUTE)} IST on the next weekday`
          : problem ?? `Recording until ${clockOf(END_MINUTE)} IST`;
      return {
        state,
        note,
        date: day?.date ?? null,
        window: day?.window ?? (today && time < today.end ? { start: today.start, end: today.end } : null),
        commodities: legs.map((leg) => ({
          name: leg.name,
          futures: leg.futures.map((future) => ({ key: future.feedKey, name: future.name, expiry: future.expiry })),
          problem: leg.problem,
        })),
        instruments: day?.held.size ?? 0,
      };
    },

    shutdown() {
      if (day) releaseAll(day);
      day = null;
    },
  };
}

/** "HH:MM" of a minute of the day. */
function clockOf(minute: number) {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}
