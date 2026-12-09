import { useState } from "react";
import { api } from "../api";
import type { TransactionsData, TxFilter } from "../types";
import { dateTime, num, rp, rpSigned } from "../format";
import { ErrorBox, Loading, coinOf, useLoad } from "../components/ui";

const FILTERS: { key: TxFilter; label: string }[] = [
  { key: "all", label: "Semua" },
  { key: "buy", label: "Buy" },
  { key: "sell", label: "Sell" },
  { key: "profit", label: "Profit" },
  { key: "loss", label: "Loss" },
];

const sideLabel: Record<string, string> = {
  BUY: "Buy",
  SELL: "Sell",
  STOP_LOSS: "Stop Loss",
};

export default function Transactions() {
  const [filter, setFilter] = useState<TxFilter>("all");
  const { data, error, loading, reload } = useLoad<TransactionsData>(
    () => api.get(`/api/transactions?filter=${filter}`),
    [filter],
  );

  return (
    <div className="page">
      <h1 className="page-title">Transaksi</h1>

      <div className="chip-row scroll-x" role="tablist" aria-label="Filter transaksi">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            role="tab"
            aria-selected={filter === f.key}
            className={`chip ${filter === f.key ? "chip-on" : ""}`}
            onClick={() => setFilter(f.key)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {loading && !data ? (
        <Loading label="Memuat transaksi…" />
      ) : error && !data ? (
        <ErrorBox message={error} onRetry={reload} />
      ) : data ? (
        <>
          <section className="stat-grid stat-grid-3" aria-label="Ringkasan transaksi">
            <div className="card stat">
              <span className="muted small">Profit hari ini</span>
              <strong className={data.summary.profitTodayIdr >= 0 ? "pos" : "neg"}>
                {rpSigned(data.summary.profitTodayIdr)}
              </strong>
            </div>
            <div className="card stat">
              <span className="muted small">Total transaksi</span>
              <strong>{num(data.summary.count)}</strong>
            </div>
            <div className="card stat">
              <span className="muted small">Profit / Loss</span>
              <strong>
                <span className="pos">{num(data.summary.profitCount)}</span>
                {" / "}
                <span className="neg">{num(data.summary.lossCount)}</span>
              </strong>
            </div>
          </section>

          {loading && <p className="muted small center">Memperbarui…</p>}
          {error && <p className="notice err" role="alert">{error}</p>}

          {data.items.length === 0 ? (
            <p className="card muted center">
              Tidak ada transaksi untuk filter ini.
            </p>
          ) : (
            <ul className="tx-list card">
              {data.items.map((tx) => (
                <li key={tx.id}>
                  <div className="coin" aria-hidden>{coinOf(tx.pair)}</div>
                  <div className="tx-info">
                    <strong>
                      {tx.pair}{" "}
                      <span
                        className={`badge ${
                          tx.side === "BUY"
                            ? "badge-purple"
                            : tx.side === "SELL"
                              ? "badge-green"
                              : "badge-red"
                        }`}
                      >
                        {sideLabel[tx.side] ?? tx.side}
                      </span>
                    </strong>
                    <p className="muted small">
                      Harga {rp(tx.priceIdr)} · {dateTime(tx.createdAt)}
                    </p>
                  </div>
                  <span className={tx.amountIdr >= 0 ? "pos" : "neg"}>
                    {rpSigned(tx.amountIdr)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}
