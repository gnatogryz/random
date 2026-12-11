import type { OrderBookFeed, OrderBookSnapshot, PriceLevel } from '../types/orderbook';

export interface MockOrderBookFeedOptions {
  /** Interval between snapshots in milliseconds. */
  tickMs?: number;
  /** Number of price levels generated per side. */
  levels?: number;
  /** Starting mid price. */
  mid?: number;
  /** Price increment between levels. */
  tickSize?: number;
}

/**
 * A dependency-free, self-contained simulated L2 feed. It performs a random
 * walk on the mid price and lets resting size drift on each level, emitting a
 * fresh snapshot on every tick so the 3D view is alive out of the box.
 */
export class MockOrderBookFeed implements OrderBookFeed {
  private readonly listeners = new Set<(snapshot: OrderBookSnapshot) => void>();
  private readonly levels: number;
  private readonly tickSize: number;
  private readonly tickMs: number;

  private mid: number;
  private drift = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  private readonly bidSizes: number[];
  private readonly askSizes: number[];
  private readonly bidBase: number[];
  private readonly askBase: number[];

  constructor(options: MockOrderBookFeedOptions = {}) {
    this.levels = options.levels ?? 40;
    this.tickSize = options.tickSize ?? 0.5;
    this.tickMs = options.tickMs ?? 250;
    this.mid = options.mid ?? 1000;

    this.bidBase = Array.from({ length: this.levels }, () => this.randomSize());
    this.askBase = Array.from({ length: this.levels }, () => this.randomSize());
    this.bidSizes = this.bidBase.map((size) => size * (0.7 + Math.random() * 0.6));
    this.askSizes = this.askBase.map((size) => size * (0.7 + Math.random() * 0.6));
  }

  subscribe(listener: (snapshot: OrderBookSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.timer !== null) return;
    this.emit();
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    // Momentum-flavoured random walk keeps the book drifting naturally.
    this.drift = this.drift * 0.92 + (Math.random() - 0.5) * 0.12;
    const move = (Math.random() - 0.5 + this.drift) * this.tickSize;
    this.mid = Math.max(this.tickSize * 10, this.mid + move);

    for (let i = 0; i < this.levels; i += 1) {
      this.bidSizes[i] = this.nextSize(this.bidSizes[i], this.bidBase[i]);
      this.askSizes[i] = this.nextSize(this.askSizes[i], this.askBase[i]);
    }

    this.emit();
  }

  private emit(): void {
    const snapshot = this.buildSnapshot(Date.now());
    this.listeners.forEach((listener) => listener(snapshot));
  }

  private buildSnapshot(timestamp: number): OrderBookSnapshot {
    const bids: PriceLevel[] = [];
    const asks: PriceLevel[] = [];

    for (let i = 0; i < this.levels; i += 1) {
      const distance = (i + 1) * this.tickSize;
      bids.push({
        price: this.roundPrice(this.mid - distance),
        size: this.bidSizes[i],
      });
      asks.push({
        price: this.roundPrice(this.mid + distance),
        size: this.askSizes[i],
      });
    }

    return { bids, asks, timestamp };
  }

  private nextSize(previous: number, baseline: number): number {
    // Mean-reverting random walk keeps sizes anchored around a baseline.
    const reverted = previous + (baseline - previous) * 0.06 + (Math.random() - 0.5) * previous * 0.25;
    // Occasionally grow a liquidity wall, then let it mean-revert again.
    const wall = Math.random() < 0.012 ? baseline * 3 : 1;
    return Math.min(baseline * 4.5, Math.max(0.5, reverted * wall));
  }

  private randomSize(): number {
    return 2 + Math.random() * 24;
  }

  private roundPrice(price: number): number {
    return Math.round(price / this.tickSize) * this.tickSize;
  }
}
