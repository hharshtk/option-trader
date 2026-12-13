// Incremental extreme learning machine. The random projection is fixed across
// restarts. Only the output layer learns, from completed live observations.
const nodes = 30;
const horizon = 300_000;
const interval = 5000;
const minimum = 60;

function projection() {
  let seed = 250509551;
  const weight = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 31 - 1;
  };
  return Array.from({ length: nodes }, () => Array.from({ length: 7 }, weight));
}

const hidden = projection();
const dot = (a: number[], b: number[]) => a.reduce((total, x, i) => total + x * b[i], 0);

interface Observation {
  at: number;
  spot: number;
  spotAt?: number;
  mid: number;
  spread: number;
  imbalance: number;
}

export class LiveModel {
  private previous?: Observation;
  private pending: { due: number; spot: number; features: number[] }[] = [];
  private output = Array<number>(nodes).fill(0);
  // Inverse of H' H + 4I. Sherman-Morrison adds one row without a batch refit.
  private inverse = Array.from({ length: nodes }, (_, i) =>
    Array.from({ length: nodes }, (_, j): number => i === j ? 0.25 : 0));
  private up = 0;
  private down = 0;

  get count() {
    return this.up + this.down;
  }

  get status() {
    if (this.count < minimum) return `${this.count} / ${minimum} five-minute outcomes`;
    if (Math.min(this.up, this.down) < 10) return "Waiting for both directions";
    return `Learning from ${this.count} live outcomes`;
  }

  private learn(x: number[], target: number) {
    const v = this.inverse.map(row => dot(row, x));
    const denominator = 1 + dot(x, v);
    const residual = target - dot(this.output, x);
    for (let i = 0; i < nodes; i++) {
      const gain = v[i] / denominator;
      this.output[i] += gain * residual;
      for (let j = 0; j < nodes; j++) this.inverse[i][j] -= gain * v[j];
    }
    if (target > 0) this.up++;
    else this.down++;
  }

  observe(q: Observation): number | null {
    const prev = this.previous;
    if (prev && q.at <= prev.at) return null;
    // Match each training label to the first fresh observation at or just after
    // its due time, independently of the cadence for generating new examples.
    const spotAt = q.spotAt ?? q.at;
    while (this.pending.length && this.pending[0].due <= spotAt) {
      const row = this.pending.shift()!;
      if (spotAt - row.due > 2000 || q.spot === row.spot) continue;
      this.learn(row.features, q.spot > row.spot ? 1 : -1);
    }
    if (prev && q.at - prev.at < interval) return null;
    this.previous = q;
    if (!prev || q.at - prev.at > interval + 2000) return null;

    const inputs = [
      1, Math.tanh((q.spot - prev.spot) / 5), Math.tanh((q.mid - prev.mid) / 5),
      q.imbalance, prev.imbalance, q.spread / 2, (q.spread - prev.spread) / 2,
    ];
    const features = hidden.map(row => Math.sin(dot(row, inputs)));
    this.pending.push({ due: q.at + horizon, spot: q.spot, features });
    if (this.count < minimum || Math.min(this.up, this.down) < 10) return null;
    const score = dot(this.output, features);
    return Number.isFinite(score) && Math.abs(score) >= 0.5 ? score : null;
  }
}
