import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { encodeRecord, MAGIC } from "../engine/journal/format.ts";
import { getParquetStore } from "../lib/db/parquet-store.ts";
import { isCommand, results, type Trade } from "../lib/spread-desk.ts";
import { roundTripCharges, paise } from "../lib/trading/charges.ts";
import { PaperBook } from "./book.ts";
import { signal, type Quote } from "./market.ts";
import { createRunner, ledgerStore } from "./runner.ts";

const date = "2026-12-14";
const start = Date.parse(date + "T10:00:00+05:30");
const future = "NSE_FNO:1";
const items = [1, 2, 3, 4, 5].map((id, index) => ({
  key: "NSE_FNO:" + id, kind: index ? "option" : "future", underlying: "NIFTY",
  expiry: "2026-12-15", lotSize: 65,
  type: id <= 3 ? "CE" : "PE", strike: [0, 25000, 25050, 25000, 24950][index],
}));
const control = { kind: "instruments", source: "recorder", date, items };
function q(at: number, bid: number, bidQty = 650, askQty = 650): Quote {
  return { at, bid, ask: bid + 0.1, bidQty, askQty };
}

function quotes(book: PaperBook, at: number, long = 100, short = 80) {
  const market = book.market;
  market.spot = { value: 25000, at };
  market.books.set(future, q(at, 25000 + (at - start) / 1000, 650, 130));
  market.books.set(items[1].key, q(at, long));
  market.books.set(items[2].key, q(at, short));
}

function pending() {
  const book = new PaperBook({ armed: true, days: [] });
  book.roll(start);
  book.market.read({ type: "control", control, seq: 1, recvTs: start, connection: 1 }, date, start);
  for (let i = 0; i < 4; i++) {
    const at = start + i * 250;
    quotes(book, at);
    book.tick(at);
  }
  assert.equal(book.pending?.strategy, "pressure");
  return book;
}

function opened() {
  const book = pending();
  quotes(book, start + 1000);
  book.tick(start + 1000);
  assert.ok(book.ledger.days[0].position);
  return book;
}

test("both pressure directions and a recovery require distinct book evidence", () => {
  assert.deepEqual(signal([0, 1, 2, 3].map(i => q(i * 300, 25000 - i, 65))), { strategy: "pressure", up: false });
  const shock = [q(0, 100), q(1000, 100), q(2000, 96, 65), q(3000, 98)];
  assert.deepEqual(signal(shock), { strategy: "recovery", up: true });
  shock[3].bidQty = 100;
  assert.equal(signal(shock), null);
  const book = pending();
  assert.equal(book.market.pair(false, 25000)?.short.strike, 24950);
  book.market.contracts.get(items[4].key)!.lotSize++;
  assert.equal(book.market.pair(false, 25000), null);
  assert.equal(isCommand("live"), false);
});

test("no fill from signal quotes, one updated leg, thin size, high debit, wide quotes or stale data", () => {
  const b = pending();
  b.tick(start + 800);
  assert.equal(b.ledger.days[0].position, null);
  b.market.books.set(items[1].key, q(start + 900, 100));
  b.tick(start + 900);
  assert.equal(b.ledger.days[0].position, null);
  quotes(b, start + 1000, 100, 60);
  assert.match(b.tick(start + 1000), /debit/);
  quotes(b, start + 1100);
  b.market.books.get(items[2].key)!.bidQty = 64;
  assert.match(b.tick(start + 1100), /thin/);
  quotes(b, start + 1200);
  b.market.books.get(items[1].key)!.ask = 104;
  assert.match(b.tick(start + 1200), /wide/);
  b.tick(start + 4000);
  assert.equal(b.pending, null);
  assert.equal(b.ledger.days[0].position, null);
});

test("stop survives a pause, waits for both new quotes and pays fees for four fills", () => {
  const b = opened();
  const day = b.ledger.days[0];
  assert.equal(day.position?.debit, 1313);
  b.command("pause", start + 1100);
  quotes(b, start + 1200, 93);
  b.tick(start + 1200);
  assert.equal(day.position?.exit?.reason, "Stop-loss");
  b.market.books.set(items[1].key, q(start + 1400, 92));
  b.tick(start + 1400);
  assert.equal(day.trades.length, 0);
  b.market.books.set(items[2].key, q(start + 1500, 81));
  b.tick(start + 1500);
  const t = day.trades[0];
  const fees = roundTripCharges(100.15 * 65, 91.95 * 65).total + roundTripCharges(81.15 * 65, 79.95 * 65).total;
  assert.equal(t.fees, paise(fees));
  assert.equal(t.net, paise(10.8 * 65 - 1313 - fees));
  assert.equal(day.position, null);
  assert.equal(b.ledger.armed, false);
});

test("manual, profit, timeout, disconnect and square-off exits latch without a fake fill", () => {
  for (const [reason, at] of [
    ["Manual close", start + 1500], ["Target", start + 1500], ["Time limit", start + 601000],
    ["Feed or liquidity gap", start + 4000], ["Square-off", Date.parse(date + "T15:10:00+05:30")],
  ] as const) {
    const b = opened();
    if (reason === "Manual close") b.command("flatten", at);
    if (reason === "Target") quotes(b, at, 115);
    b.tick(at);
    const day = b.ledger.days[0];
    assert.equal(day.position?.exit?.reason, reason);
    assert.equal(day.trades.length, 0);
    b.tick(start + 86400000);
    assert.ok(day.position);
    assert.equal(b.ledger.armed, false);
    assert.equal(b.ledger.days[1].position, null);
  }
});

test("loss budget, daily cap, cooldown and streak block new entries", () => {
  const b = pending();
  const day = b.ledger.days[0];
  const loss = { net: -1000, closed: start - 180000, exit: { reason: "Stop-loss" } } as Trade;
  day.trades = [loss, loss];
  quotes(b, start + 1000);
  assert.match(b.tick(start + 1000), /budget/);
  day.trades.push(loss);
  assert.match(b.tick(start + 1100), /Daily loss/);
  day.trades = day.trades.map(t => ({ ...t, net: -200 }));
  b.command("start", start + 1200);
  assert.match(b.tick(start + 1200), /consecutive/);
  day.trades = [...day.trades, ...day.trades];
  assert.match(b.tick(start + 1300), /trade limit/);
  day.trades = [{ ...loss, closed: start }];
  assert.match(b.tick(start + 1400), /Cooling/);
});

// Synthetic Full packets use the same byte layout as the recorder.
function full(id: number, bid: number) {
  const frame = Buffer.alloc(162);
  frame.writeUInt8(8);
  frame.writeInt16LE(162, 1);
  frame.writeUInt8(2, 3);
  frame.writeInt32LE(id, 4);
  frame.writeInt32LE(650, 62);
  frame.writeInt32LE(130, 66);
  frame.writeFloatLE(bid, 74);
  frame.writeFloatLE(bid + 0.1, 78);
  return frame;
}

function packet(at: number, i: number) {
  const spot = Buffer.alloc(16);
  spot.writeUInt8(1);
  spot.writeInt16LE(16, 1);
  spot.writeInt32LE(13, 4);
  spot.writeFloatLE(25000, 8);
  return encodeRecord("frame", 1, i + 3, at, Buffer.concat([spot, full(1, 25000 + i), full(2, 100), full(3, 80)]));
}

test("read-only journal tail skips pre-start prices, restores a position and saves manual exit through Parquet", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "spread-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = ledgerStore(getParquetStore(root), "test");
  await mkdir(path.join(root, "journal"));
  const file = path.join(root, "journal", date + ".bin");
  const metadata = encodeRecord("control", 1, 1, start - 4000, Buffer.from(JSON.stringify(control)));
  await writeFile(file, Buffer.concat([MAGIC, metadata, packet(start - 50, 0)]));
  let now = start;
  let runner = await createRunner(root, store, () => now);
  await runner.step("start");
  assert.equal(runner.status().spot, null);
  for (let i = 1; i <= 5; i++) {
    now += 250;
    await appendFile(file, packet(now, i));
    await runner.step();
  }
  assert.ok(runner.status().days[0].position);
  await runner.close();
  now += 100;
  runner = await createRunner(root, store, () => now);
  await runner.step("flatten");
  assert.equal(runner.status().days[0].position?.exit?.reason, "Manual close");
  now += 250;
  await appendFile(file, packet(now, 6));
  await runner.step();
  await runner.close();
  const ledger = await store.load();
  assert.equal(ledger.days[0].trades.length, 1);
  assert.equal(ledger.armed, false);
});

test("closed-trade drawdown and sessions are per signal, with unresolved days excluded from readiness", () => {
  const b = opened();
  const day = b.ledger.days[0];
  const data = b.status(start + 1000, null);
  day.trades = [150, -100.25, -200.1, 50].map(net => ({ strategy: "pressure", net } as Trade));
  day.trades.push({ strategy: "recovery", net: 500 } as Trade);
  assert.equal(results(data, "pressure").sessions, 0);
  data.closed = true;
  assert.equal(results(data, "pressure").sessions, 0);
  day.position = null;
  assert.deepEqual(results(data, "pressure"), { count: 4, wins: 2, net: -100.35, drawdown: 300.35, sessions: 1 });
  assert.equal(results(data, "recovery").drawdown, 0);
});

test("storage failure pauses entries and a successful retry keeps them paused", async t => {
  const log = t.mock.method(console, "error", () => {});
  let fail = true;
  const worker = await createRunner("unused", {
    load: async () => ({ armed: false, days: [] }),
    async save() {
      if (fail) throw new Error("unavailable");
    },
  }, () => start - 86400000);
  assert.equal(await worker.step("start"), false);
  assert.equal(log.mock.callCount(), 1);
  assert.match(worker.status().issue!, /ledger/);
  assert.equal(worker.status().armed, false);
  fail = false;
  assert.equal(await worker.step("start"), false);
  assert.equal(worker.status().issue, null);
  assert.equal(worker.status().armed, false);
  assert.equal(await worker.step("start"), true);
  assert.equal(worker.status().armed, true);
  await worker.close();
});
