// Public paper desk contract. There is deliberately no live mode or broker command.
export const rules = {
  version: 2, lossLimit: 3000, debitLimit: 2250, stop: 400, target: 600,
  trades: 6, losingStreak: 3, holdMinutes: 10, cooldownMinutes: 2,
  maxAge: 2000, maxSkew: 750, spread: 0.03, slippage: 0.05,
} as const;

export const strategies = {
  pressure: {
    name: "Queue pressure",
    researchUrl: "https://arxiv.org/abs/1512.03492",
    detail: "Follow a sustained bid or ask imbalance when the NIFTY future moves with it.",
  },
  recovery: {
    name: "Price recovery",
    researchUrl: "https://arxiv.org/abs/1602.00731",
    detail: "Trade a partial rebound after a sudden move as liquidity returns.",
  },
  continuation: {
    name: "Option momentum",
    researchUrl: "https://pure.au.dk/ws/portalfiles/portal/477898225/PhD_dissertation_SebastianEgebjerg.pdf#page=111",
    detail: "Follow a rising at-the-money premium when buyers dominate the last 30 seconds.",
  },
  flow: {
    name: "Call and put flow",
    researchUrl: "https://shidongshao.github.io/assets/files/Lin_Luo_Shao_OOI.pdf",
    detail: "Follow 30 minutes of estimated call buying and put selling, or the reverse.",
  },
  elm: {
    name: "Five-minute neural forecast",
    researchUrl: "https://arxiv.org/abs/2505.09551",
    detail: "Learn NIFTY direction from live spot moves and the futures order book.",
  },
} as const;
export type Strategy = keyof typeof strategies;
export type Command = "start" | "pause" | "flatten";
export function isCommand(value: unknown): value is Command {
  return value === "start" || value === "pause" || value === "flatten";
}

export interface Contract {
  key: string;
  strike: number;
  type: "CE" | "PE";
  lotSize: number;
  expiry: string;
}

export interface Setup {
  version?: number;
  evidence?: string;
  strategy: Strategy;
  long: Contract;
  short: Contract;
  signalAt: number;
  spot: number;
}

export interface Position extends Setup {
  opened: number;
  buy: number;
  sell: number;
  debit: number;
  exit: { reason: string; at: number } | null;
}

export interface Mark {
  sellLong: number;
  buyShort: number;
  fees: number;
  net: number;
}

export interface Trade extends Position, Mark {
  closed: number;
  exit: { reason: string; at: number };
}

export interface Day {
  date: string;
  position: Position | null;
  trades: Trade[];
}

export interface Ledger {
  armed: boolean;
  days: Day[];
}

export interface DeskStatus extends Ledger {
  version: number;
  at: number;
  date: string;
  lastTick: number | null;
  spot: number | null;
  pressure: number | null;
  research: Partial<Record<Strategy, string>>;
  mark: Mark | null;
  message: string;
  issue: string | null;
  pending: Setup | null;
  closed: boolean;
}

export function realized(trades: readonly Trade[]) {
  return Math.round(trades.reduce((sum, trade) => sum + trade.net, 0) * 100) / 100;
}

export function results(data: DeskStatus, strategy: Strategy) {
  let sessions = 0;
  let count = 0;
  let wins = 0;
  let net = 0;
  let peak = 0;
  let drawdown = 0;
  for (const day of data.days) {
    const fills = day.trades.filter(t => t.strategy === strategy && (t.version ?? rules.version) === rules.version);
    if (fills.length && !day.position && (day.date < data.date || data.closed)) sessions++;
    for (const trade of fills) {
      count++;
      if (trade.net > 0) wins++;
      net += Math.round(trade.net * 100);
      peak = Math.max(peak, net);
      drawdown = Math.max(drawdown, peak - net);
    }
  }
  return { sessions, count, wins, net: net / 100, drawdown: drawdown / 100 };
}
