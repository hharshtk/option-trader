import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getParquetStore } from "../lib/db/parquet-store.ts";
import { results, type Contract } from "../lib/spread-desk.ts";
import { PaperBook } from "./book.ts";
import { LiveModel } from "./live-model.ts";
import { OptionSignals } from "./option-signals.ts";
import { ledgerStore } from "./runner.ts";

const start = Date.parse("2026-12-14T10:00:00+05:30");
const call: Contract = { key: "NSE_FNO:2", type: "CE", expiry: "2026-12-15", strike: 25000, lotSize: 65 };
const put: Contract = { ...call, key: "NSE_FNO:4", type: "PE" };

function quote(at: number, bid = 100) {
  return { at, bid, ask: bid + 0.1, bidQty: 650, askQty: 650 };
}

test("30-minute flow requires both sides, counts only new volume and rejects old prints", () => {
  for (const up of [true, false]) {
    const options = new OptionSignals();
    const ambiguous = new OptionSignals();
    for (let i = 0; i <= 1801; i++) {
      const at = start + i * 1000;
      const q = quote(at);
      options.observe(call, q, i * 65, up ? q.ask : q.bid, 65);
      options.observe(put, q, i * 65, up ? q.bid : q.ask, 65);
      // Repeated copies of the last trade must not dilute the signal.
      options.observe(call, q, i * 65, up ? q.bid : q.ask, 65);
      ambiguous.observe(call, q, i * 65, q.ask, 65);
      ambiguous.observe(put, q, i * 65, 100.05, 65);
      if (i === 1800) assert.equal(options.imbalance(at), null);
    }
    const now = start + 1801000;
    const idea = options.imbalance(now);
    assert.equal(idea?.up, up);
    assert.equal(idea?.strategy, "flow");
    assert.match(idea!.evidence!, /100.0%/);
    assert.equal(ambiguous.imbalance(now), null);
    assert.equal(options.imbalance(now + 3000), null);
  }
});

test("option momentum needs price and aggressive buying in the same contract", () => {
  const options = new OptionSignals();
  for (let i = 0; i <= 30; i++) {
    const at = start + i * 1000;
    const q = quote(at, 100 + i * 0.15);
    options.observe(put, q, i * 65, q.ask, 65);
    options.observe(call, q, i * 65, q.bid - 0.15, 65);
    if (i < 30) assert.equal(options.continuation(put, at), null);
  }
  assert.equal(options.continuation(call, start + 30000), null);
  assert.equal(options.continuation(put, start + 30000)?.up, false);
  options.observe(put, quote(start + 31000, 105), 65, 105.1, 65);
  assert.equal(options.continuation(put, start + 31000), null, "volume reset");
});

test("live model waits for mature five-minute labels, both classes and a full warm-up", () => {
  const model = new LiveModel();
  const oneSide = new LiveModel();
  for (let i = 0; i < 122; i++) {
    const side = (i % 2 ? 1 : -1) * (i % 120 < 60 ? 1 : -1);
    const spot = 25000 + side * 2;
    const q = { at: start + i * 5000, spot, mid: spot, spread: 0.1, imbalance: -0.8 * side };
    const score = model.observe(q);
    assert.equal(model.observe(q), null);
    assert.equal(model.count, Math.max(0, i - 60));
    assert.equal(oneSide.observe({ ...q, spot: 25000 + i }), null);
    if (i < 120) assert.equal(score, null);
    else assert.equal(Math.sign(score!), -side);
  }
  assert.equal(oneSide.status, "Waiting for both directions");
  const before = model.count;
  model.observe({ at: start + 1000000, spot: 25000, mid: 25000, spread: 0.2, imbalance: 0 });
  assert.equal(model.count, before, "late outcomes must not become labels");
});

function desk() {
  const b = new PaperBook({ armed: true, days: [] });
  b.roll(start);
  const items = [
    { kind: "future", key: "NSE_FNO:1", expiry: "2026-12-29" },
    call, put, { ...call, key: "NSE_FNO:3", strike: 25050 }, { ...put, key: "NSE_FNO:5", strike: 24950 },
  ].map(i => ({ kind: "option", underlying: "NIFTY", ...i }));
  b.market.read({ type: "control", recvTs: start, seq: 1, connection: 1,
    control: { kind: "instruments", source: "recorder", date: b.date, items } }, b.date, start);
  return b;
}

function full(id: number, bid: number, i: number, buy: boolean) {
  const frame = Buffer.alloc(162);
  frame.writeUInt8(8);
  frame.writeInt16LE(162, 1);
  frame.writeUInt8(2, 3);
  frame.writeInt32LE(id, 4);
  frame.writeFloatLE(bid + (buy ? 0.1 : 0), 8);
  frame.writeInt16LE(65, 12);
  frame.writeInt32LE(i * 65, 22);
  frame.writeInt32LE(650, 62);
  frame.writeInt32LE(650, 66);
  frame.writeFloatLE(bid, 74);
  frame.writeFloatLE(bid + 0.1, 78);
  return frame;
}

function feed(b: PaperBook, i: number, rising: boolean) {
  const at = start + i * 1000;
  b.market.spot = { at, value: 25000 };
  const frame = Buffer.concat([
    full(1, 25000, i, true), full(2, rising ? 100 + i * 0.2 : 100, i, true),
    full(3, 80, i, true), full(4, 100, i, false), full(5, 80, i, false),
  ]);
  b.market.read({ type: "frame", frame, seq: i + 2, connection: 1, recvTs: at }, b.date, start);
  b.tick(at);
}

test("new option signals use fresh Full packets and the existing two-leg execution path", () => {
  for (const rising of [true, false]) {
    const b = desk();
    const due = rising ? 30 : 1801;
    for (let i = 0; i <= due; i++) feed(b, i, rising);
    const strategy = rising ? "continuation" : "flow";
    assert.equal(b.pending?.strategy, strategy);
    assert.equal(b.ledger.days.at(-1)?.position, null);
    feed(b, due + 1, rising);
    const position = b.ledger.days[0].position;
    assert.equal(position?.strategy, strategy);
    assert.ok(position?.evidence);
    assert.equal(position?.long.key, call.key);
    assert.equal(position?.short.strike, 25050);
    b.market.reset();
    assert.match(b.market.researchStatus(start + due * 1000).flow, /^0 /);
  }
});

test("a five-minute model signal uses the same paper gate and is discarded on reset", () => {
  const b = desk();
  for (let i = 0; i <= 120; i++) {
    const at = start + i * 5000;
    const side = (i % 2 ? 1 : -1) * (i % 120 < 60 ? 1 : -1);
    const spot = 25000 + side * 2;
    b.market.spot = { at, value: spot };
    b.market.books.set("NSE_FNO:1", { ...quote(at, spot - 0.05), bidQty: 500 - side * 400, askQty: 500 + side * 400 });
    b.tick(at);
    if (i < 120) assert.equal(b.pending, null);
  }
  assert.equal(b.pending?.strategy, "elm");
  b.command("pause", start + 600001);
  assert.equal(b.pending, null);
  b.market.reset();
  assert.match(b.market.researchStatus(start + 600001).elm, /^0 /);
});

test("upgrade retains v1 risk, history and pause without mixing version results", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "spread-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = getParquetStore(root);
  const b = desk();
  const day = b.ledger.days[0];
  const old = { ...day, position: { strategy: "pressure", opened: start }, trades: [{ strategy: "pressure", net: -500 }] };
  await store.write("spreads/test/v1.parquet", { session_date: "VARCHAR", armed: "BOOLEAN", payload: "VARCHAR" },
    [{ session_date: b.date, armed: false, payload: JSON.stringify(old) }]);
  const file = ledgerStore(store, "test");
  const ledger = await file.load();
  assert.equal(ledger.armed, false);
  assert.equal(ledger.days[0].position?.version, 1);
  assert.equal(ledger.days[0].trades[0].net, -500);
  assert.equal(results({ ...b.status(start, null), ...ledger }, "pressure").count, 0);
  await file.save({ ...ledger, armed: true });
  assert.equal((await file.load()).armed, true);
});

test("early fills leave room for other signals and never override the shared cooldown", () => {
  const b = desk();
  for (let i = 0; i <= 31; i++) feed(b, i, true);
  b.command("flatten", start + 31500);
  feed(b, 32, true);
  b.command("start", start + 33000);
  const day = b.ledger.days[0];
  assert.equal(day.trades.length, 1);
  b.market.research = () => [{ strategy: "flow", up: true }];
  feed(b, 33, true);
  assert.match(b.message, /Cooling/);
  assert.equal(b.pending, null);
  b.market.research = () => [{ strategy: "continuation", up: true }];
  feed(b, 155, true);
  assert.equal(b.pending, null);
  b.market.research = () => [{ strategy: "continuation", up: true }, { strategy: "flow", up: false }];
  feed(b, 156, true);
  assert.equal(b.status(start + 156000, null).pending?.strategy, "flow");
  assert.equal(b.status(start + 156000, null).pending?.long.type, "PE");
});
