import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { MarketDepthScene, type MarketDepthSceneOptions } from '../core/MarketDepthScene';
import { MockOrderBookFeed } from '../feed/MockOrderBookFeed';
import type { OrderBookFeed, OrderBookSnapshot } from '../types/orderbook';
import './MarketDepthView.css';

export interface MarketDepthViewProps {
  /** External data source. When omitted a mock feed is created automatically. */
  feed?: OrderBookFeed;
  /** Scene configuration. Applied once when the view mounts. */
  options?: MarketDepthSceneOptions;
  /** Show the floating price / volume HUD. Defaults to `true`. */
  showStats?: boolean;
  className?: string;
  style?: CSSProperties;
}

interface BookStats {
  bestBid: number;
  bestAsk: number;
  mid: number;
  spread: number;
  bidVolume: number;
  askVolume: number;
  imbalance: number;
}

function computeStats(snapshot: OrderBookSnapshot | null): BookStats | null {
  if (!snapshot || snapshot.bids.length === 0 || snapshot.asks.length === 0) return null;
  const bestBid = snapshot.bids[0].price;
  const bestAsk = snapshot.asks[0].price;
  let bidVolume = 0;
  let askVolume = 0;
  for (const level of snapshot.bids) bidVolume += level.size;
  for (const level of snapshot.asks) askVolume += level.size;
  const total = bidVolume + askVolume;
  return {
    bestBid,
    bestAsk,
    mid: (bestBid + bestAsk) / 2,
    spread: bestAsk - bestBid,
    bidVolume,
    askVolume,
    imbalance: total > 0 ? bidVolume / total : 0.5,
  };
}

const priceFormat = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const qtyFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export function MarketDepthView({
  feed,
  options,
  showStats = true,
  className,
  style,
}: MarketDepthViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [snapshot, setSnapshot] = useState<OrderBookSnapshot | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const scene = new MarketDepthScene(container, options);
    const ownsFeed = feed === undefined;
    const activeFeed = feed ?? new MockOrderBookFeed({ levels: 48 });
    const unsubscribe = activeFeed.subscribe((next) => {
      scene.setData(next);
      setSnapshot(next);
    });
    activeFeed.start();

    return () => {
      unsubscribe();
      if (ownsFeed) activeFeed.stop();
      scene.dispose();
    };
    // Scene options are applied on mount; only a feed swap rebuilds the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feed]);

  const stats = useMemo(() => computeStats(snapshot), [snapshot]);

  return (
    <div className={['mdv', className].filter(Boolean).join(' ')} style={style}>
      <div ref={containerRef} className="mdv__canvas" />

      {showStats && stats && (
        <div className="mdv__hud">
          <div className="mdv__hud-head">
            <span className="mdv__mid">{priceFormat.format(stats.mid)}</span>
            <span className="mdv__spread">
              spread {stats.spread.toFixed(2)}
            </span>
          </div>

          <div className="mdv__rows">
            <div className="mdv__row mdv__row--ask">
              <span className="mdv__label">Ask</span>
              <span className="mdv__price">{priceFormat.format(stats.bestAsk)}</span>
              <span className="mdv__qty">{qtyFormat.format(stats.askVolume)}</span>
            </div>
            <div className="mdv__row mdv__row--bid">
              <span className="mdv__label">Bid</span>
              <span className="mdv__price">{priceFormat.format(stats.bestBid)}</span>
              <span className="mdv__qty">{qtyFormat.format(stats.bidVolume)}</span>
            </div>
          </div>

          <div className="mdv__imbalance" aria-hidden="true">
            <div className="mdv__imbalance-bid" style={{ width: `${stats.imbalance * 100}%` }} />
            <div className="mdv__imbalance-ask" style={{ width: `${(1 - stats.imbalance) * 100}%` }} />
          </div>
          <div className="mdv__imbalance-label">
            {(stats.imbalance * 100).toFixed(0)}% bid / {(100 - stats.imbalance * 100).toFixed(0)}% ask
          </div>
        </div>
      )}

      <div className="mdv__legend">
        <span className="mdv__legend-gradient" aria-hidden="true" />
        <span className="mdv__legend-caption">low → high volume</span>
        <span className="mdv__legend-hint">drag to orbit · scroll to zoom</span>
      </div>
    </div>
  );
}
