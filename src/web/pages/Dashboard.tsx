import { useState } from "react";
import { api } from "../api";
import type { Bot, DashboardData, TestnetBalance } from "../types";
import { assetAmount, dateTime, num, pct, pctPlain, rp, rpSigned } from "../format";
import { BotCard, ErrorBox, LineChart, Loading, useLoad } from "../components/ui";

const TOPUP_CHOICES = [100_000, 250_000, 500_000, 1_000_000];

/**
 * Saldo akun Binance Testnet asli (signed GET account), terpisah dari
 * saldo paper. Dimuat terpisah supaya kegagalan/lambatnya panggilan
 * testnet tidak memblokir dashboard; saat gagal hanya pesan yang
 * ditampilkan, tidak ada angka.
 */
function TestnetBalanceCard() {
  const { data, error, loading, reload } = useLoad<TestnetBalance>(() =>
    api.get("/api/testnet-balance"),
  );

  return (
    <section className="card" aria-label="Saldo Testnet">
      <div className="section-head">
        <h2>
          Saldo Testnet{" "}
          <span className="badge badge-purple">Binance Testnet</span>
        </h2>
        <button
          type="button"
          className="btn btn-ghost"
          disabled={loading}
          onClick={() => void reload()}
        >
          Muat ulang
        </button>
      </div>
      <p className="muted small testnet-note">
        Saldo akun Binance Testnet, terpisah dari saldo paper di atas. Dana
        uji, bukan uang asli.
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
          ) : (
            <ul className="activity-list">
              {data.balances.map((b) => (
                <li key={b.asset}>
                  <div>
                    <strong>{b.asset}</strong>
                    <p className="muted small">
                      Bebas {assetAmount(b.free)} · Terkunci{" "}
                      {assetAmount(b.locked)}
                    </p>
                  </div>
                  <strong>
                    {assetAmount(b.total)} {b.asset}
                  </strong>
                </li>
              ))}
            </ul>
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
    </section>
  );
}

export default function Dashboard({ goBots }: { goBots: () => void }) {
  const { data, setData, error, loading, reload } = useLoad<DashboardData>(() =>
    api.get("/api/dashboard"),
  );
  const [busyBot, setBusyBot] = useState<string | number | null>(null);
  const [showTopup, setShowTopup] = useState(false);
  const [amount, setAmount] = useState(250_000);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [topping, setTopping] = useState(false);

  async function toggleBot(bot: Bot) {
    setBusyBot(bot.id);
    setActionError(null);
    try {
      const { bot: updated } = await api.post<{ bot: Bot }>(
        `/api/bots/${bot.id}/toggle`,
      );
      setData((prev) =>
        prev
          ? {
              ...prev,
              bots: prev.bots.map((b) => (b.id === updated.id ? updated : b)),
              activeBots: prev.bots
                .map((b) => (b.id === updated.id ? updated : b))
                .filter((b) => b.status === "aktif").length,
            }
          : prev,
      );
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal mengubah status bot.");
    } finally {
      setBusyBot(null);
    }
  }

  async function topup() {
    if (!Number.isFinite(amount) || amount <= 0) {
      setActionError("Nominal top up harus lebih dari Rp0.");
      return;
    }
    setTopping(true);
    setActionError(null);
    try {
      const { balanceIdr } = await api.post<{ balanceIdr: number }>("/api/topup", {
        amountIdr: Math.round(amount),
      });
      setData((prev) =>
        prev ? { ...prev, user: { ...prev.user, balanceIdr } } : prev,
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

  const activeBots = data.bots.filter((b) => b.status === "aktif");

  return (
    <div className="page">
      <section className="hero card">
        <p className="muted">Halo, {data.user.name} 👋</p>
        <p className="hero-label">Saldo</p>
        <p className="hero-balance">{rp(data.user.balanceIdr)}</p>
        <div className="hero-row">
          <div>
            <span className="muted small">Profit hari ini</span>
            <strong className={data.profitTodayIdr >= 0 ? "pos" : "neg"}>
              {rpSigned(data.profitTodayIdr)} ({pct(data.profitTodayPct)})
            </strong>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => setShowTopup((v) => !v)}>
            + Top Up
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
      </section>

      {notice && <p className="notice ok" role="status">{notice}</p>}
      {actionError && <p className="notice err" role="alert">{actionError}</p>}

      <TestnetBalanceCard />

      <section className="stat-grid" aria-label="Ringkasan performa">
        <div className="card stat">
          <span className="muted small">Total profit</span>
          <strong className={data.totalProfitIdr >= 0 ? "pos" : "neg"}>
            {rpSigned(data.totalProfitIdr)}
          </strong>
          <span className="muted small">{pct(data.totalProfitPct)}</span>
        </div>
        <div className="card stat">
          <span className="muted small">Win rate</span>
          <strong>{pctPlain(data.winRate)}</strong>
          <span className="muted small">{num(data.totalTrades)} transaksi</span>
        </div>
        <div className="card stat">
          <span className="muted small">Bot aktif</span>
          <strong>{num(data.activeBots)}</strong>
          <span className="muted small">dari {num(data.bots.length)} bot</span>
        </div>
        <div className="card stat">
          <span className="muted small">Profit hari ini</span>
          <strong className={data.profitTodayIdr >= 0 ? "pos" : "neg"}>
            {pct(data.profitTodayPct)}
          </strong>
          <span className="muted small">{rpSigned(data.profitTodayIdr)}</span>
        </div>
      </section>

      <section className="card">
        <div className="section-head">
          <h2>Performa 7 hari</h2>
          <span className={data.totalProfitIdr >= 0 ? "pos" : "neg"}>
            {rpSigned(data.totalProfitIdr)}
          </span>
        </div>
        <LineChart series={data.performance} />
      </section>

      <section>
        <div className="section-head">
          <h2>Bot aktif</h2>
          <button type="button" className="link-btn" onClick={goBots}>
            Lihat semua
          </button>
        </div>
        {activeBots.length === 0 ? (
          <p className="card muted center">
            Belum ada bot aktif. Buka halaman Bot untuk mengaktifkan atau membuat bot baru.
          </p>
        ) : (
          <div className="stack">
            {activeBots.map((bot) => (
              <BotCard key={bot.id} bot={bot} busy={busyBot === bot.id} onToggle={toggleBot} />
            ))}
          </div>
        )}
      </section>

      <section className="card">
        <h2>Aktivitas terbaru</h2>
        {data.activity.length === 0 ? (
          <p className="muted">Belum ada aktivitas.</p>
        ) : (
          <ul className="activity-list">
            {data.activity.map((a) => (
              <li key={a.id}>
                <div>
                  <strong>{a.text}</strong>
                  <p className="muted small">
                    {a.detail} · {dateTime(a.createdAt)}
                  </p>
                </div>
                {a.amountIdr !== null && (
                  <span className={a.amountIdr >= 0 ? "pos" : "neg"}>
                    {rpSigned(a.amountIdr)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
