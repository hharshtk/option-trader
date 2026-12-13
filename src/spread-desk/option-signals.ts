import { rules, type Contract } from "../lib/spread-desk.ts";
import type { Quote, Signal } from "./market.ts";

interface Print {
  at: number;
  size: number;
  signed: number;
}

interface History {
  volume: number;
  quote: Quote;
  prices: { at: number; mid: number }[];
  prints: Print[];
}

interface Bucket {
  at: number;
  calls: number;
  puts: number;
  size: number;
  callCount: number;
  putCount: number;
}

const short = 30_000;
const long = 30 * 60_000;
const mid = (q: Quote) => (q.bid + q.ask) / 2;
const liquid = (q: Quote) => q.bid >= 5 && q.ask - q.bid <= q.bid * rules.spread;

export class OptionSignals {
  private contracts = new Map<string, History>();
  private flow: Bucket[] = [];
  private first: number | null = null;

  invalidate(key: string) {
    this.contracts.delete(key);
  }

  // A Full packet is a snapshot. Attribute at most the last fill, even if
  // cumulative volume jumped by many lots between two packets.
  observe(c: Contract, q: Quote, volume: number, ltp: number, ltq: number) {
    const prev = this.contracts.get(c.key);
    if (prev && prev.quote.at > q.at) return;
    if (!liquid(q) || volume < 0) return this.invalidate(c.key);
    const continuous = prev && q.at - prev.quote.at <= rules.maxAge && volume >= prev.volume;
    const prices = continuous ? prev.prices : [];
    const prints = continuous ? prev.prints : [];
    while (prices.length && prices[0].at < q.at - short - rules.maxAge) prices.shift();
    while (prints.length && prints[0].at < q.at - short) prints.shift();
    if (!prices.length || q.at - prices.at(-1)!.at >= 500) prices.push({ at: q.at, mid: mid(q) });
    this.contracts.set(c.key, { volume, quote: q, prices, prints });
    if (!continuous || volume === prev.volume || ltq <= 0 || !Number.isFinite(ltp) || ltp <= 0) return;
    const side = ltp >= prev.quote.ask ? 1 : ltp <= prev.quote.bid ? -1 : 0;
    if (!side) return;

    const size = Math.min(ltq, volume - prev.volume);
    const signed = side * size;
    prints.push({ at: q.at, size, signed });
    this.first ??= q.at;
    // One bucket per second across the nearest expiry's near-money strikes.
    const at = Math.floor(q.at / 1000) * 1000;
    let bucket = this.flow.at(-1);
    if (!bucket || bucket.at !== at) {
      bucket = { at, calls: 0, puts: 0, size: 0, callCount: 0, putCount: 0 };
      this.flow.push(bucket);
      while (this.flow[0].at < at - long) this.flow.shift();
    }
    if (c.type === "CE") {
      bucket.calls += signed;
      bucket.callCount++;
    } else {
      bucket.puts += signed;
      bucket.putCount++;
    }
    bucket.size += size;
  }

  elapsed(now: number) {
    return this.first === null ? 0 : Math.min(long, now - this.first);
  }

  imbalance(now: number): Signal | null {
    if (this.elapsed(now) < long) return null;
    let calls = 0, puts = 0, size = 0, callCount = 0, putCount = 0, active = 0;
    let lastCall = -Infinity, lastPut = -Infinity;
    let previous = now - long;
    for (const b of this.flow) {
      if (b.at < now - long || b.at > now) continue;
      if (b.at - previous > 60_000) return null;
      previous = b.at;
      if (b.callCount) lastCall = b.at;
      if (b.putCount) lastPut = b.at;
      calls += b.calls;
      puts += b.puts;
      size += b.size;
      callCount += b.callCount;
      putCount += b.putCount;
      active++;
    }
    // Require both option types to agree and some recent classified flow.
    if (active < 300 || Math.min(callCount, putCount) < 100 || calls * puts >= 0 ||
        now - Math.min(lastCall, lastPut) > rules.maxAge) return null;
    const score = (calls - puts) / size;
    return Math.abs(score) >= 0.1
      ? { strategy: "flow", up: score > 0, evidence: `30 min signed volume imbalance ${(score * 100).toFixed(1)}%` }
      : null;
  }

  continuation(c: Contract, now: number): Signal | null {
    const h = this.contracts.get(c.key);
    if (!h || now < h.quote.at || now - h.quote.at > rules.maxAge) return null;
    const base = h.prices.findLast(p => p.at <= now - short);
    if (!base || now - short - base.at > rules.maxAge) return null;
    const move = mid(h.quote) - base.mid;
    if (move < Math.max(0.02 * base.mid, 3 * (h.quote.ask - h.quote.bid))) return null;
    const recent = h.prints.filter(p => p.at > now - short);
    if (recent.length < 8 || now - recent.at(-1)!.at > rules.maxAge) return null;
    const balance = recent.reduce((sum, p) => sum + p.signed, 0) / recent.reduce((sum, p) => sum + p.size, 0);
    return balance >= 0.3 ? {
      strategy: "continuation", up: c.type === "CE",
      evidence: `30 s premium +${(100 * move / base.mid).toFixed(1)}% · buy imbalance ${(100 * balance).toFixed(1)}%`,
    } : null;
  }
}
