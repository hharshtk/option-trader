"use client";

import { useEffect, useRef, useState } from "react";
import { buttonClass, Field, PageHeader, Panel, StatRow } from "@/components/ui";
import { inr, istTime, price, signedInr } from "@/lib/format";
import {
  realized, results, rules, strategies, type Command, type DeskStatus, type Position,
  type Strategy, type Trade,
} from "@/lib/spread-desk";

const ids = Object.keys(strategies) as Strategy[];

function Net({ value }: { value: number | null }) {
  if (value === null) return <>—</>;
  return <span className={value > 0 ? "text-up" : value < 0 ? "text-down" : ""}>{signedInr.format(value)}</span>;
}

function Legs({ p }: { p: Position }) {
  return (
    <div className="space-y-1 tabular-nums">
      <p className="font-medium">{p.long.type === "CE" ? "Bull call" : "Bear put"} · {p.long.expiry} · {p.long.lotSize} units</p>
      {p.evidence && <p className="text-muted">{p.evidence}</p>}
      <p><span className="text-up">Buy</span> {p.long.strike} {p.long.type} at {inr.format(p.buy)}</p>
      <p><span className="text-down">Sell</span> {p.short.strike} {p.short.type} at {inr.format(p.sell)}</p>
    </div>
  );
}

function Fill({ trade }: { trade: Trade }) {
  return (
    <details className="border-t border-line px-3 py-2 first:border-0">
      <summary className="cursor-pointer">
        <span className="float-right font-medium tabular-nums"><Net value={trade.net} /></span>
        <span className="mr-3 tabular-nums">{istTime.format(trade.closed)}</span>
        {trade.version === 1 && "v1 · "}{strategies[trade.strategy].name} · {trade.long.strike}/{trade.short.strike} {trade.long.type}
        <span className="ml-3 text-muted">{trade.exit.reason}</span>
      </summary>
      <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Legs p={trade} />
        <div>
          <p>Entry {istTime.format(trade.opened)} · {inr.format(trade.debit)} debit</p>
          <p>Sold long at {inr.format(trade.sellLong)}</p>
          <p>Bought short back at {inr.format(trade.buyShort)}</p>
        </div>
        <div>
          <p>NIFTY at signal {price.format(trade.spot)}</p>
          <p>Estimated charges {inr.format(trade.fees)}</p>
          <p>Exit triggered at {istTime.format(trade.exit.at)}</p>
        </div>
      </div>
    </details>
  );
}

function Results({ data }: { data: DeskStatus | null }) {
  const days = data?.days.filter(day => day.trades.length || day.position) ?? [];
  const incomplete = days.some(day => day.position && (day.date !== data?.date || data.closed));
  return (
    <>
      {incomplete && <p role="alert" className="text-warn">A session ended with an unfilled exit. Totals include closed trades only and are incomplete.</p>}
      <Panel title="Strategy results" meta={`v${rules.version} · closed trades after costs`} flush>
        {ids.map(id => {
          const summary = data?.version === rules.version ? results(data, id) : null;
          return (
            <div key={id} className="grid items-center gap-3 border-t border-line p-3 first:border-0 sm:grid-cols-2">
              <div>
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <h3 className="font-medium">{strategies[id].name}</h3>
                  <a
                    href={strategies[id].researchUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-label text-accent underline underline-offset-2 hover:text-fg"
                  >
                    Read research<span className="sr-only"> for {strategies[id].name} (opens in a new tab)</span>
                    <span aria-hidden="true"> ↗</span>
                  </a>
                </div>
                <p className="text-muted">{strategies[id].detail}</p>
                {data?.research?.[id] && !data.closed && (
                  <p className="mt-1 text-label text-accent">{data.research[id]}</p>
                )}
              </div>
              <dl className="grid grid-cols-2 gap-2 sm:text-right xl:grid-cols-4">
                <Field label="Sessions" value={summary ? summary.sessions + " / 20" : "—"} />
                <Field label="Wins / trades" value={summary ? summary.wins + " / " + summary.count : "—"} />
                <Field label="Max drawdown" value={summary?.count ? inr.format(summary.drawdown) : "—"} />
                <Field label="Net" value={<Net value={summary?.count ? summary.net : null} />} />
              </dl>
            </div>
          );
        })}
        <details className="border-t border-line px-3 py-2 text-muted">
          <summary className="cursor-pointer text-fg">Why live testing is locked</summary>
          <p className="mt-2">Sessions count once the market closes with fills and no unresolved position. Drawdown measures the largest drop from a peak after closed trades.</p>
          <p className="mt-2">Only paper spreads are authorized. Each version needs at least 20 completed trading sessions with fills, positive net results, a drawdown review and baseline comparisons.</p>
          <p>Reconciliation, replay consistency, failure drills, broker safeguards, account checks and owner approval remain unverified. No result unlocks real orders automatically.</p>
        </details>
      </Panel>
      <Panel title="Trade history" meta="IST · expand a trade for leg prices" flush>
        {!data && <p className="p-4 text-muted">Connect the worker to see trade history.</p>}
        {data && days.length === 0 && <p className="p-4 text-muted">No trades yet. The first filled spread will appear here.</p>}
        {days.slice().reverse().map(day => (
          <div key={day.date}>
            <div className="flex justify-between bg-raised px-3 py-1.5 font-medium">
              <span>{day.date} · {day.trades.length} closed</span>
              <Net value={realized(day.trades)} />
            </div>
            {day.position && day.date !== data?.date && <div className="p-3"><p className="text-warn">No closing fill</p><Legs p={day.position} /></div>}
            {day.trades.slice().reverse().map(t => <Fill key={t.opened} trade={t} />)}
          </div>
        ))}
      </Panel>
    </>
  );
}

export function SpreadDesk() {
  const [data, setData] = useState<DeskStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);

  async function update(action?: Command) {
    if (!action && request.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (action) setBusy(true);
    try {
      const response = await fetch("/api/spreads", {
        method: action ? "POST" : "GET",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        headers: { "Content-Type": "application/json" },
        body: action ? JSON.stringify({ action }) : undefined,
      });
      if (!response.ok) throw new Error();
      const status: DeskStatus = await response.json();
      if (!controller.signal.aborted) {
        setData(status);
        setError("");
      }
    } catch {
      if (!controller.signal.aborted) setError(action ? "Command unconfirmed. Check the worker before retrying." : "Worker offline. Displayed values may be stale.");
    } finally {
      if (controller === request.current) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    const first = setTimeout(() => void update(), 0);
    const timer = setInterval(() => void update(), 2000);
    return () => {
      clearInterval(timer);
      clearTimeout(first);
      request.current?.abort();
      request.current = null;
    };
  }, []);

  const oldWorker = data !== null && data.version !== rules.version;
  const day = data?.days.at(-1);
  const p = day?.position;
  const net = day && data && (!p || data.mark) ? realized(day.trades) + (data.mark?.net ?? 0) : null;
  return (
    <>
      <PageHeader title="Paper spreads" meta={"NIFTY · v" + rules.version + " · No broker orders"}>
        <button className={buttonClass} disabled>Test live · Locked</button>
      </PageHeader>
      <div className="mx-auto max-w-6xl space-y-3 p-3 sm:p-5">
        {oldWorker && (
          <p role="alert" className="text-warn">
            The worker is running a different version. Restart <code>npm run spreads</code> to use all five signals.
          </p>
        )}
        {(error || data?.issue) && <p role="alert" className="rounded-sm border border-warn/40 bg-warn/5 p-3 text-warn">{error || data?.issue}</p>}
        <Panel>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="flex items-center gap-2 font-medium">
                <span className={"size-2 rounded-full " + (data?.armed && !error && !data.issue ? "bg-up" : "bg-muted")} />
                {error ? "Status unknown" : !data ? "Connecting…" : data.armed ? "Paper entries on" : "Paper entries off"}
                {data && <span className="font-normal text-muted">{data.date} · {istTime.format(data.at)} IST</span>}
              </p>
              <p className="mt-1 text-muted">{error ? "Run npm run spreads on the recording server and check the connection." : data?.message}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              {p && <button className={buttonClass + " text-down"} disabled={busy || !!p.exit || data?.closed} onClick={() => update("flatten")}>Close &amp; pause</button>}
              <button disabled={busy || !data || ((!!error || oldWorker) && !data.armed)} onClick={() => update(data?.armed ? "pause" : "start")}
                className={buttonClass + (data?.armed ? "" : " border-accent bg-accent text-white hover:bg-accent/85")}>
                {data?.armed ? "Pause entries" : "Start paper trading"}
              </button>
            </div>
          </div>
          <p className="mt-2 text-label text-muted">Runs across sessions until paused. Pausing keeps exits active. Each strategy can enter once in the first 90 minutes.</p>
          <dl className="mt-3 grid grid-cols-2 gap-3 border-t border-line pt-3 sm:grid-cols-4">
            <Field size="lg" label="Today after costs" value={<Net value={net} />} />
            <Field size="lg" label="Closed today" value={<Net value={day ? realized(day.trades) : null} />} />
            <Field size="lg" label="Trades today" value={day ? day.trades.length + Number(!!p) + " / " + rules.trades : "—"} />
            <Field size="lg" label="NIFTY spot" value={data?.spot ? price.format(data.spot) : "—"} />
          </dl>
        </Panel>
        <div className="grid gap-3 lg:grid-cols-[1.4fr_1fr]">
          <Panel title="Open spread" meta="One lot at a time">
            {p ? (
              <>
                <p className="mb-2 text-muted">{strategies[p.strategy].name} · Opened {istTime.format(p.opened)}</p>
                <Legs p={p} />
                <dl className="mt-3 grid grid-cols-2">
                  <Field label="Debit paid" value={inr.format(p.debit)} />
                  <Field label="Net if closed" value={<Net value={data?.mark?.net ?? null} />} />
                </dl>
              </>
            ) : (
              <div className="space-y-2">
                <p>{data?.pending ? strategies[data.pending.strategy].name + " · Awaiting fills" : data ? "No open position" : "Waiting for worker"}</p>
                <p className="text-muted">A bullish signal buys a call and sells the next higher call. A bearish signal buys a put and sells the next lower put.</p>
                <p className="text-muted">Both legs need fresh quotes and enough size. Fills include an extra ₹0.05 per unit and estimated Dhan charges.</p>
              </div>
            )}
            <div className="mt-3 border-t border-line pt-3">
              <div className="flex justify-between text-label text-muted">
                <span>Futures bid vs ask size</span>
                <span>{data?.pressure == null ? "No fresh book" : Math.round((1 + data.pressure) * 50) + "% bid"}</span>
              </div>
              <div className={"mt-1 h-1 rounded-full " + (data?.pressure == null ? "bg-line" : "bg-down")}>
                {data?.pressure != null && <div className="h-full rounded-full bg-up" style={{ width: (1 + data.pressure) * 50 + "%" }} />}
              </div>
            </div>
          </Panel>
          <Panel title="Risk limits">
            <dl>
              <StatRow label="Stop / target after costs" value={"−₹" + rules.stop + " / +₹" + rules.target} />
              <StatRow label="Maximum debit" value={inr.format(rules.debitLimit)} />
              <StatRow label="Daily loss trigger" value={inr.format(rules.lossLimit)} />
              <StatRow label="Stop after" value={rules.losingStreak + " losses in a row"} />
              <StatRow label="Hold / cooldown" value={rules.holdMinutes + " min / " + rules.cooldownMinutes + " min"} />
            </dl>
            <p className="mt-2 text-label text-muted">Normal hours 09:25–14:45 IST. Square-off at 15:10. Delayed fills can exceed stop levels.</p>
          </Panel>
        </div>
        <Results data={data} />
      </div>
    </>
  );
}
