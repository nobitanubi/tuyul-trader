import { useState } from "react";
import { api } from "../api";
import type { Bot, BotsData, Risk, Strategy } from "../types";
import { num, rp, rpSigned } from "../format";
import { BotCard, ErrorBox, Loading, useLoad } from "../components/ui";

const PAIRS = ["BTC/USDT", "ETH/USDT", "SOL/USDT", "BNB/USDT", "XRP/USDT", "DOGE/USDT"];

export default function Bots() {
  const { data, setData, error, loading, reload } = useLoad<BotsData>(() =>
    api.get("/api/bots"),
  );
  const [busy, setBusy] = useState<string | number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<string | number | null>(null);

  // form buat bot
  const [pair, setPair] = useState(PAIRS[0]);
  const [strategy, setStrategy] = useState<Strategy>("scalping");
  const [capital, setCapital] = useState(1_000_000);
  const [risk, setRisk] = useState<Risk>("sedang");
  const [creating, setCreating] = useState(false);

  // form edit
  const [editCapital, setEditCapital] = useState(0);
  const [editRisk, setEditRisk] = useState<Risk>("sedang");
  const [editStrategy, setEditStrategy] = useState<Strategy>("scalping");

  function applyBots(bots: Bot[]) {
    setData({
      bots,
      summary: {
        total: bots.length,
        active: bots.filter((b) => b.status === "aktif").length,
        totalPnlIdr: bots.reduce((s, b) => s + b.pnlIdr, 0),
      },
    });
  }

  async function run(fn: () => Promise<void>) {
    setActionError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Aksi gagal.");
    }
  }

  const toggle = (bot: Bot) =>
    run(async () => {
      setBusy(bot.id);
      try {
        const { bot: updated } = await api.post<{ bot: Bot }>(`/api/bots/${bot.id}/toggle`);
        if (data) applyBots(data.bots.map((b) => (b.id === updated.id ? updated : b)));
        setNotice(
          updated.status === "aktif"
            ? `Bot ${updated.pair} diaktifkan.`
            : `Bot ${updated.pair} dijeda.`,
        );
      } finally {
        setBusy(null);
      }
    });

  const create = () =>
    run(async () => {
      if (!Number.isFinite(capital) || capital <= 0)
        throw new Error("Modal harus lebih dari Rp0.");
      setCreating(true);
      try {
        const { bot } = await api.post<{ bot: Bot }>("/api/bots", {
          pair,
          strategy,
          capitalIdr: Math.round(capital),
          risk,
        });
        if (data) applyBots([bot, ...data.bots]);
        else await reload();
        setShowForm(false);
        setNotice(`Bot ${bot.pair} berhasil dibuat.`);
      } finally {
        setCreating(false);
      }
    });

  const saveEdit = (bot: Bot) =>
    run(async () => {
      if (!Number.isFinite(editCapital) || editCapital <= 0)
        throw new Error("Modal harus lebih dari Rp0.");
      setBusy(bot.id);
      try {
        const { bot: updated } = await api.patch<{ bot: Bot }>(`/api/bots/${bot.id}`, {
          capitalIdr: Math.round(editCapital),
          risk: editRisk,
          strategy: editStrategy,
        });
        if (data) applyBots(data.bots.map((b) => (b.id === updated.id ? updated : b)));
        setEditing(null);
        setNotice(`Pengaturan bot ${updated.pair} disimpan.`);
      } finally {
        setBusy(null);
      }
    });

  const remove = (bot: Bot) => {
    if (!window.confirm(`Hapus bot ${bot.pair}? Tindakan ini tidak bisa dibatalkan.`)) return;
    void run(async () => {
      setBusy(bot.id);
      try {
        await api.delete<{ ok: boolean }>(`/api/bots/${bot.id}`);
        if (data) applyBots(data.bots.filter((b) => b.id !== bot.id));
        setNotice(`Bot ${bot.pair} dihapus.`);
      } finally {
        setBusy(null);
      }
    });
  };

  if (loading && !data) return <Loading label="Memuat daftar bot…" />;
  if (error && !data) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return null;

  return (
    <div className="page">
      <div className="section-head">
        <h1 className="page-title">Bot</h1>
        <button type="button" className="btn btn-primary" onClick={() => setShowForm((v) => !v)}>
          + Buat Bot
        </button>
      </div>

      <section className="stat-grid stat-grid-3" aria-label="Ringkasan bot">
        <div className="card stat">
          <span className="muted small">Total bot</span>
          <strong>{num(data.summary.total)}</strong>
        </div>
        <div className="card stat">
          <span className="muted small">Aktif</span>
          <strong className="pos">{num(data.summary.active)}</strong>
        </div>
        <div className="card stat">
          <span className="muted small">Total PnL</span>
          <strong className={data.summary.totalPnlIdr >= 0 ? "pos" : "neg"}>
            {rpSigned(data.summary.totalPnlIdr)}
          </strong>
        </div>
      </section>

      {notice && <p className="notice ok" role="status">{notice}</p>}
      {actionError && <p className="notice err" role="alert">{actionError}</p>}

      {showForm && (
        <form
          className="card form"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <h2>Buat bot baru</h2>
          <label className="field">
            <span>Pair</span>
            <select value={pair} onChange={(e) => setPair(e.target.value)}>
              {PAIRS.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Strategi</span>
            <select value={strategy} onChange={(e) => setStrategy(e.target.value as Strategy)}>
              <option value="scalping">Scalping</option>
              <option value="dca">DCA</option>
              <option value="grid">Grid</option>
            </select>
          </label>
          <label className="field">
            <span>Modal (Rp)</span>
            <input
              type="number"
              inputMode="numeric"
              min={1}
              value={capital}
              onChange={(e) => setCapital(Number(e.target.value))}
            />
          </label>
          <label className="field">
            <span>Risiko</span>
            <select value={risk} onChange={(e) => setRisk(e.target.value as Risk)}>
              <option value="rendah">Rendah</option>
              <option value="sedang">Sedang</option>
              <option value="tinggi">Tinggi</option>
            </select>
          </label>
          <button type="submit" className="btn btn-primary btn-block" disabled={creating}>
            {creating ? "Membuat…" : `Buat bot ${pair} · ${rp(capital || 0)}`}
          </button>
        </form>
      )}

      {data.bots.length === 0 ? (
        <p className="card muted center">Belum ada bot. Tekan “+ Buat Bot” untuk mulai.</p>
      ) : (
        <div className="stack">
          {data.bots.map((bot) => (
            <BotCard key={bot.id} bot={bot} busy={busy === bot.id} onToggle={(b) => void toggle(b)}>
              <div className="bot-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    if (editing === bot.id) {
                      setEditing(null);
                    } else {
                      setEditing(bot.id);
                      setEditCapital(bot.capitalIdr);
                      setEditRisk(bot.risk);
                      setEditStrategy(bot.strategy);
                    }
                  }}
                >
                  Atur modal &amp; risiko
                </button>
                <button
                  type="button"
                  className="btn btn-danger-ghost"
                  disabled={busy === bot.id}
                  onClick={() => remove(bot)}
                >
                  Hapus
                </button>
              </div>
              {editing === bot.id && (
                <form
                  className="form edit-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveEdit(bot);
                  }}
                >
                  <label className="field">
                    <span>Modal (Rp)</span>
                    <input
                      type="number"
                      inputMode="numeric"
                      min={1}
                      value={editCapital}
                      onChange={(e) => setEditCapital(Number(e.target.value))}
                    />
                  </label>
                  <label className="field">
                    <span>Strategi</span>
                    <select value={editStrategy} onChange={(e) => setEditStrategy(e.target.value as Strategy)}>
                      <option value="scalping">Scalping</option>
                      <option value="dca">DCA</option>
                      <option value="grid">Grid</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>Risiko</span>
                    <select value={editRisk} onChange={(e) => setEditRisk(e.target.value as Risk)}>
                      <option value="rendah">Rendah</option>
                      <option value="sedang">Sedang</option>
                      <option value="tinggi">Tinggi</option>
                    </select>
                  </label>
                  <button type="submit" className="btn btn-primary btn-block" disabled={busy === bot.id}>
                    Simpan pengaturan
                  </button>
                </form>
              )}
            </BotCard>
          ))}
        </div>
      )}
    </div>
  );
}
