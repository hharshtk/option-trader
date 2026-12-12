import assert from "node:assert/strict";
import test from "node:test";
import type { ParquetStore } from "../../lib/db/parquet-store.ts";
import type { Logger } from "../telemetry/logger.ts";
import { createFuturesSource } from "./futures.ts";

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

function fakeStore(rows: Record<string, unknown>[]) {
  const queries: { sql: string; values: Record<string, unknown> | undefined }[] = [];
  const store = {
    query: async (sql: (table: (key: string) => string) => string, values?: Record<string, unknown>) => {
      queries.push({ sql: sql((key) => `read_parquet('${key}')`), values });
      return rows;
    },
  } as unknown as ParquetStore;
  return { store, queries };
}

const row = { security_id: "576264", display_name: "CRUDEOIL DEC FUT", expiry: "2026-12-18", lot_size: 1, trading_date: "2026-11-26" };

test("index futures by default: NSE rows of the index futures table, keyed on NSE_FNO", async () => {
  const { store, queries } = fakeStore([{ ...row, security_id: "61471", display_name: "NIFTY DEC FUT" }]);
  const load = createFuturesSource({ store, log: silent, now: () => 0, download: async () => assert.fail("not stale") });
  const { futures, problem } = await load("2026-11-26");
  assert.equal(problem, null);
  assert.equal(futures[0].feedKey, "NSE_FNO:61471");
  assert.match(queries[0].sql, /read_parquet\('instruments\/index-futures\.parquet'\)/);
  assert.deepEqual(queries[0].values, { marketDate: "2026-11-26", underlying: "NIFTY", exchange: "NSE" });
});

test("commodity futures: MCX rows of their own table, keyed on MCX_COMM", async () => {
  const { store, queries } = fakeStore([row]);
  const load = createFuturesSource({
    store,
    log: silent,
    now: () => 0,
    download: async () => assert.fail("not stale"),
    table: "instruments/commodity-futures.parquet",
    exchange: "MCX",
    segment: "MCX_COMM",
    what: "commodity futures",
  });
  const { futures } = await load("2026-11-26", "CRUDEOIL");
  assert.deepEqual(futures, [{ securityId: "576264", feedKey: "MCX_COMM:576264", name: "CRUDEOIL DEC FUT", expiry: "2026-12-18", lotSize: 1 }]);
  assert.match(queries[0].sql, /commodity-futures\.parquet/);
  assert.equal(queries[0].values?.exchange, "MCX");
});

test("a missing table downloads Dhan's file once, and says what is missing", async () => {
  const { store } = fakeStore([]);
  let downloads = 0;
  const load = createFuturesSource({
    store,
    log: silent,
    now: () => 20 * 60_000,
    download: async () => (downloads += 1),
    table: "instruments/commodity-futures.parquet",
    exchange: "MCX",
    segment: "MCX_COMM",
    what: "commodity futures",
  });
  const first = await load("2026-11-26", "GOLDM");
  await load("2026-11-26", "GOLDM");
  assert.equal(downloads, 1);
  assert.match(first.problem ?? "", /No GOLDM futures in the commodity futures table/);
});
