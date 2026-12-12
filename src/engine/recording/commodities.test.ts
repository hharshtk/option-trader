import assert from "node:assert/strict";
import test from "node:test";
import { instrumentKey, type FeedMode, type Instrument } from "../../lib/live/feed/packets.ts";
import { createSessionCalendar } from "../market/session-calendar.ts";
import { createHealth } from "../telemetry/health.ts";
import type { Logger } from "../telemetry/logger.ts";
import { createCommodityRecorder, FUTURES_EACH } from "./commodities.ts";
import type { IndexFuture } from "./futures.ts";

const ist = (value: string) => Date.parse(`${value}+05:30`);
const FRIDAY = "2026-11-27";
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

const future = (securityId: string, name: string, expiry: string): IndexFuture => ({
  securityId,
  feedKey: `MCX_COMM:${securityId}`,
  name,
  expiry,
  lotSize: 1,
});

// Nearest expiry first, as the futures table returns them.
const FUTURES: Record<string, IndexFuture[]> = {
  CRUDEOIL: [future("576264", "CRUDEOIL DEC FUT", "2026-12-18"), future("580377", "CRUDEOIL JAN FUT", "2027-01-19"), future("582828", "CRUDEOIL FEB FUT", "2027-02-19")],
  GOLDM: [future("575011", "GOLDM DEC FUT", "2026-12-04"), future("578779", "GOLDM JAN FUT", "2027-01-05")],
  NATURALGAS: [future("578249", "NATURALGAS DEC FUT", "2026-12-28"), future("581135", "NATURALGAS JAN FUT", "2027-01-25")],
  SILVERM: [future("483080", "SILVERM NOV FUT", "2026-11-30"), future("564620", "SILVERM FEB FUT", "2027-02-26")],
};
const NEAREST = Object.values(FUTURES).flatMap((list) => list.slice(0, FUTURES_EACH).map((f) => f.feedKey));

function setup(futures: Record<string, IndexFuture[]> = FUTURES) {
  let time = ist(`${FRIDAY}T08:00:00`);
  const held = new Map<string, number>();
  const modes = new Map<string, FeedMode>();
  const named = new Map<string, string>();
  const hub = {
    acquire(instruments: Instrument[], mode: FeedMode = "ticker", names: Record<string, string> = {}) {
      for (const instrument of instruments) {
        const key = instrumentKey(instrument);
        held.set(key, (held.get(key) ?? 0) + 1);
        modes.set(key, mode);
        if (names[key]) named.set(key, names[key]);
      }
    },
    release(instruments: Instrument[]) {
      for (const instrument of instruments) {
        const key = instrumentKey(instrument);
        held.set(key, (held.get(key) ?? 0) - 1);
      }
    },
  };
  let live: typeof hub | null = hub;
  const health = createHealth(() => time);
  const controls: { kind: string; data: Record<string, unknown> }[] = [];
  const loads: string[] = [];
  const recorder = createCommodityRecorder({
    log: silent,
    health,
    now: () => time,
    istDate: createSessionCalendar().istDate,
    hub: () => live,
    journal: { control: (kind, data) => controls.push({ kind, data }) },
    loadFutures: async (_date, underlying) => {
      loads.push(underlying);
      const list = futures[underlying] ?? [];
      return { futures: list, problem: list.length === 0 ? `No ${underlying} futures in the commodity futures table` : null };
    },
  });
  return {
    recorder,
    held,
    modes,
    named,
    controls,
    loads,
    health: () => health.list().find((c) => c.component === "commodities"),
    at: (value: string) => (time = ist(value.includes("T") ? value : `${FRIDAY}T${value}`)),
    replay: (on: boolean) => (live = on ? null : hub),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const heldKeys = (held: Map<string, number>) => [...held].filter(([, count]) => count > 0).map(([key]) => key);

test("before the window it holds nothing and says when it starts", () => {
  const r = setup();
  r.recorder.tick();
  assert.equal(r.held.size, 0);
  const status = r.recorder.status();
  assert.equal(status.state, "idle");
  assert.match(status.note, /Starts at 08:45 IST/);
  assert.deepEqual(status.window, { start: ist(`${FRIDAY}T08:45:00`), end: ist(`${FRIDAY}T23:59:00`) });
});

test("in the window it holds each commodity's two nearest futures in full mode and describes them once", async () => {
  const r = setup();
  r.at("08:45:00");
  r.recorder.tick();
  await settle();
  r.recorder.tick();
  r.recorder.tick();

  assert.deepEqual(heldKeys(r.held).sort(), [...NEAREST].sort());
  assert.ok([...r.modes.values()].every((mode) => mode === "full"));
  assert.equal(r.named.get("MCX_COMM:576264"), "CRUDEOIL DEC FUT", "named for the Live Feed page");
  const described = r.controls.filter((c) => c.kind === "instruments");
  assert.equal(described.length, 1);
  assert.equal(described[0].data.source, "commodities");
  const items = described[0].data.items as Record<string, unknown>[];
  assert.deepEqual(items.map((item) => item.key).sort(), [...NEAREST].sort());
  assert.deepEqual(items.find((item) => item.key === "MCX_COMM:576264"), {
    key: "MCX_COMM:576264",
    kind: "future",
    exchange: "MCX",
    underlying: "CRUDEOIL",
    name: "CRUDEOIL DEC FUT",
    expiry: "2026-12-18",
    lotSize: 1,
  });

  const status = r.recorder.status();
  assert.equal(status.state, "recording");
  assert.equal(status.note, "Recording until 23:59 IST");
  assert.equal(status.instruments, NEAREST.length);
  assert.deepEqual(status.commodities.find((c) => c.name === "CRUDEOIL")?.futures.map((f) => f.name), ["CRUDEOIL DEC FUT", "CRUDEOIL JAN FUT"]);
  assert.equal(r.health()?.state, "ok");
});

test("it lets go at 23:59 and stays off at weekends", async () => {
  const r = setup();
  r.at("21:00:00");
  r.recorder.tick();
  await settle();
  r.recorder.tick();
  assert.equal(heldKeys(r.held).length, NEAREST.length);

  r.at("23:59:01");
  r.recorder.tick();
  assert.deepEqual(heldKeys(r.held), []);
  const status = r.recorder.status();
  assert.equal(status.state, "idle");
  assert.equal(status.note, "MCX closed: starts at 08:45 IST on the next weekday");

  r.at("2026-11-28T10:00:00"); // Saturday
  r.recorder.tick();
  await settle();
  r.recorder.tick();
  assert.deepEqual(heldKeys(r.held), []);
  assert.equal(r.recorder.status().window, null);
});

test("a commodity without contracts is reported and tried again", async () => {
  const futures = { ...FUTURES, GOLDM: [] as IndexFuture[] };
  const r = setup(futures);
  r.at("09:00:00");
  r.recorder.tick();
  await settle();
  r.recorder.tick();
  assert.equal(heldKeys(r.held).length, NEAREST.length - FUTURES_EACH);
  assert.equal(r.health()?.state, "degraded");
  assert.match(r.health()?.reason ?? "", /GOLDM: No GOLDM futures/);
  assert.equal(r.recorder.status().state, "recording");

  // Dhan's file is downloaded again and now has gold.
  futures.GOLDM = FUTURES.GOLDM;
  r.at("09:01:00");
  r.recorder.tick();
  assert.equal(r.loads.filter((name) => name === "GOLDM").length, 1, "no retry within two minutes");
  r.at("09:02:01");
  r.recorder.tick();
  await settle();
  r.recorder.tick();
  assert.deepEqual(heldKeys(r.held).sort(), [...NEAREST].sort());
  assert.equal(r.health()?.state, "ok");
});

test("a replay pauses it, and back on the live feed it holds the contracts again", async () => {
  const r = setup();
  r.at("19:00:00");
  r.recorder.tick();
  await settle();
  r.recorder.tick();
  assert.equal(heldKeys(r.held).length, NEAREST.length);

  r.replay(true);
  r.recorder.tick();
  const paused = r.recorder.status();
  assert.equal(paused.state, "idle");
  assert.equal(paused.note, "Paused: the feed is replaying a recorded day");
  assert.equal(paused.instruments, 0);

  // A new live hub after the replay: everything is subscribed on it again.
  r.held.clear();
  r.replay(false);
  r.recorder.tick();
  await settle();
  r.recorder.tick();
  assert.deepEqual(heldKeys(r.held).sort(), [...NEAREST].sort());
  assert.equal(r.recorder.status().state, "recording");
});

test("shutdown releases what it holds", async () => {
  const r = setup();
  r.at("12:00:00");
  r.recorder.tick();
  await settle();
  r.recorder.tick();
  r.recorder.shutdown();
  assert.deepEqual(heldKeys(r.held), []);
});
