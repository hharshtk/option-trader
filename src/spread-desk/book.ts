import { createSessionCalendar } from "../engine/market/session-calendar.ts";
import { orderCharges, paise } from "../lib/trading/charges.ts";
import {
  realized, rules, type Command, type Day, type DeskStatus, type Ledger, type Mark,
  type Position, type Setup,
} from "../lib/spread-desk.ts";
import { fresh, imbalance, Market, signal } from "./market.ts";

export const calendar = createSessionCalendar();
const minute = 60_000;

// No last-price fallback. Cross the book and allow one extra tick on each fill.
function executable(market: Market, setup: Setup, now: number, after: number) {
  const a = market.books.get(setup.long.key);
  const b = market.books.get(setup.short.key);
  if (!a || !b || !fresh(a.at, now) || !fresh(b.at, now) || Math.abs(a.at - b.at) > rules.maxSkew ||
      Math.min(a.at, b.at) <= after) return null;
  return { a, b };
}

export function liquidation(market: Market, p: Position, now: number): Mark | null {
  const pair = executable(market, p, now, p.exit?.at ?? 0);
  const qty = p.long.lotSize;
  if (!pair || pair.a.bidQty < qty || pair.b.askQty < qty) return null;
  const sellLong = paise(Math.max(0, pair.a.bid - rules.slippage));
  const buyShort = paise(pair.b.ask + rules.slippage);
  const fees = orderCharges("BUY", p.buy * qty).total + orderCharges("SELL", p.sell * qty).total
    + orderCharges("SELL", sellLong * qty).total + orderCharges("BUY", buyShort * qty).total;
  return { sellLong, buyShort, fees: paise(fees), net: paise((sellLong - buyShort) * qty - p.debit - fees) };
}

function entry(market: Market, setup: Setup, now: number, pnl: number): Position | string {
  const pair = executable(market, setup, now, setup.signalAt);
  if (!pair) return "Waiting for both legs to update";
  const { a, b } = pair;
  const qty = setup.long.lotSize;
  if ([a, b].some(q => Math.min(q.askQty, q.bidQty) < qty || q.bid < 5 || q.ask - q.bid > rules.spread * q.bid)) {
    return "Skipped a thin or wide option book";
  }
  const buy = paise(a.ask + rules.slippage);
  const sell = paise(b.bid - rules.slippage);
  const debit = paise((buy - sell) * qty);
  const width = Math.abs(setup.long.strike - setup.short.strike) * qty;
  if (buy * qty > 25000 || debit <= 0 || debit > rules.debitLimit || debit >= width) return "Spread debit outside limits";
  const position = { ...setup, opened: now, buy, sell, debit, exit: null };
  const mark = liquidation(market, position, now);
  if (!mark || mark.net <= -rules.stop / 2 || width - debit - mark.fees < rules.target) {
    return "Too little room after costs";
  }
  if (debit + mark.fees > rules.lossLimit + Math.min(pnl, 0)) return "Debit and fees exceed remaining loss budget";
  return position;
}

function blocked(day: Day, now: number, pnl: number) {
  if (pnl <= -rules.lossLimit || day.trades.some(t => t.exit.reason === "Daily loss limit")) return "Daily loss limit reached";
  if (day.trades.length >= rules.trades) return "Daily trade limit reached";
  const last = day.trades.slice(-rules.losingStreak);
  if (last.length === rules.losingStreak && last.every(t => t.net < 0)) return "Stopped after three consecutive losses";
  if (last.length && now - last.at(-1)!.closed < rules.cooldownMinutes * minute) return "Cooling down after a trade";
  return null;
}

export class PaperBook {
  ledger: Ledger;
  market = new Market();
  pending: Setup | null = null;
  mark: Mark | null = null;
  message = "Waiting for the market";
  closed = true;
  date = "";
  private lastMarkAt = 0;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  command(action: Command, now: number) {
    this.ledger.armed = action === "start";
    this.pending = null;
    this.market.samples = [];
    const position = this.ledger.days.at(-1)?.position;
    if (action === "flatten" && position && !position.exit) {
      position.exit = { reason: "Manual close", at: now };
      this.mark = null;
    }
  }

  roll(now: number) {
    const date = calendar.istDate(now);
    if (date === this.date) return;
    const last = this.ledger.days.at(-1);
    if (last && last.date > date) throw new Error("Saved date is ahead of the system clock");
    this.date = date;
    this.market = new Market();
    this.mark = this.pending = null;
    this.lastMarkAt = 0;
    if (last?.date !== date) {
      // A missing close is never priced from tomorrow's quotes or counted as a win.
      if (last?.position) this.ledger.armed = false;
      this.ledger.days.push({ date, trades: [], position: null });
    }
  }

  tick(now: number) {
    this.roll(now);
    this.message = this.evaluate(now);
    return this.message;
  }

  private evaluate(now: number) {
    const day = this.ledger.days.at(-1)!;
    const session = calendar.session("NSE_FNO", this.date);
    this.closed = !session || now < session.open || now >= session.close;
    if (!session || this.closed) {
      this.pending = this.mark = null;
      return day.position ? "Session ended without a fill. Results incomplete." : "Market closed";
    }
    const pnl = realized(day.trades);
    const quote = this.market.sample(now);
    const ideas = quote ? this.market.research(now, quote) : [];
    const p = day.position;
    if (p) {
      this.mark = liquidation(this.market, p, now);
      if (p.exit) {
        if (!this.mark) return p.exit.reason + " requested. Waiting for both legs.";
        day.trades.push({ ...p, ...this.mark, exit: p.exit, closed: now });
        day.position = this.mark = null;
        return "Closed both legs";
      }
      if (quote && this.mark) this.lastMarkAt = now;
      let reason = "";
      if (now >= session.close - 20 * minute) reason = "Square-off";
      else if (now - p.opened >= rules.holdMinutes * minute) reason = "Time limit";
      else if (this.mark && pnl + this.mark.net <= -rules.lossLimit) reason = "Daily loss limit";
      else if (this.mark && this.mark.net <= -rules.stop) reason = "Stop-loss";
      else if (this.mark && this.mark.net >= rules.target) reason = "Target";
      else if (now - Math.max(p.opened, this.lastMarkAt) > rules.maxAge) reason = "Feed or liquidity gap";
      if (reason) {
        p.exit = { reason, at: now };
        this.mark = null;
        return reason + " requested. Waiting for both legs.";
      }
      return "Watching the spread";
    }

    const gate = !this.ledger.armed ? "Paper entries paused"
      : !calendar.isCovered(this.date) ? "Trading calendar needs an update"
      : now < session.open + 10 * minute || now >= session.close - 45 * minute ? "Outside the entry window"
      : blocked(day, now, pnl) ?? (!quote ? "Waiting for fresh NIFTY spot and futures quotes" : null);
    if (gate) {
      this.pending = null;
      return gate;
    }

    if (this.pending) {
      const request = this.pending;
      if (!fresh(request.signalAt, now)) {
        this.pending = null;
        return "Signal expired without a fill";
      }
      const result = entry(this.market, request, now, pnl);
      if (typeof result === "string") return result;
      this.lastMarkAt = now;
      day.position = result;
      this.pending = null;
      this.mark = liquidation(this.market, result, now);
      return "Opened both legs";
    }

    const original = signal(this.market.samples);
    if (original) ideas.push(original);
    // Reserve early opportunities for distinct signals within the same risk budget.
    const count = (strategy: Setup["strategy"]) => day.trades.filter(t => t.strategy === strategy).length;
    ideas.sort((a, b) => count(a.strategy) - count(b.strategy));
    const idea = ideas.find(i => now >= session.open + 90 * minute || count(i.strategy) === 0);
    if (!idea) return "Watching for a signal";
    const spot = this.market.spot!.value;
    const pair = this.market.pair(idea.up, spot);
    if (!pair) return "Waiting for matching NIFTY contracts";
    this.pending = {
      ...pair, version: rules.version, strategy: idea.strategy, evidence: idea.evidence, spot, signalAt: now,
    };
    this.market.samples = [];
    return "Waiting for both legs to update";
  }

  status(now: number, issue: string | null): DeskStatus {
    const q = this.market.samples.at(-1);
    const spot = this.market.spot;
    return {
      ...this.ledger, version: rules.version, date: this.date, at: now, lastTick: spot?.at ?? null,
      spot: spot && fresh(spot.at, now) ? spot.value : null,
      research: this.market.researchStatus(now),
      pressure: q && fresh(q.at, now) ? imbalance(q) : null,
      pending: this.pending, message: this.message, closed: this.closed, mark: this.mark, issue,
    };
  }
}
