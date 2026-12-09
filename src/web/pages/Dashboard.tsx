import { useState } from "react";
import { api } from "../api";
import type { Bot, DashboardData, Health, TestnetBalance } from "../types";
import { assetAmount, dateTime, pct, pctPlain, relativeDateTime, rp, rpSigned } from "../format";
import { BotCard, ErrorBox, LineChart, Loading, RobotIcon, useLivePolling, useLoad } from "../components/ui";
import { BotActionChart } from "../components/BotActionChart";

const TOPUP_CHOICES = [100_000, 250_000, 500_000, 1_000_000];

/**
 * Saldo akun Binance Testnet asli (signed GET account), terpisah dari
 * saldo paper. Dimuat terpisah supaya kegagalan/lambatnya panggilan
 * testnet tidak memblokir dashboard; saat gagal hanya pesan yang
 * ditampilkan, tidak ada angka.
 */
function TestnetBalanceSection() {
  const { data, error, loading, reload } = useLoad<TestnetBalance>(() =>
    api.get("/api/testnet-balance"),
  );
  // Saldo testnet asli diperbarui berkala tanpa refresh manual.
  useLivePolling(reload, 15_000);
  // Default terlipat: daftar aset hanya tampil bila pengguna membuka.
  // Keadaan ini state lokal komponen, jadi polling tidak meresetnya.
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const balances = data?.balances ?? [];
  const shownBalances = showAll ? balances : balances.slice(0, 8);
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
        <button
          type="button"
          className="btn btn-ghost"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "Sembunyikan" : "Tampilkan"}
        </button>
      </div>
      {open && (
        <>
          <div className="section-head">
            <p className="muted small testnet-note">
              Dana uji Binance Testnet — bukan bagian ekuitas paper di atas.
            </p>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={loading}
              onClick={() => void reload()}
            >
              Muat ulang
            </button>
          </div>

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
          ) : (
            <ul className="balance-grid">
              {shownBalances.map((b) => (
                <li key={b.asset} className="balance-row">
                  <span className="balance-asset">{b.asset}</span>
                  <span className="balance-amount">{assetAmount(b.total)}</span>
                  <span className="muted small balance-detail">
                    Bebas {assetAmount(b.free)} · Terkunci {assetAmount(b.locked)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {balances.length > 8 && (
            <button type="button" className="link-button" onClick={() => setShowAll(!showAll)}>
              {showAll ? "Tampilkan lebih sedikit" : `Lihat semua ${balances.length} aset`}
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

export default function Dashboard({ goBots, health }: { goBots: () => void; health: Health | null }) {
  const { data, setData, error, loading, reload } = useLoad<DashboardData>(() =>
    api.get("/api/dashboard"),
  );
  // Ekuitas, profit, P&L bot mengikuti pergerakan realtime.
  useLivePolling(reload, 5_000);
  const [busyBot, setBusyBot] = useState<string | number | null>(null);
  const [showTopup, setShowTopup] = useState(false);
  const [amount, setAmount] = useState(250_000);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [topping, setTopping] = useState(false);

  async function botAction(bot: Bot, action: "toggle" | "emergency-stop" | "reactivate") {
    if (
      action === "emergency-stop" &&
      !window.confirm(
        `Stop darurat bot ${bot.pair}? Bot langsung berhenti dan terkunci sampai kamu menekan "Aktifkan lagi". Posisi tidak dijual otomatis.`,
      )
    )
      return;
    setBusyBot(bot.id);
    setActionError(null);
    try {
      const { bot: updated } = await api.post<{ bot: Bot }>(
        `/api/bots/${bot.id}/${action}`,
      );
      setData((prev) =>
        prev
          ? {
              ...prev,
              bots: prev.bots.map((b) => (b.id === updated.id ? updated : b)),
              activeBots: prev.bots
                .map((b) => (b.id === updated.id ? updated : b))
                .filter((b) => b.status === "aktif" && !b.emergencyStopped).length,
            }
          : prev,
      );
      if (action === "emergency-stop")
        setNotice(`Bot ${updated.pair} kena stop darurat dan terkunci.`);
      if (action === "reactivate") setNotice(`Bot ${updated.pair} diaktifkan lagi.`);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal mengubah status bot.");
    } finally {
      setBusyBot(null);
    }
  }
  const toggleBot = (bot: Bot) => void botAction(bot, "toggle");

  async function topup() {
    if (!Number.isFinite(amount) || amount <= 0) {
      setActionError("Nominal top up harus lebih dari Rp0.");
      return;
    }
    setTopping(true);
    setActionError(null);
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

  const activeBots = data.bots; // semua bot: jeda/stop darurat tetap bisa dilanjut/diaktifkan dari kartu ini
  const displayName = data.user.username ?? data.user.name;

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="app-title">Tuyul Trader</h1>
        <span className={`online-pill ${health?.killSwitch ? "pill-danger" : ""}`}>
          <span className="online-dot" aria-hidden />
          {health?.killSwitch
            ? "Stop Darurat"
            : health?.mode === "testnet"
              ? "Testnet"
              : "Aktif Online"}
        </span>
      </div>
      <p className="greeting">Halo {displayName}</p>

      <section className="hero card">
        <p className="hero-label">Ekuitas Simulasi (Paper) — bukan uang asli</p>
        <div className="hero-main">
          <p className="hero-balance">{rp(data.user.balanceIdr)}</p>
          <div className={`hero-profit ${data.profitTodayIdr >= 0 ? "pos" : "neg"}`}>
            <strong>
              {data.profitTodayIdr >= 0 ? "↗" : "↘"} {rpSigned(data.profitTodayIdr)} ({pct(data.profitTodayPct)})
            </strong>
            <span>Hari Ini</span>
          </div>
          <button type="button" className="btn btn-topup" onClick={() => setShowTopup((v) => !v)}>
            <span className="plus-circle" aria-hidden>+</span> Top Up
          </button>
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
        <TestnetBalanceSection />
      </section>

      {notice && <p className="notice ok" role="status">{notice}</p>}
      {actionError && <p className="notice err" role="alert">{actionError}</p>}

      <section className="card" aria-label="Ringkasan performa">
        <dl className="kv-grid kv-grid-3">
          <div className="kv">
            <dt>Total Profit</dt>
            <dd className={data.totalProfitIdr >= 0 ? "pos" : "neg"}>
              {rpSigned(data.totalProfitIdr)}
            </dd>
          </div>
          <div className="kv">
            <dt>Win Rate</dt>
            <dd>{pctPlain(data.winRate, 0)}</dd>
          </div>
          <div className="kv">
            <dt>Bot Aktif</dt>
            <dd>{data.activeBots}</dd>
          </div>
        </dl>
      </section>

      <section>
        <h2 className="section-title">Performa 7 Hari</h2>
        <div className="card chart-card">
          <LineChart series={data.performance} />
        </div>
      </section>

      <section>
        <div className="section-head">
          <h2 className="section-title">Bot Saya</h2>
          <button type="button" className="link-btn" onClick={goBots}>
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
              <BotCard key={bot.id} bot={bot} busy={busyBot === bot.id} onOpenPanel={goBots} onToggle={toggleBot} onEmergencyStop={(b) => void botAction(b, "emergency-stop")} onReactivate={(b) => void botAction(b, "reactivate")}>
                <BotActionChart botId={bot.id} pair={bot.pair} />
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
            <ul className="balance-grid">
              {data.activity.map((a) => (
                <li key={a.id}>
                  <span className={`activity-icon ${a.amountIdr !== null && a.amountIdr >= 0 ? "icon-green" : "icon-purple"}`} aria-hidden>
                    {a.amountIdr !== null && a.amountIdr >= 0 ? "+" : <RobotIcon />}
                  </span>
                  <div className="activity-info">
                    <strong>{a.text}</strong>
                    <p className="muted small">
                      {relativeDateTime(a.createdAt)} · {a.detail}
                    </p>
                  </div>
                  {a.amountIdr !== null && (
                    <strong className={a.amountIdr >= 0 ? "pos" : "neg"}>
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
