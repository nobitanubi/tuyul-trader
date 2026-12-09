import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { Bot, BotsData, Risk, Strategy } from "../types";
import { num, pct, pctPlain, rp, rpSigned, riskLabel, strategyLabel } from "../format";
import { BotCard, ErrorBox, Loading, useLivePolling, useLoad } from "../components/ui";
import { BotActionChart } from "../components/BotActionChart";
import { CloseIcon, PlusIcon } from "../components/icons";

const PAIRS = ["BTC/USDT", "ETH/USDT", "SOL/USDT", "BNB/USDT", "XRP/USDT", "DOGE/USDT"];

export default function Bots({
  focusBotId = null,
  onFocusConsumed,
}: {
  /** Bot yang ditunjuk dari kartu beranda: scroll + sorot sesaat. */
  focusBotId?: string | number | null;
  onFocusConsumed?: () => void;
}) {
  const { data, setData, error, loading, reload } = useLoad<BotsData>(() =>
    api.get("/api/bots"),
  );
  // Angka bot (P&L, status, ringkasan) mengikuti pergerakan realtime.
  useLivePolling(reload, 1_000);
  const [busy, setBusy] = useState<string | number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  // Satu blok gabungan pengaturan + detail per bot.
  const [openPanel, setOpenPanel] = useState<string | number | null>(null);
  // Sorotan sesaat untuk bot yang ditunjuk dari beranda.
  const [highlightBotId, setHighlightBotId] = useState<string | number | null>(null);
  const focusHandledRef = useRef<string | number | null>(null);

  useEffect(() => {
    if (focusBotId === null) {
      focusHandledRef.current = null;
      return;
    }
    // Sekali saja per penunjukan: polling 5 detik tidak boleh
    // menarik scroll/highlight berulang.
    if (focusHandledRef.current === focusBotId || !data) return;
    focusHandledRef.current = focusBotId;
    if (data.bots.some((b) => b.id === focusBotId)) {
      setHighlightBotId(focusBotId);
      requestAnimationFrame(() =>
        document
          .getElementById(`bot-card-${focusBotId}`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" }),
      );
    }
    onFocusConsumed?.();
  }, [focusBotId, data, onFocusConsumed]);

  useEffect(() => {
    if (highlightBotId === null) return;
    const timer = window.setTimeout(() => setHighlightBotId(null), 2_600);
    return () => window.clearTimeout(timer);
  }, [highlightBotId]);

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

  // Selalu dari state terakhir (functional) supaya angka kartu —
  // termasuk modal — langsung sinkron dengan respons server terbaru.
  function applyBots(next: Bot[] | ((prev: Bot[]) => Bot[])) {
    setData((prev) => {
      const bots = typeof next === "function" ? next(prev?.bots ?? []) : next;
      return {
        bots,
        summary: {
          total: bots.length,
          active: bots.filter((b) => b.status === "aktif" && !b.emergencyStopped).length,
          totalPnlIdr: bots.reduce((sum, b) => sum + b.pnlIdr, 0),
        },
      };
    });
  }
  const replaceBot = (updated: Bot) =>
    applyBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));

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
        replaceBot(updated);
        setNotice(
          updated.status === "aktif"
            ? `Bot ${updated.pair} diaktifkan.`
            : `Bot ${updated.pair} dijeda.`,
        );
      } finally {
        setBusy(null);
      }
    });

  const botAction = (bot: Bot, action: "emergency-stop" | "reactivate") =>
    run(async () => {
      if (
        action === "emergency-stop" &&
        !window.confirm(
          `Stop darurat bot ${bot.pair}? Bot langsung berhenti dan terkunci sampai kamu menekan "Aktifkan lagi". Posisi tidak dijual otomatis.`,
        )
      )
        return;
      setBusy(bot.id);
      try {
        const { bot: updated } = await api.post<{ bot: Bot }>(
          `/api/bots/${bot.id}/${action}`,
        );
        replaceBot(updated);
        setNotice(
          action === "emergency-stop"
            ? `Bot ${updated.pair} kena stop darurat dan terkunci.`
            : `Bot ${updated.pair} diaktifkan lagi.`,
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
        applyBots((prev) => [bot, ...prev]);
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
        replaceBot(updated);
        // Form + detail langsung memakai nilai tersimpan dari server
        // (modal persis sama di kartu, detail, dan form).
        setEditCapital(updated.capitalIdr);
        setEditRisk(updated.risk);
        setEditStrategy(updated.strategy);
        setNotice(`Pengaturan bot ${updated.pair} disimpan. Modal ${rp(updated.capitalIdr)}.`);
        setOpenPanel(null);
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
        applyBots((prev) => prev.filter((b) => b.id !== bot.id));
        setOpenPanel(null);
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
      <div className="page-head">
        <h1 className="page-title-big">Bot Saya</h1>
        <button
          type="button"
          className="btn btn-topup"
          onClick={() => {
            setShowForm(true);
            document.getElementById("buat-bot")?.scrollIntoView({ behavior: "smooth" });
          }}
        >
          <span className="plus-circle" aria-hidden><PlusIcon /></span> Tambah Bot
        </button>
      </div>

      <section className="card" aria-label="Ringkasan bot">
        <dl className="kv-grid kv-grid-3">
          <div className="kv">
            <dt>Total Bot</dt>
            <dd className="kpi-value">{num(data.summary.total)}</dd>
          </div>
          <div className="kv">
            <dt>Aktif</dt>
            <dd className="kpi-value pos">{num(data.summary.active)}</dd>
          </div>
          <div className="kv">
            <dt>Total P&amp;L</dt>
            <dd className={`kpi-value ${data.summary.totalPnlIdr >= 0 ? "pos" : "neg"}`}>
              {rpSigned(data.summary.totalPnlIdr)}
            </dd>
          </div>
        </dl>
      </section>

      {notice && <p className="notice ok" role="status">{notice}</p>}
      {actionError && <p className="notice err" role="alert">{actionError}</p>}

      {showForm && (
        <form
          id="buat-bot"
          className="card form"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <h2 className="card-title">Buat bot baru</h2>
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
        <p className="card muted center">Belum ada bot. Tekan “Buat Bot Baru” untuk mulai.</p>
      ) : (
        <div className="stack">
          {data.bots.map((bot) => (
            <BotCard
              key={bot.id}
              bot={bot}
              highlighted={highlightBotId === bot.id}
              busy={busy === bot.id}
              panelOpen={openPanel === bot.id}
              onOpenPanel={(b) => {
                setOpenPanel(b.id);
                setEditCapital(b.capitalIdr);
                setEditRisk(b.risk);
                setEditStrategy(b.strategy);
              }}
              onToggle={(b) => void toggle(b)}
              onEmergencyStop={(b) => void botAction(b, "emergency-stop")}
              onReactivate={(b) => void botAction(b, "reactivate")}
              panel={openPanel === bot.id ? (
                <div className="asset-modal-backdrop" role="presentation" onClick={() => setOpenPanel(null)}>
                <div className="asset-modal bot-detail-modal" role="dialog" aria-modal="true" aria-label={`Atur dan detail bot ${bot.pair}`} onClick={(e) => e.stopPropagation()}>
                  <div className="section-head">
                    <h2 className="card-title">Atur &amp; Detail · {bot.pair}</h2>
                    <button type="button" className="icon-btn" aria-label="Tutup" title="Tutup" onClick={() => setOpenPanel(null)}>
                      <CloseIcon />
                    </button>
                  </div>
                <div className="bot-panel">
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
                    <div className="bot-settings-actions">
                      <button
                        type="button"
                        className="btn btn-danger-ghost"
                        disabled={busy === bot.id}
                        onClick={() => remove(bot)}
                      >
                        Hapus bot
                      </button>
                      <button type="submit" className="btn btn-primary" disabled={busy === bot.id}>
                        Simpan pengaturan
                      </button>
                    </div>
                  </form>
                </div>
                </div>
                </div>
              ) : undefined}
            >
              <BotActionChart botId={bot.id} pair={bot.pair} botStatus={bot.status} emergencyStopped={bot.emergencyStopped} />
            </BotCard>
          ))}
        </div>
      )}
      <button
        type="button"
        className="btn btn-create-bot"
        onClick={() => {
          setShowForm(true);
          requestAnimationFrame(() =>
            document.getElementById("buat-bot")?.scrollIntoView({ behavior: "smooth" }),
          );
        }}
      >
        <span className="plus-circle plus-white" aria-hidden><PlusIcon /></span> Buat Bot Baru
      </button>
    </div>
  );
}
