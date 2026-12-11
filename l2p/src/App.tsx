import { MarketDepthView } from './components/MarketDepthView';

export default function App() {
  return (
    <div className="app">
      <header className="app__header">
        <div className="app__brand">
          <span className="app__logo" aria-hidden="true" />
          <div>
            <h1 className="app__title">L2 Market Depth</h1>
            <p className="app__subtitle">3D order book · price × cumulative size × time</p>
          </div>
        </div>
        <span className="app__live">
          <span className="app__live-dot" />
          LIVE
        </span>
      </header>

      <main className="app__stage">
        <MarketDepthView />
      </main>
    </div>
  );
}
