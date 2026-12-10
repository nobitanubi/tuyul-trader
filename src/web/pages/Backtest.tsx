import { BacktestCard } from "../components/BacktestCard";
import { ChevronLeftIcon } from "../components/icons";

/** Halaman tersendiri Uji Strategi (backtest), dibuka dari halaman Bot. */
export default function Backtest({ onBack }: { onBack: () => void }) {
  return (
    <div className="page backtest-page">
      <div className="page-head backtest-page-head">
        <button type="button" className="btn btn-ghost btn-backtest-back" onClick={onBack}>
          <ChevronLeftIcon /> Kembali ke Bot
        </button>
      </div>
      <section className="card" aria-label="Uji Strategi dari Data Lama (Backtest)">
        <h1 className="page-title-big backtest-page-title">Uji Strategi dari Data Lama (Backtest)</h1>
        <BacktestCard />
      </section>
    </div>
  );
}
