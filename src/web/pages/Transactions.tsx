import { useState } from "react";
import { api } from "../api";
import type { TransactionsData, TxFilter } from "../types";
import { num, relativeDateTime, rp, rpSigned } from "../format";
import { ErrorBox, Loading, useLivePolling, useLoad } from "../components/ui";
import { CustomSelect, SearchField } from "../components/controls";
import { ChartIcon, DrawdownIcon, RobotIcon, SearchIcon, SlidersIcon, StopIcon, SwapIcon, ChevronLeftIcon, ChevronRightIcon, TargetIcon, TrendDownIcon, TrendUpIcon } from "../components/icons";

const FILTERS: { key: TxFilter; label: string }[] = [
  { key: "all", label: "Semua" },
  { key: "buy", label: "Buy" },
  { key: "sell", label: "Sell" },
  { key: "stop_loss", label: "Stop Loss" },
  { key: "profit", label: "Profit" },
  { key: "loss", label: "Loss" },
];

const sideLabel: Record<string, string> = {
  BUY: "BUY · LONG",
  SELL: "SELL · TUTUP LONG",
  STOP_LOSS: "STOP LOSS LONG",
  SHORT: "SELL · SHORT PAPER",
  COVER: "BUY · TUTUP SHORT",
  COVER_STOP_LOSS: "STOP LOSS SHORT",
};
const isOpenSide = (side: string) => side === "BUY" || side === "SHORT";

export default function Transactions() {
  const [filter, setFilter] = useState<TxFilter>("all");
  const [asset, setAsset] = useState("all");
  const [query, setQuery] = useState("");
  const [showSearch, setShowSearch] = useState(false);
  const [showFilter, setShowFilter] = useState(false);
  const [sortByAmount, setSortByAmount] = useState(false);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(10);
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const validDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
  const rangeQuery = `${validDate(fromDate) ? `&from=${fromDate}` : ""}${validDate(toDate) ? `&to=${toDate}` : ""}`;
  const { data, error, loading, reload } = useLoad<TransactionsData>(
    () => api.get(`/api/transactions?filter=${filter}&asset=${encodeURIComponent(asset)}${rangeQuery}`),
    [filter, asset, rangeQuery],
  );

  useLivePolling(reload, 2_000);
  const items = data
    ? data.items
        .filter((tx) => tx.pair.toLowerCase().includes(query.trim().toLowerCase()))
        .slice()
        .sort((a, b) =>
          sortByAmount ? Math.abs(b.amountIdr) - Math.abs(a.amountIdr) : 0,
        )
    : [];
  const totalPages = Math.max(1, Math.ceil(items.length / perPage));
  const safePage = Math.min(page, totalPages);
  const pageStart = (safePage - 1) * perPage;
  const pageItems = items.slice(pageStart, pageStart + perPage);

  return (
    <div className="page transactions-page">
      <div className="page-head">
        <h1 className="page-title-big">Transaksi</h1>
      </div>

      {loading && !data ? (
        <Loading label="Memuat transaksi…" />
      ) : error && !data ? (
        <ErrorBox message={error} onRetry={reload} />
      ) : data ? (
        <>
          <section className="card profit-hero" aria-label="Ringkasan transaksi">
            <p className={`profit-hero-label ${data.summary.profitTodayIdr > 0 ? "pos" : data.summary.profitTodayIdr < 0 ? "neg" : "balance-zero"}`}>
              {data.summary.profitTodayIdr < 0 ? <TrendDownIcon className="inline-icon" /> : <TrendUpIcon className="inline-icon" />}
              Profit/Loss Hari Ini
            </p>
            <p className={`kpi-value profit-hero-amount ${data.summary.profitTodayIdr > 0 ? "pos" : data.summary.profitTodayIdr < 0 ? "neg" : "balance-zero"}`}>
              {rpSigned(data.summary.profitTodayIdr)}
            </p>
            <div className="profit-hero-row">
              <span><ChartIcon className="inline-icon pos" /> <strong className="kpi-value">{num(data.summary.count)}</strong> transaksi</span>
              <span className="pos"><TargetIcon className="inline-icon" /> <strong className="kpi-value">{num(data.summary.profitCount)}</strong> profit</span>
              <span className="neg"><DrawdownIcon className="inline-icon" /> <strong className="kpi-value">{num(data.summary.lossCount)}</strong> loss</span>
            </div>
            <dl className="tx-status-grid" aria-label="Status transaksi">
              <div className="tx-status"><dt><SwapIcon className="inline-icon" /> Buy</dt><dd className="kpi-value">{num(data.summary.buyCount)}</dd></div>
              <div className="tx-status"><dt><SwapIcon className="inline-icon" /> Sell</dt><dd className="kpi-value">{num(data.summary.sellCount)}</dd></div>
              <div className="tx-status"><dt><StopIcon className="inline-icon neg" /> Stop Loss</dt><dd className="kpi-value neg">{num(data.summary.stopLossCount)}</dd></div>
              <div className="tx-status"><dt><TargetIcon className="inline-icon pos" /> Terbuka</dt><dd className="kpi-value pos">{num(data.summary.openCount)}</dd></div>
            </dl>
          </section>


          <div className="section-head-row">
            <h2 className="section-title">Riwayat Transaksi</h2>
          <div className="head-actions section-head-actions">
            <button
              type="button"
              className="icon-btn"
              aria-label="Cari transaksi"
              aria-expanded={showSearch}
              onClick={() => setShowSearch((v) => !v)}
            >
              <SearchIcon />
            </button>
            <button
              type="button"
              className={`icon-btn ${showFilter ? "icon-btn-on" : ""}`}
              aria-label="Filter transaksi"
              aria-expanded={showFilter}
              aria-controls="tx-filter-accordion"
              onClick={() => setShowFilter((v) => !v)}
            >
              <SlidersIcon />
            </button>
          </div>
          </div>
        {showSearch && (
          <label className="field search-field">
            <span className="sr-only">Cari pair</span>
            <SearchField
              autoFocus
              ariaLabel="Cari pair"
              placeholder="Cari pair, mis. BTC"
              value={query}
              onChange={(value) => { setQuery(value); setPage(1); }}
            />
          </label>
        )}

        {showFilter && (
          <section id="tx-filter-accordion" className="tx-filter-accordion" aria-label="Filter dan urutan transaksi">
            <p className="tx-filter-label">Filter</p>
            <div className="chip-row" role="tablist" aria-label="Filter transaksi">
              {FILTERS.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  role="tab"
                  aria-selected={filter === f.key}
                  className={`chip chip-lg ${filter === f.key ? "chip-on" : ""}`}
                  onClick={() => { setFilter(f.key); setPage(1); }}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <p className="tx-filter-label">Aset</p>
            <div className="chip-row" role="group" aria-label="Filter aset transaksi">
              <button type="button" aria-pressed={asset === "all"} className={`chip chip-lg ${asset === "all" ? "chip-on" : ""}`} onClick={() => { setAsset("all"); setPage(1); }}>Semua aset</button>
              {(data.assets ?? []).map((a) => (
                <button key={a} type="button" aria-pressed={asset === a} className={`chip chip-lg ${asset === a ? "chip-on" : ""}`} onClick={() => { setAsset(a); setPage(1); }}>{a}</button>
              ))}
            </div>

            <p className="tx-filter-label">Tanggal (Asia/Jakarta)</p>
            <div className="chip-row tx-date-row" role="group" aria-label="Filter tanggal transaksi">
              <label className="field">Dari (YYYY-MM-DD)<input type="text" inputMode="numeric" placeholder="2026-12-01" pattern="\d{4}-\d{2}-\d{2}" value={fromDate} onChange={(e) => { setFromDate(e.target.value.trim()); setPage(1); }} /></label>
              <label className="field">Sampai (YYYY-MM-DD)<input type="text" inputMode="numeric" placeholder="2026-12-10" pattern="\d{4}-\d{2}-\d{2}" value={toDate} onChange={(e) => { setToDate(e.target.value.trim()); setPage(1); }} /></label>
              {(fromDate || toDate) && <button type="button" className="chip chip-lg" onClick={() => { setFromDate(""); setToDate(""); setPage(1); }}>Reset tanggal</button>}
            </div>
            <p className="tx-filter-label">Ekspor (mengikuti filter di atas)</p>
            <div className="chip-row tx-export-row">
              <a className="chip chip-lg" href={`/api/transactions/export?format=csv&filter=${filter}&asset=${encodeURIComponent(asset)}${rangeQuery}`} download>Unduh CSV</a>
              <a className="chip chip-lg" href={`/api/transactions/export?format=json&filter=${filter}&asset=${encodeURIComponent(asset)}${rangeQuery}`} download>Unduh JSON</a>
            </div>
            <p className="tx-filter-label">Urutan</p>
            <div className="chip-row" role="group" aria-label="Urutan transaksi">
              <button type="button" aria-pressed={!sortByAmount} className={`chip chip-lg ${!sortByAmount ? "chip-on" : ""}`} onClick={() => { setSortByAmount(false); setPage(1); }}>Terbaru</button>
              <button type="button" aria-pressed={sortByAmount} className={`chip chip-lg ${sortByAmount ? "chip-on" : ""}`} onClick={() => { setSortByAmount(true); setPage(1); }}>Nominal terbesar</button>
            </div>
          </section>
        )}
          {loading && <p className="muted small center">Memperbarui…</p>}
          {error && <p className="notice err" role="alert">{error}</p>}

          {items.length === 0 ? (
            <p className="card muted center">
              Tidak ada transaksi untuk filter ini.
            </p>
          ) : (
            <ul className="tx-cards">
              {pageItems.map((tx) => (
                <li key={tx.id} className="tx-card">
                  <span
                    className={`activity-icon ${
                      !isOpenSide(tx.side) && tx.amountIdr >= 0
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
                    {(tx.feeIdr != null || tx.source) && (
                      <p className="muted small">
                        {tx.source === "testnet" ? "Testnet" : tx.source === "paper-testnet-failed" ? "Paper (order testnet gagal)" : tx.source === "paper-short" ? "Paper short" : "Paper"}
                        {tx.orderStatus === "partially_filled" ? " • terisi sebagian" : tx.orderStatus === "testnet_failed" ? " • testnet gagal" : ""}
                        {tx.feeIdr != null ? ` • fee ${rp(tx.feeIdr)}` : ""}
                        {tx.executionCostIdr ? ` • spread/slippage ${rp(tx.executionCostIdr)}` : ""}
                      </p>
                    )}
                  </div>
                  <strong
                    className={`tx-amount ${
                      !isOpenSide(tx.side) && tx.amountIdr >= 0 ? "pos" : "neg"
                    }`}
                  >
                    {isOpenSide(tx.side)
                      ? `—${rp(Math.abs(tx.amountIdr))}`
                      : rpSigned(tx.amountIdr)}
                  </strong>
                </li>
              ))}
            </ul>
          )}

          <nav className="tx-pagination" aria-label="Paginasi riwayat transaksi">
            <label className="tx-per-page">
              <span>Per halaman</span>
              <CustomSelect
                compact
                ariaLabel="Jumlah transaksi per halaman"
                value={perPage}
                options={[5, 10, 20, 50].map((n) => ({ value: n, label: String(n) }))}
                onChange={(value) => { setPerPage(value); setPage(1); }}
              />
            </label>
            <span className="tx-page-info" aria-live="polite">
              Halaman {num(safePage)} dari {num(totalPages)}
              {items.length > 0 && <> • {num(pageStart + 1)}–{num(pageStart + pageItems.length)} dari {num(items.length)}</>}
            </span>
            <span className="tx-page-btns">
              <button
                type="button"
                className="tx-page-btn"
                disabled={safePage <= 1}
                onClick={() => setPage(safePage - 1)}
                aria-label="Halaman sebelumnya"
              >
                <ChevronLeftIcon className="inline-icon" /> Sebelumnya
              </button>
              <button
                type="button"
                className="tx-page-btn"
                disabled={safePage >= totalPages}
                onClick={() => setPage(safePage + 1)}
                aria-label="Halaman berikutnya"
              >
                Berikutnya <ChevronRightIcon className="inline-icon" />
              </button>
            </span>
          </nav>
        </>
      ) : null}
    </div>
  );
}
