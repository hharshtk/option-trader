import path from "node:path";
import { createRecordCursor, fileSource, type ByteSource, type RecordCursor } from "../engine/journal/byte-source.ts";
import type { ParquetStore } from "../lib/db/parquet-store.ts";
import { rules, type Command, type Day, type Ledger } from "../lib/spread-desk.ts";
import { calendar, PaperBook } from "./book.ts";

export function ledgerStore(store: ParquetStore, namespace: string) {
  const key = `spreads/${namespace}/v${rules.version}.parquet`;
  return {
    async load(): Promise<Ledger> {
      const read = (file: string) => store.query<{ armed: boolean; payload: string }>(
        table => `SELECT armed, payload FROM ${table(file)} ORDER BY session_date`,
      );
      const current = await read(key);
      // Preserve open positions, daily limits and the operator's pause setting
      // on upgrade. Never modify the old file or credit v1 fills toward v2.
      const rows = current.length ? current : await read(`spreads/${namespace}/v1.parquet`);
      const days = rows.map(r => JSON.parse(r.payload) as Day);
      if (!current.length) {
        for (const day of days) {
          if (day.position) day.position.version = 1;
          for (const trade of day.trades) trade.version = 1;
        }
      }
      return { armed: rows.at(-1)?.armed ?? false, days };
    },
    async save(ledger: Ledger) {
      await store.write(key, { session_date: "VARCHAR", armed: "BOOLEAN", payload: "VARCHAR" },
        ledger.days.map(day => ({ session_date: day.date, armed: ledger.armed, payload: JSON.stringify(day) })));
    },
  };
}

// One writer. Commands and ticks cannot race each other or overtake a durable fill.
export async function createRunner(directory: string, store: ReturnType<typeof ledgerStore>, now = Date.now) {
  const book = new PaperBook(await store.load());
  let saved = JSON.stringify(book.ledger);
  let source: ByteSource | undefined;
  let cursor: RecordCursor | undefined;
  let since = now();
  let feedIssue: string | null = null;
  let storageIssue = false;
  let queue = Promise.resolve();

  function disconnect() {
    source?.close();
    source = cursor = undefined;
    book.market.reset();
    book.pending = null;
  }

  async function step(action?: Command) {
    const time = now();
    if (book.date !== calendar.istDate(time)) {
      disconnect();
      book.roll(time);
      since = time;
    }
    feedIssue = null;
    if (calendar.phaseAt("NSE_FNO", time) === "open") {
      try {
        if (!source || !cursor) {
          source = fileSource(path.join(directory, "journal", book.date + ".bin"));
          cursor = createRecordCursor(source);
        }
        if (source.size() < cursor.offset) throw new Error("Journal truncated");
        const cutoff = Math.max(since, time - rules.maxAge);
        await cursor.advance(time, record => {
          if (record.control && ["gap", "engine-stop", "engine-start"].includes(record.control.kind)) {
            book.pending = null;
            book.market.reset();
          }
          book.market.read(record, book.date, cutoff);
        });
      } catch (error) {
        disconnect();
        feedIssue = (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "Waiting for today’s market recording." : "Cannot read the market recording.";
      }
    } else if (source) disconnect();

    const at = now();
    const denied = storageIssue && action === "start";
    if (action && !denied) book.command(action, at);
    if (storageIssue) book.command("pause", at);
    book.tick(at);
    const snapshot = JSON.stringify(book.ledger);
    if (snapshot !== saved || storageIssue) {
      try {
        await store.save(book.ledger);
        saved = snapshot;
        storageIssue = false;
      } catch (error) {
        if (!storageIssue) console.error("Paper ledger write failed", error);
        storageIssue = true;
        book.command("pause", now());
      }
    }
    return !storageIssue && !denied;
  }

  return {
    step(action?: Command) {
      const result = queue.then(() => step(action));
      queue = result.then(() => {}, () => {});
      return result;
    },
    status() {
      return book.status(now(), storageIssue ? "Could not save the ledger. Entries paused. Retrying." : feedIssue);
    },
    async close() {
      await queue;
      disconnect();
    },
  };
}
