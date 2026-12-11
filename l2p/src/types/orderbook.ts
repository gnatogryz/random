export interface PriceLevel {
  /** Price of the level. */
  price: number;
  /** Resting size / quantity available at this price. */
  size: number;
}

/**
 * A level-2 order book snapshot.
 *
 * `bids` must be sorted from best (highest) price downward and `asks` from
 * best (lowest) price upward. The 3D view uses array order as price ranking.
 */
export interface OrderBookSnapshot {
  bids: PriceLevel[];
  asks: PriceLevel[];
  timestamp: number;
}

/**
 * Any object that can push order book snapshots to a subscriber. The React
 * view only depends on this interface, so real exchange websockets and the
 * bundled mock feed are interchangeable.
 */
export interface OrderBookFeed {
  subscribe(listener: (snapshot: OrderBookSnapshot) => void): () => void;
  start(): void;
  stop(): void;
}
