import { LiveModel } from "./live-model.ts";
import { OptionSignals } from "./option-signals.ts";
import { parseFrame } from "../lib/live/feed/packets.ts";
import { rules, type Contract, type Strategy } from "../lib/spread-desk.ts";
import type { JournalRecord } from "../engine/journal/format.ts";

export interface Quote {
  at: number;
  bid: number;
  ask: number;
  bidQty: number;
  askQty: number;
}

export function fresh(at: number, now: number) {
  return now >= at && now - at <= rules.maxAge;
}

export function imbalance(q: Quote) {
  return (q.bidQty - q.askQty) / (q.bidQty + q.askQty);
}

const mid = (q: Quote) => (q.ask + q.bid) / 2;
const width = (q: Quote) => q.ask - q.bid;

export interface Signal {
  strategy: Strategy;
  up: boolean;
  evidence?: string;
}

// Use distinct observations. A single standing order must not vote repeatedly on a timer.
export function signal(samples: readonly Quote[]): Signal | null {
  if (samples.length < 4) return null;
  const last = samples.at(-1)!;
  const recent = samples.slice(-4);
  const move = mid(last) - mid(recent[0]);
  const side = Math.sign(move);
  if (Math.abs(move) >= 0.5 && last.at - recent[0].at >= 600 &&
      recent.every(q => side * imbalance(q) >= 0.4)) {
    return { strategy: "pressure", up: side > 0 };
  }

  // Look for a jump, lost depth at the touch and a partial retracement with replenishment.
  const start = samples[0];
  if (last.at - start.at < 3000) return null;
  const extreme = samples.slice(1, -1).reduce((a, b) =>
    Math.abs(mid(a) - mid(start)) > Math.abs(mid(b) - mid(start)) ? a : b);
  const jump = mid(extreme) - mid(start);
  const retraced = (mid(extreme) - mid(last)) / jump;
  const depth = (q: Quote) => jump > 0 ? q.askQty : q.bidQty;
  if (Math.abs(jump) >= Math.max(3, 4 * width(start)) && retraced >= 0.25 && retraced <= 0.75 &&
      depth(extreme) <= depth(start) / 2 && depth(last) >= depth(start) && width(last) <= width(start) + 0.05) {
    return { strategy: "recovery", up: jump < 0 };
  }
  return null;
}

export class Market {
  private expiry: string | null = null;
  private options = new OptionSignals();
  private model = new LiveModel();
  private lastResearch = -Infinity;
  contracts = new Map<string, Contract>();
  books = new Map<string, Quote>();
  future: { key: string; expiry: string } | null = null;
  samples: Quote[] = [];
  spot: { at: number; value: number } | null = null;

  reset() {
    this.options = new OptionSignals();
    this.model = new LiveModel();
    this.lastResearch = -Infinity;
    this.books.clear();
    this.samples = [];
    this.spot = null;
  }

  // Metadata may precede a worker restart. Only consume prices received since startup.
  read(record: JournalRecord, date: string, since: number) {
    const { control, frame, recvTs: at } = record;
    if (control?.kind === "instruments" && control.source === "recorder" && control.date === date && Array.isArray(control.items)) {
      for (const item of control.items) {
        if (item?.underlying !== "NIFTY" || !/^NSE_FNO:\d+$/.test(item.key) ||
            !/^\d{4}-\d{2}-\d{2}$/.test(item.expiry) || item.expiry < date) continue;
        const { key, expiry, type, strike, lotSize } = item;
        if (item.kind === "future" && (!this.future || expiry < this.future.expiry)) {
          this.future = { key, expiry };
          this.model = new LiveModel();
          this.samples = [];
        }
        if (item.kind === "option" && (type === "CE" || type === "PE") &&
            Number.isFinite(strike) && strike > 0 && Number.isInteger(lotSize) && lotSize > 0) {
          if (!this.expiry || expiry < this.expiry) {
            this.expiry = expiry;
            this.options = new OptionSignals();
          }
          this.contracts.set(key, { key, expiry, type, strike, lotSize });
        }
      }
    }
    if (at < since) return;
    if (!frame) return;
    for (const packet of parseFrame(frame)) {
      if (packet.kind !== "quote" && packet.kind !== "ticker") continue;
      if (packet.key === "IDX_I:13") {
        this.spot = Number.isFinite(packet.ltp) && packet.ltp > 0 ? { at, value: packet.ltp } : null;
        continue;
      }
      if (packet.kind !== "quote" || (!this.contracts.has(packet.key) && packet.key !== this.future?.key)) continue;
      const level = packet.depth?.[0];
      if (!level || !(level.bid > 0 && level.ask > level.bid && Number.isFinite(level.ask) && level.bidQty > 0 && level.askQty > 0)) {
        this.books.delete(packet.key);
        this.options.invalidate(packet.key);
        if (packet.key === this.future?.key) this.samples = [];
        continue;
      }
      const quote = { ...level, at };
      if ((this.books.get(packet.key)?.at ?? 0) > at) continue;
      this.books.set(packet.key, quote);
      const option = this.contracts.get(packet.key);
      if (option && option.expiry === this.expiry && this.spot && fresh(this.spot.at, at) &&
          Math.abs(option.strike - this.spot.value) <= 75) {
        this.options.observe(option, quote, packet.volume, packet.ltp, packet.ltq);
      }
    }
  }

  sample(now: number) {
    const q = this.future && this.books.get(this.future.key);
    if (!q || !fresh(q.at, now) || width(q) > 2 || !this.spot || !fresh(this.spot.at, now)) {
      this.samples = [];
      return null;
    }
    const previous = this.samples.at(-1);
    if (previous && q.at - previous.at > rules.maxAge) this.samples = [];
    if (!previous || q.at > previous.at) {
      this.samples = this.samples.filter(s => q.at - s.at <= 5000);
      this.samples.push(q);
    }
    return q;
  }

  researchStatus(now: number) {
    const seconds = this.options.elapsed(now) / 1000;
    return {
      flow: seconds < 1800 ? `${Math.floor(seconds / 60)} / 30 minutes of options data` : "30-minute window complete",
      elm: this.model.status,
    };
  }

  // Warm up while paused or in a position. Ideas only exist on this tick.
  research(now: number, q: Quote): Signal[] {
    if (!this.spot || Math.abs(q.at - this.spot.at) > rules.maxSkew || now - this.lastResearch < 1000) return [];
    this.lastResearch = now;
    const ideas: Signal[] = [];
    const score = this.model.observe({
      at: Math.max(this.spot.at, q.at), spotAt: this.spot.at, spot: this.spot.value, mid: mid(q), spread: width(q), imbalance: imbalance(q),
    });
    if (score !== null) {
      ideas.push({ strategy: "elm", up: score > 0, evidence: `Model score ${score.toFixed(2)} · ${this.model.count} outcomes` });
    }
    const flow = this.options.imbalance(now);
    if (flow) ideas.push(flow);
    const call = this.pair(true, this.spot.value);
    const put = this.pair(false, this.spot.value);
    const risingCall = call && this.options.continuation(call.long, now);
    const risingPut = put && this.options.continuation(put.long, now);
    if (risingCall && !risingPut) ideas.push(risingCall);
    if (risingPut && !risingCall) ideas.push(risingPut);
    return ideas;
  }

  pair(up: boolean, spot: number) {
    const type = up ? "CE" : "PE";
    const chain = [...this.contracts.values()].filter(c => c.type === type).sort((a, b) =>
      a.expiry.localeCompare(b.expiry) || Math.abs(a.strike - spot) - Math.abs(b.strike - spot));
    const long = chain[0];
    if (!long || Math.abs(long.strike - spot) > 25) return null;
    const short = chain.find(c => c.expiry === long.expiry && c.lotSize === long.lotSize &&
      c.strike === long.strike + (up ? 50 : -50));
    return short ? { long, short } : null;
  }
}
