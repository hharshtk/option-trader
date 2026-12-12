// The futures the recorders stream, from a futures table that the daily download of Dhan's
// instrument file writes: index futures (instruments/index-futures.parquet) by default, or MCX
// commodity futures (instruments/commodity-futures.parquet) for the commodity recorder. A live day
// whose table is missing or older than the day downloads the file again, at most every 10 minutes.

import type { ParquetStore } from "../../lib/db/parquet-store.ts";
import { downloadOptionScrips, INDEX_FUTURES_PARQUET } from "../../lib/dhan/option-scrips-store.ts";
import type { Logger } from "../telemetry/logger.ts";

const DOWNLOAD_RETRY_MS = 10 * 60_000;

export interface IndexFuture {
  securityId: string;
  feedKey: string;
  name: string;
  expiry: string;
  lotSize: number;
}

interface FutureRow {
  security_id: string;
  display_name: string;
  expiry: string;
  lot_size: number;
  trading_date: string;
}

export function createFuturesSource({
  store,
  log,
  now,
  download = downloadOptionScrips,
  table: file = INDEX_FUTURES_PARQUET,
  exchange = "NSE",
  segment = "NSE_FNO",
  what = "index futures",
}: {
  store: ParquetStore;
  log: Logger;
  now: () => number;
  download?: () => Promise<unknown>;
  /** The futures table to read. */
  table?: string;
  /** Rows of this exchange only ("NSE", or "MCX" for commodities). */
  exchange?: string;
  /** The feed segment of those futures, for their feed keys. */
  segment?: string;
  /** What the table holds, for logs and problems. */
  what?: string;
}) {
  let lastDownloadAt = 0;

  const read = (marketDate: string, underlying: string) =>
    store
      .query<FutureRow>(
        (table) => `SELECT security_id, display_name, expiry, lot_size, trading_date FROM ${table(file)}
                    WHERE exchange = $exchange AND underlying = $underlying AND expiry >= $marketDate ORDER BY expiry`,
        { marketDate, underlying, exchange },
      )
      .catch(() => [] as FutureRow[]);

  return async function loadFutures(marketDate: string, underlying = "NIFTY"): Promise<{ futures: IndexFuture[]; problem: string | null }> {
    let rows = await read(marketDate, underlying);
    const stale = rows.length === 0 || rows[0].trading_date < marketDate;
    if (stale && now() - lastDownloadAt > DOWNLOAD_RETRY_MS) {
      lastDownloadAt = now();
      try {
        await download();
        log.info(`downloaded Dhan's instrument file for today's ${what}`);
        rows = await read(marketDate, underlying);
      } catch (error) {
        log.warn(`Couldn't download Dhan's instrument file: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const futures = rows.map((row) => ({
      securityId: String(row.security_id),
      feedKey: `${segment}:${row.security_id}`,
      name: row.display_name,
      expiry: row.expiry,
      lotSize: Number(row.lot_size),
    }));
    return {
      futures,
      problem: futures.length === 0 ? `No ${underlying} futures in the ${what} table; it is written by each download of Dhan's instrument file` : null,
    };
  };
}
