import { useEffect, useState } from "react";
import { api } from "../api";
import type { DashboardData, TestnetBalance } from "../types";
import { assetAmount, balanceToneClass, dateTime, pct, pctPlain, relativeDateTime, rp, rpSigned } from "../format";
import { BotCard, ErrorBox, Loading, Performance24Chart, Toast, useLivePolling, useToast, useLoad } from "../components/ui";
import { CloseIcon, EyeIcon, PieIcon, PlusIcon, RefreshIcon, RobotIcon, SwapIcon, TrendDownIcon, TrendUpIcon } from "../components/icons";
import { BotActionChart } from "../components/BotActionChart";
import { useTradeMode } from "../components/trade-mode";

const TOPUP_CHOICES = [100_000, 250_000, 500_000, 1_000_000];

/**
 * Saldo akun Binance Testnet asli (signed GET account), terpisah dari
 * saldo paper. Dimuat terpisah supaya kegagalan/lambatnya panggilan
 * testnet tidak memblokir dashboard; saat gagal hanya pesan yang
 * ditampilkan, tidak ada angka.
 */
function TestnetBalanceSection({ open, accountKey }: { open: boolean; accountKey: string }) {
  const { data, error, loading, reload } = useLoad<TestnetBalance>(() =>
    api.get("/api/testnet-balance"),
  );
  // Saldo testnet asli diperbarui berkala tanpa refresh manual.
  useLivePolling(reload, 5_000);
  // Default terlipat dikendalikan Dashboard (tombol teks di bawah Top Up).
  // Pilihan aset dari modal mata: null = belum memilih, perilaku default
  // (8 teratas + lihat semua). Array = hanya aset terpilih yang tampil.
  // Tersimpan per akun di localStorage; polling tidak mereset pilihan/modal.
  const storageKey = `tuyul:testnet-assets:${accountKey}`;
  const [showAll, setShowAll] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Urutan modal dibekukan saat dibuka: aset terpilih di atas, lalu sisanya.
  // Membeku supaya baris tidak melompat saat centang diubah/dipolling.
  const [pickerOrder, setPickerOrder] = useState<string[]>([]);
  const [assetSearch, setAssetSearch] = useState("");
  const [selectedAssets, setSelectedAssets] = useState<string[] | null>(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((a): a is string => typeof a === "string")
        : null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    try {
      if (selectedAssets === null) window.localStorage.removeItem(storageKey);
      else window.localStorage.setItem(storageKey, JSON.stringify(selectedAssets));
    } catch {
      // localStorage tidak tersedia: pilihan tetap berlaku selama sesi ini.
    }
  }, [selectedAssets, storageKey]);
  const balances = data?.balances ?? [];
  const visibleBalances =
    selectedAssets === null
      ? balances
      : balances.filter((b) => selectedAssets.includes(b.asset));
  const shownBalances = showAll ? visibleBalances : visibleBalances.slice(0, 8);
  // Centang awal modal mengikuti yang sedang tampil di kartu.
  const checkedAssets =
    selectedAssets ?? balances.slice(0, 8).map((b) => b.asset);
  const search = assetSearch.trim().toUpperCase();
  const orderedBalances = [
    ...pickerOrder
      .map((asset) => balances.find((b) => b.asset === asset))
      .filter((b): b is (typeof balances)[number] => Boolean(b)),
    ...balances.filter((b) => !pickerOrder.includes(b.asset)),
  ];
  const pickerBalances = search
    ? orderedBalances.filter((b) => b.asset.toUpperCase().includes(search))
    : orderedBalances;
  function openPicker() {
    const checked = new Set(checkedAssets);
    setPickerOrder([
      ...balances.filter((b) => checked.has(b.asset)).map((b) => b.asset),
      ...balances.filter((b) => !checked.has(b.asset)).map((b) => b.asset),
    ]);
    setPickerOpen(true);
  }
  function toggleAsset(asset: string) {
    setSelectedAssets(
      checkedAssets.includes(asset)
        ? checkedAssets.filter((a) => a !== asset)
        : [...checkedAssets, asset],
    );
  }
  const summary =
    loading && !data
      ? "Memuat…"
      : error && !data
        ? "Gagal dimuat"
        : data && !data.configured
          ? "Belum terhubung"
          : data && data.configured && !data.ok
            ? "Tidak tersedia"
            : data
              ? `${balances.length} aset`
              : "";

  return (
    <div className="hero-testnet" aria-label="Saldo Testnet">
      <div className="section-head">
        <h2 className="hero-testnet-title">
          Saldo Testnet{" "}
          <span className="badge badge-purple">Binance Testnet</span>{" "}
          <span className="muted small">{summary}</span>
        </h2>
        {open && (
        <div className="testnet-icon-actions">
          <button
            type="button"
            className="icon-action"
            aria-label="Pilih aset yang ditampilkan"
            aria-haspopup="dialog"
            title="Pilih aset yang ditampilkan"
            onClick={openPicker}
          >
<EyeIcon />
          </button>
          <button
            type="button"
            className={`icon-action${loading ? " icon-action-spinning" : ""}`}
            aria-label="Muat ulang saldo testnet"
            title="Muat ulang"
            disabled={loading}
            onClick={() => void reload()}
          >
<RefreshIcon />
          </button>
        </div>
        )}
      </div>
      {pickerOpen && (
        <div
          className="asset-modal-backdrop"
          role="presentation"
          onClick={() => setPickerOpen(false)}
        >
          <div
            className="asset-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Pilih aset yang ditampilkan"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="section-head">
              <h2 className="asset-modal-title">Pilih Aset</h2>
              <button
                type="button"
                className="icon-action"
                aria-label="Tutup pilihan aset"
                title="Tutup"
                onClick={() => setPickerOpen(false)}
              >
<CloseIcon />
              </button>
            </div>
            <p className="muted small">
              Centang aset yang ingin ditampilkan di dashboard.{" "}
              {checkedAssets.length} dari {balances.length} aset dipilih.
            </p>
            <label className="field asset-search">
              <span>Cari aset</span>
              <input
                type="search"
                value={assetSearch}
                placeholder="mis. BTC"
                onChange={(e) => setAssetSearch(e.target.value)}
              />
            </label>
            <div className="asset-modal-actions">
              <button
                type="button"
                className="link-button"
                onClick={() => setSelectedAssets(balances.map((b) => b.asset))}
              >
                Tampilkan semua
              </button>
              <button
                type="button"
                className="link-button"
                onClick={() => setSelectedAssets([])}
              >
                Sembunyikan semua
              </button>
              <button
                type="button"
                className="link-button"
                onClick={() => setSelectedAssets(null)}
              >
                Default
              </button>
            </div>
            {balances.length === 0 ? (
              <p className="muted small">
                Belum ada aset testnet yang bisa dipilih.
              </p>
            ) : pickerBalances.length === 0 ? (
              <p className="muted small">Tidak ada aset yang cocok dengan pencarian.</p>
            ) : (
              <>
              <div className="asset-picker-head muted small" aria-hidden="true">
                <span>Aset</span>
                <span>Saldo</span>
              </div>
              <ul className="asset-picker-list">
                {pickerBalances.map((b) => (
                  <li key={b.asset}>
                    <label className="asset-picker-row">
                      <input
                        type="checkbox"
                        checked={checkedAssets.includes(b.asset)}
                        onChange={() => toggleAsset(b.asset)}
                      />
                      <span className="balance-asset">{b.asset}</span>
                      <span className={`small asset-picker-amount ${balanceToneClass(b.total)}`}>{assetAmount(b.total)}</span>
                    </label>
                  </li>
                ))}
              </ul>
              </>
            )}
            <button
              type="button"
              className="btn btn-primary btn-block"
              onClick={() => setPickerOpen(false)}
            >
              Selesai
            </button>
          </div>
        </div>
      )}
      {open && (
        <>
          <p className="muted small testnet-note">
            Dana uji Binance Testnet — bukan bagian ekuitas paper di atas.
          </p>

      {loading && !data && <p className="muted small">Memuat saldo testnet…</p>}

      {error && !data && (
        <p className="notice err" role="alert">
          {error}
        </p>
      )}

      {data && !data.configured && (
        <p className="muted small">
          Belum terhubung — belum ada API key testnet, bot jalan mode paper.
          Tambahkan key testnet di halaman Profil.
        </p>
      )}

      {data && data.configured && !data.ok && (
        <p className="notice err" role="alert">
          {data.message}
        </p>
      )}

      {data && data.configured && data.ok && (
        <>
          {data.balances.length === 0 ? (
            <p className="muted small">
              Tidak ada saldo aset di akun testnet.
            </p>
          ) : visibleBalances.length === 0 ? (
            <p className="muted small">
              Tidak ada aset yang dipilih untuk ditampilkan. Ketuk ikon mata
              untuk memilih aset.
            </p>
          ) : (
            <ul className="balance-grid">
              {shownBalances.map((b) => (
                <li key={b.asset} className="balance-row">
                  <span className="balance-asset">{b.asset}</span>
                  <span className={`balance-amount ${balanceToneClass(b.total)}`}>{assetAmount(b.total)}</span>
                  <span className="muted small balance-detail">
                    Bebas <span className={balanceToneClass(b.free)}>{assetAmount(b.free)}</span>
                    {" · "}Terkunci <span className={balanceToneClass(b.locked)}>{assetAmount(b.locked)}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {visibleBalances.length > 8 && (
            <button type="button" className="link-button" onClick={() => setShowAll(!showAll)}>
              {showAll ? "Tampilkan lebih sedikit" : `Lihat semua ${visibleBalances.length} aset`}
            </button>
          )}
          <p className="muted small">
            {data.source === "settings"
              ? "Key dari pengaturan"
              : data.source === "env"
                ? "Key dari env server"
                : ""}
            {data.ts ? ` · Diperbarui ${dateTime(data.ts)}` : ""}
          </p>
        </>
      )}
        </>
      )}
    </div>
  );
}

function LiveBalanceLocked() {
  return (
    <div className="hero-testnet hero-live-locked" aria-label="Saldo Live">
      <div className="section-head">
        <h2 className="hero-testnet-title">Saldo Live <span className="badge badge-live">Binance Live</span></h2>
      </div>
      <p className="muted small testnet-note">Saldo uang asli belum terhubung. Eksekusi dan pembacaan saldo Live masih terkunci sampai API key Live diisi di Profil dan aktivasi final dilakukan.</p>
    </div>
  );
}

export default function Dashboard({
  goBots,
}: {
  /** Tanpa argumen: halaman Bot biasa. Dengan id: sorot bot itu. */
  goBots: (botId?: string | number) => void;
}) {
  const { data, setData, error, loading, reload } = useLoad<DashboardData>(() =>
    api.get("/api/dashboard"),
  );
  // Ekuitas, profit, P&L bot mengikuti pergerakan realtime.
  useLivePolling(reload, 1_000);
  const [showTopup, setShowTopup] = useState(false);
  // Daftar Saldo Testnet default terlipat; polling tidak mereset keadaan ini.
  const [testnetOpen, setTestnetOpen] = useState(false);
  const [amount, setAmount] = useState(250_000);
  const [notice, setNotice] = useToast();
  const [actionError, setActionError] = useToast();
  const [topping, setTopping] = useState(false);
  const { isLive, label } = useTradeMode();


  async function topup() {
    if (!Number.isFinite(amount) || amount <= 0) {
      setNotice(null);
      setActionError("Nominal top up harus lebih dari Rp0.");
      return;
    }
    setTopping(true);
    setActionError(null);
    setNotice(null);
    try {
      const { balanceIdr, contributedIdr } = await api.post<{
        balanceIdr: number;
        contributedIdr: number;
      }>("/api/topup", {
        amountIdr: Math.round(amount),
      });
      setData((prev) =>
        prev
          ? {
              ...prev,
              user: { ...prev.user, balanceIdr },
              contributedIdr,
              totalProfitIdr: balanceIdr - contributedIdr,
            }
          : prev,
      );
      setNotice(`Top up ${rp(amount)} berhasil. Saldo sekarang ${rp(balanceIdr)}.`);
      setShowTopup(false);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Top up gagal.");
    } finally {
      setTopping(false);
    }
  }

  if (loading && !data) return <Loading label="Memuat dashboard…" />;
  if (error && !data) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return null;

  const activeBots = data.bots; // semua bot tampil; klik kartu menuju bot itu di halaman Bot
  const displayName = data.user.username ?? data.user.name;

  return (
    <div className="page">

      <section className={`hero card ${isLive ? "hero-live" : ""}`}>
        <p className="greeting hero-greeting">Halo {displayName}</p>
        <p className="hero-label">{label.equity}</p>
        <div className="hero-main">
          <p className={`hero-balance ${balanceToneClass(data.user.balanceIdr)}`}>{rp(data.user.balanceIdr)}</p>
          <div className={`hero-profit ${data.profitTodayIdr >= 0 ? "pos" : "neg"}`}>
            <strong>
              {data.profitTodayIdr >= 0 ? <TrendUpIcon className="inline-icon" /> : <TrendDownIcon className="inline-icon" />} {rpSigned(data.profitTodayIdr)} ({pct(data.profitTodayPct)})
            </strong>
            <span>Hari Ini</span>
          </div>
          <div className="hero-actions">
            <button type="button" className="btn btn-topup" onClick={() => setShowTopup((v) => !v)}>
              <span className="plus-circle" aria-hidden><PlusIcon /></span> Top Up
            </button>
            <button
              type="button"
              className="testnet-toggle-text"
              aria-expanded={testnetOpen}
              onClick={() => setTestnetOpen((v) => !v)}
            >
              {testnetOpen ? "Sembunyikan aset" : "Tampilkan aset"}
            </button>
          </div>
        </div>
        {showTopup && (
          <div className="topup-box">
            <div className="chip-row" role="group" aria-label="Pilihan nominal top up">
              {TOPUP_CHOICES.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`chip ${amount === c ? "chip-on" : ""}`}
                  onClick={() => setAmount(c)}
                >
                  {rp(c)}
                </button>
              ))}
            </div>
            <label className="field">
              <span>Nominal lain (Rp)</span>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                value={amount}
                onChange={(e) => setAmount(Number(e.target.value))}
              />
            </label>
            <button type="button" className="btn btn-primary btn-block" disabled={topping} onClick={topup}>
              {topping ? "Memproses…" : `Top up ${rp(amount || 0)}`}
            </button>
          </div>
        )}
        {isLive ? <LiveBalanceLocked /> : <TestnetBalanceSection open={testnetOpen} accountKey={displayName} />}
      </section>

      <div className="toast-stack">


        <Toast message={notice} tone="ok" onDismiss={() => setNotice(null)} />


        <Toast message={actionError} tone="err" onDismiss={() => setActionError(null)} />


      </div>

      <section className="kpi-grid" aria-label="Ringkasan performa">
        <article className="card kpi-card">
{data.totalProfitIdr > 0 ? (
            <TrendUpIcon className="kpi-icon kpi-icon-profit" />
          ) : data.totalProfitIdr < 0 ? (
            <TrendDownIcon className="kpi-icon kpi-icon-loss" />
          ) : (
            <SwapIcon className="kpi-icon kpi-icon-neutral" />
          )}
          <p className="kpi-label">Total Profit/Loss</p>
          <p className={`kpi-value ${data.totalProfitIdr > 0 ? "pos" : data.totalProfitIdr < 0 ? "neg" : "balance-zero"}`}>
            {rpSigned(data.totalProfitIdr)}
          </p>
        </article>
        <article className="card kpi-card">
          <PieIcon className="kpi-icon pie-icon" />
          <p className="kpi-label">Win Rate</p>
          <p className="kpi-value">{pctPlain(data.winRate, 0)}</p>
        </article>
        <article className="card kpi-card">
          <RobotIcon className="kpi-icon stat-robot" />
          <p className="kpi-label">Bot Aktif</p>
          <p className="kpi-value">{data.activeBots} Bot</p>
        </article>
      </section>

      <section>
        <h2 className="section-title">Performa 1 Hari (24 Jam)</h2>
        <div className="card chart-card">
          <Performance24Chart series={data.performance} summary={data.performance24h} />
        </div>
      </section>

      <section>
        <div className="section-head">
          <h2 className="section-title">Bot Saya</h2>
          <button type="button" className="link-btn" onClick={() => goBots()}>
            Lihat semua
          </button>
        </div>
        {activeBots.length === 0 ? (
          <p className="card muted center">
            Belum ada bot. Buka halaman Bot untuk membuat bot baru.
          </p>
        ) : (
          <div className="stack">
            {activeBots.map((bot) => (
              <BotCard key={bot.id} bot={bot} simple onSelect={(b) => goBots(b.id)}>
                <BotActionChart key={`${bot.id}-${bot.pair}`} botId={bot.id} pair={bot.pair} mini botStatus={bot.status} emergencyStopped={bot.emergencyStopped} />
              </BotCard>
            ))}
          </div>
        )}
      </section>

      <section>
        <h2 className="section-title">Aktivitas Terbaru</h2>
        <div className="card">
          {data.activity.length === 0 ? (
            <p className="muted">Belum ada aktivitas.</p>
          ) : (
            <ul className="activity-list">
              {data.activity.map((a) => (
                <li key={a.id} className="activity-row">
                  <span
                    className={`activity-icon ${
                      a.amountIdr !== null && a.amountIdr >= 0
                        ? "icon-green"
                        : "icon-red"
                    }`}
                    aria-hidden
                  >
                    <RobotIcon />
                  </span>
                  <div className="activity-info">
                    <strong>{a.text}</strong>
                    <p className="muted small">
                      {relativeDateTime(a.createdAt)} · {a.detail}
                    </p>
                  </div>
                  {a.amountIdr !== null && (
                    <strong
                      className={`activity-amount ${a.amountIdr >= 0 ? "pos" : "neg"}`}
                    >
                      {rpSigned(a.amountIdr)}
                    </strong>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

    </div>
  );
}

