import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { TransactionsData, TxFilter } from "../types";
import { num, relativeDateTime, rpSigned } from "../format";
import { ErrorBox, Loading, useLivePolling, useLoad } from "../components/ui";
import { CustomSelect, SearchField } from "../components/controls";
import { ChartIcon, DrawdownIcon, LockIcon, RobotIcon, SearchIcon, SlidersIcon, StopIcon, SwapIcon, ChevronLeftIcon, ChevronRightIcon, TargetIcon, TrendDownIcon, TrendUpIcon } from "../components/icons";
import { featureReason, useProfileEntitlement } from "../components/entitlement";
import { paginationItems } from "../pagination";

const FILTERS: { key: TxFilter; label: string }[] = [
  { key: "all", label: "Semua" },
  { key: "buy", label: "Buy" },
  { key: "sell", label: "Sell" },
  { key: "stop_loss", label: "Stop Loss" },
  { key: "profit", label: "Profit" },
  { key: "loss", label: "Loss" },
];

const sideLabel: Record<string, string> = {
  BUY: "Beli (Long)",
  SELL: "Jual (Tutup Long)",
  STOP_LOSS: "Stop loss",
  SHORT: "Sell (Short paper)",
  COVER: "Tutup Short",
  COVER_STOP_LOSS: "Stop loss",
};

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
  // Transaksi baru saat user di halaman >1 / sortir nominal / filter
  // aktif tidak terlihat di daftar (masuk halaman 1 atau tersaring),
  // jadi riwayat terkesan tidak terupdate. Tandai jumlah barunya dan
  // tawarkan lompat ke tampilan terbaru tanpa refresh manual.
  const [unseenCount, setUnseenCount] = useState(0);
  const prevTotalRef = useRef<number | null>(null);
  const viewHidesNewest =
    page > 1 || sortByAmount || filter !== "all" || asset !== "all" ||
    query.trim() !== "" || fromDate !== "" || toDate !== "";
  const viewHidesRef = useRef(viewHidesNewest);
  viewHidesRef.current = viewHidesNewest;
  useEffect(() => {
    const total = data?.summary.count;
    if (total === undefined) return;
    const prev = prevTotalRef.current;
    prevTotalRef.current = total;
    if (prev !== null && total > prev && viewHidesRef.current) {
      setUnseenCount((n) => n + (total - prev));
    }
  }, [data?.summary.count]);
  const showNewest = () => {
    setUnseenCount(0);
    setFilter("all");
    setAsset("all");
    setQuery("");
    setSortByAmount(false);
    setFromDate("");
    setToDate("");
    setPage(1);
  };
  const hasActiveView =
    filter !== "all" || asset !== "all" || query.trim() !== "" ||
    sortByAmount || fromDate !== "" || toDate !== "";
  const { entitlement, loading: entitlementLoading } = useProfileEntitlement();
  const exportAccess = entitlement?.features.exportAdvanced;
  const exportAllowed = Boolean(exportAccess?.allowed);
  const exportReason = entitlementLoading
    ? "Memeriksa paket akun…"
    : featureReason(exportAccess, "Ekspor JSON khusus Premium. Ekspor CSV dasar tetap bebas.");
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
              className={`icon-btn ${showFilter || hasActiveView ? "icon-btn-on" : ""}`}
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

            <p className="tx-filter-label">Urutan</p>
            <div className="chip-row" role="group" aria-label="Urutan transaksi">
              <button type="button" aria-pressed={!sortByAmount} className={`chip chip-lg ${!sortByAmount ? "chip-on" : ""}`} onClick={() => { setSortByAmount(false); setPage(1); }}>Terbaru</button>
              <button type="button" aria-pressed={sortByAmount} className={`chip chip-lg ${sortByAmount ? "chip-on" : ""}`} onClick={() => { setSortByAmount(true); setPage(1); }}>Nominal terbesar</button>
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
              {exportAllowed ? (
                <a className="chip chip-lg" href={`/api/transactions/export?format=json&filter=${filter}&asset=${encodeURIComponent(asset)}${rangeQuery}`} download>Unduh JSON</a>
              ) : (
                <button
                  type="button"
                  className="chip chip-lg chip-locked"
                  disabled
                  aria-disabled="true"
                  aria-describedby="tx-export-json-lock-reason"
                >
                  <LockIcon className="inline-icon" /> Unduh JSON · Premium
                </button>
              )}
            </div>
            {!exportAllowed && (
              <p id="tx-export-json-lock-reason" className="locked-reason small">
                <LockIcon className="inline-icon" /> {exportReason}
              </p>
            )}
          </section>
        )}
          {unseenCount > 0 && (
            <p className="notice tx-new-banner" role="status">
              {num(unseenCount)} transaksi baru masuk.{" "}
              <button type="button" className="text-btn" onClick={showNewest}>
                Lihat yang terbaru
              </button>
            </p>
          )}
          {hasActiveView && !showFilter && !showSearch && (
            <p className="muted small center">
              Filter/urutan aktif — daftar bisa menyembunyikan transaksi lain.{" "}
              <button type="button" className="text-btn" onClick={showNewest}>
                Reset
              </button>
            </p>
          )}
          {loading && <p className="muted small center">Memperbarui…</p>}
          {error && <p className="notice err" role="alert">{error}</p>}

          {items.length === 0 ? (
            <p className="card muted center">
              Tidak ada transaksi untuk filter ini.
            </p>
          ) : (
            <div className="card tx-activity-card">
              <ul className="activity-list">
                {pageItems.map((tx) => (
                  <li key={tx.id} className="activity-row">
                    <span
                      className={`activity-icon ${tx.amountIdr >= 0 ? "icon-green" : "icon-red"}`}
                      aria-hidden
                    >
                      <RobotIcon />
                    </span>
                    <div className="activity-info">
                      <strong>{sideLabel[tx.side] ?? tx.side} {tx.pair}</strong>
                      <p className="muted small">
                        {relativeDateTime(tx.createdAt)} · Bot {tx.pair}
                        {tx.strategy ? ` • ${tx.strategy}` : ""}
                      </p>
                    </div>
                    <strong className={`activity-amount ${tx.amountIdr >= 0 ? "pos" : "neg"}`}>
                      {rpSigned(tx.amountIdr)}
                    </strong>
                  </li>
                ))}
              </ul>
            </div>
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
            <span className="tx-page-btns">
              <button
                type="button"
                className="tx-page-btn tx-page-arrow"
                disabled={safePage <= 1}
                onClick={() => setPage(safePage - 1)}
                aria-label="Halaman sebelumnya"
              >
                <ChevronLeftIcon className="inline-icon" />
              </button>
              {paginationItems(safePage, totalPages).map((item, index) =>
                item === "ellipsis" ? (
                  <span key={`ellipsis-${index}`} className="tx-page-ellipsis" aria-hidden>…</span>
                ) : (
                  <button
                    key={item}
                    type="button"
                    className={`tx-page-btn tx-page-number ${item === safePage ? "tx-page-number-on" : ""}`}
                    onClick={() => setPage(item)}
                    aria-label={`Halaman ${num(item)}`}
                    aria-current={item === safePage ? "page" : undefined}
                  >
                    {num(item)}
                  </button>
                ),
              )}
              <button
                type="button"
                className="tx-page-btn tx-page-arrow"
                disabled={safePage >= totalPages}
                onClick={() => setPage(safePage + 1)}
                aria-label="Halaman berikutnya"
              >
                <ChevronRightIcon className="inline-icon" />
              </button>
            </span>
          </nav>
        </>
      ) : null}
    </div>
  );
}
