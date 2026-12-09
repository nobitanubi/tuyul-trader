import { useState } from "react";
import { api } from "../api";
import type { TransactionsData, TxFilter } from "../types";
import { num, relativeDateTime, rp, rpSigned } from "../format";
import { ErrorBox, Loading, RobotIcon, useLivePolling, useLoad } from "../components/ui";

const FILTERS: { key: TxFilter; label: string }[] = [
  { key: "all", label: "Semua" },
  { key: "buy", label: "Buy" },
  { key: "sell", label: "Sell" },
  { key: "profit", label: "Profit" },
  { key: "loss", label: "Loss" },
];

const sideLabel: Record<string, string> = {
  BUY: "BUY",
  SELL: "SELL",
  STOP_LOSS: "STOP LOSS",
};

export default function Transactions() {
  const [filter, setFilter] = useState<TxFilter>("all");
  const [query, setQuery] = useState("");
  const [showSearch, setShowSearch] = useState(false);
  const [sortByAmount, setSortByAmount] = useState(false);
  const { data, error, loading, reload } = useLoad<TransactionsData>(
    () => api.get(`/api/transactions?filter=${filter}`),
    [filter],
  );

  useLivePolling(reload, 10_000);
  const items = data
    ? data.items
        .filter((tx) => tx.pair.toLowerCase().includes(query.trim().toLowerCase()))
        .slice()
        .sort((a, b) =>
          sortByAmount ? Math.abs(b.amountIdr) - Math.abs(a.amountIdr) : 0,
        )
    : [];

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title-big">Transaksi</h1>
        <div className="head-actions">
          <button
            type="button"
            className="icon-btn"
            aria-label="Cari transaksi"
            aria-expanded={showSearch}
            onClick={() => setShowSearch((v) => !v)}
          >
            <svg viewBox="0 0 24 24" aria-hidden><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="2.4" /><path d="M15.5 15.5 21 21" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" /></svg>
          </button>
          <button
            type="button"
            className={`icon-btn ${sortByAmount ? "icon-btn-on" : ""}`}
            aria-label={sortByAmount ? "Urutkan terbaru" : "Urutkan nominal terbesar"}
            aria-pressed={sortByAmount}
            onClick={() => setSortByAmount((v) => !v)}
          >
            <svg viewBox="0 0 24 24" aria-hidden><path d="M4 7h10M18 7h2M4 12h4M12 12h8M4 17h12M20 17h0" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" /><circle cx="16" cy="7" r="2.2" fill="none" stroke="currentColor" strokeWidth="2" /><circle cx="10" cy="12" r="2.2" fill="none" stroke="currentColor" strokeWidth="2" /><circle cx="18" cy="17" r="2.2" fill="none" stroke="currentColor" strokeWidth="2" /></svg>
          </button>
        </div>
      </div>

      {showSearch && (
        <label className="field search-field">
          <span className="sr-only">Cari pair</span>
          <input
            type="search"
            autoFocus
            placeholder="Cari pair, mis. BTC"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      )}

      {loading && !data ? (
        <Loading label="Memuat transaksi…" />
      ) : error && !data ? (
        <ErrorBox message={error} onRetry={reload} />
      ) : data ? (
        <>
          <section className="card" aria-label="Ringkasan transaksi">
            <dl className="kv-grid kv-grid-4">
              <div className="kv">
                <dt>Profit Hari Ini</dt>
                <dd className={data.summary.profitTodayIdr >= 0 ? "pos" : "neg"}>
                  {rpSigned(data.summary.profitTodayIdr)}
                </dd>
              </div>
              <div className="kv">
                <dt>Transaksi</dt>
                <dd>{num(data.summary.count)}</dd>
              </div>
              <div className="kv">
                <dt>Profit</dt>
                <dd className="pos">{num(data.summary.profitCount)}</dd>
              </div>
              <div className="kv">
                <dt>Loss</dt>
                <dd className="neg">{num(data.summary.lossCount)}</dd>
              </div>
            </dl>
          </section>

          <div className="chip-row scroll-x" role="tablist" aria-label="Filter transaksi">
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                role="tab"
                aria-selected={filter === f.key}
                className={`chip chip-lg ${filter === f.key ? "chip-on" : ""}`}
                onClick={() => setFilter(f.key)}
              >
                {f.label}
              </button>
            ))}
          </div>

          <h2 className="section-title">Riwayat Transaksi</h2>
          {loading && <p className="muted small center">Memperbarui…</p>}
          {error && <p className="notice err" role="alert">{error}</p>}

          {items.length === 0 ? (
            <p className="card muted center">
              Tidak ada transaksi untuk filter ini.
            </p>
          ) : (
            <ul className="tx-cards">
              {items.map((tx) => (
                <li key={tx.id} className="tx-card">
                  <span
                    className={`activity-icon ${
                      tx.side !== "BUY" && tx.amountIdr >= 0
                        ? "icon-green"
                        : "icon-red"
                    }`}
                    aria-hidden
                  >
                    <RobotIcon />
                  </span>
                  <div className="tx-info">
                    <strong className="tx-pair">
                      {sideLabel[tx.side] ?? tx.side} {tx.pair}
                    </strong>
                    <p className="muted small">
                      {relativeDateTime(tx.createdAt)} • {rp(tx.priceIdr)}/
                      {tx.pair.split("/")[1] ?? "USDT"}
                    </p>
                  </div>
                  <strong
                    className={`tx-amount ${
                      tx.side !== "BUY" && tx.amountIdr >= 0 ? "pos" : "neg"
                    }`}
                  >
                    {tx.side === "BUY"
                      ? `—${rp(Math.abs(tx.amountIdr))}`
                      : rpSigned(tx.amountIdr)}
                  </strong>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}
