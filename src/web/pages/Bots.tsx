import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { Bot, BotsData, Risk, Strategy, StrategyRecommendationData } from "../types";
import { num, pct, pctPlain, rp, rpSigned, riskLabel, strategyLabel } from "../format";
import { BotCard, ErrorBox, Loading, Toast, useLivePolling, useToast, useLoad } from "../components/ui";
import { BotActionChart } from "../components/BotActionChart";
import { MoneyInput } from "../components/MoneyInput";
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, PlusIcon, TargetIcon } from "../components/icons";
import { pairsFromAssetConfig, readSelectedAssets } from "../asset-config";


export default function Bots({
  accountKey,
  focusBotId = null,
  onFocusConsumed,
}: {
  /** Akun aktif: kunci konfigurasi aset beranda (modal Pilih Aset). */
  accountKey: string;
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
  const [notice, setNotice] = useToast();
  const [actionError, setActionError] = useToast();
  const [showForm, setShowForm] = useState(false);
  // Satu blok gabungan pengaturan + detail per bot.
  const [openPanel, setOpenPanel] = useState<string | number | null>(null);
  // Sorotan sesaat untuk bot yang ditunjuk dari beranda.
  const [highlightBotId, setHighlightBotId] = useState<string | number | null>(null);
  const focusHandledRef = useRef<string | number | null>(null);
  // FAB "Buat Bot Baru" hanya muncul saat tombol atas (Tambah Bot)
  // tidak terlihat di layar, mis. setelah halaman discroll ke bawah.
  const topCreateButtonRef = useRef<HTMLButtonElement | null>(null);
  const [showCreateFab, setShowCreateFab] = useState(false);
  // Mode swap mobile: satu kartu bot penuh per layar, geser
  // kiri-kanan (scroll-snap). Desktop tetap daftar vertikal biasa.
  const swapRef = useRef<HTMLDivElement | null>(null);
  const [activeBotIndex, setActiveBotIndex] = useState(0);
  // Panah kiri/kanan tepi kartu (mobile): hanya tampil saat layar
  // disentuh, hilang sesaat setelah sentuhan dilepas.
  const [showSwapArrows, setShowSwapArrows] = useState(false);
  const swapArrowsTimerRef = useRef<number | null>(null);
  // Tinggi kartu aktif: panah diposisikan di tengah vertikalnya.
  const [swapCardHeight, setSwapCardHeight] = useState<number | null>(null);

  const revealSwapArrows = () => {
    if (swapArrowsTimerRef.current !== null) {
      window.clearTimeout(swapArrowsTimerRef.current);
      swapArrowsTimerRef.current = null;
    }
    setShowSwapArrows(true);
  };

  const scheduleHideSwapArrows = () => {
    if (swapArrowsTimerRef.current !== null) window.clearTimeout(swapArrowsTimerRef.current);
    swapArrowsTimerRef.current = window.setTimeout(() => {
      swapArrowsTimerRef.current = null;
      setShowSwapArrows(false);
    }, 1_500);
  };

  useEffect(
    () => () => {
      if (swapArrowsTimerRef.current !== null) window.clearTimeout(swapArrowsTimerRef.current);
    },
    [],
  );
  const hasData = Boolean(data);

  const scrollToBotIndex = (index: number, behavior: ScrollBehavior = "smooth") => {
    const track = swapRef.current;
    const slide = track?.children[index] as HTMLElement | undefined;
    if (!track || !slide) return;
    track.scrollTo({ left: slide.offsetLeft, behavior });
    setActiveBotIndex(index);
  };

  const onSwapScroll = () => {
    const track = swapRef.current;
    if (!track || track.children.length === 0) return;
    let nearest = 0;
    let nearestDistance = Number.POSITIVE_INFINITY;
    Array.from(track.children).forEach((child, index) => {
      const distance = Math.abs((child as HTMLElement).offsetLeft - track.scrollLeft);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = index;
      }
    });
    setActiveBotIndex((prev) => (prev === nearest ? prev : nearest));
  };

  // Indeks aktif tidak boleh melewati jumlah bot (mis. setelah hapus).
  useEffect(() => {
    const count = data?.bots.length ?? 0;
    if (count > 0 && activeBotIndex > count - 1) setActiveBotIndex(count - 1);
  }, [data, activeBotIndex]);

  // Ukur tinggi kartu aktif agar panah tepat di tengah vertikalnya.
  useEffect(() => {
    const slide = swapRef.current?.children[activeBotIndex] as HTMLElement | undefined;
    if (slide) setSwapCardHeight(slide.offsetHeight);
  }, [data, activeBotIndex]);

  useEffect(() => {
    const target = topCreateButtonRef.current;
    if (!target) return;
    if (typeof IntersectionObserver === "undefined") {
      setShowCreateFab(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setShowCreateFab(!entry.isIntersecting),
      { threshold: 0 },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasData]);

  // Form buat bot baru berupa modal, dibuka tombol atas maupun FAB.
  // Konfigurasi aset beranda dibaca ulang tiap modal dibuka, jadi
  // perubahan pilihan aset di beranda langsung berlaku di sini.
  const openCreateForm = () => {
    const nextPairs = pairsFromAssetConfig(readSelectedAssets(accountKey));
    setPairs(nextPairs);
    setPair((current) => (nextPairs.includes(current) ? current : nextPairs[0]));
    setShowForm(true);
  };

  useEffect(() => {
    if (focusBotId === null) {
      focusHandledRef.current = null;
      return;
    }
    // Sekali saja per penunjukan: polling 5 detik tidak boleh
    // menarik scroll/highlight berulang.
    if (focusHandledRef.current === focusBotId || !data) return;
    focusHandledRef.current = focusBotId;
    const focusIndex = data.bots.findIndex((b) => b.id === focusBotId);
    if (focusIndex >= 0) {
      setHighlightBotId(focusBotId);
      requestAnimationFrame(() => {
        if (window.matchMedia("(max-width: 640px)").matches && swapRef.current) {
          // Mobile mode swap: geser trek ke kartu bot itu, lalu
          // pastikan treknya terlihat di layar.
          scrollToBotIndex(focusIndex);
          swapRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
        } else {
          document
            .getElementById(`bot-card-${focusBotId}`)
            ?.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      });
    }
    onFocusConsumed?.();
  }, [focusBotId, data, onFocusConsumed]);

  useEffect(() => {
    if (highlightBotId === null) return;
    const timer = window.setTimeout(() => setHighlightBotId(null), 2_600);
    return () => window.clearTimeout(timer);
  }, [highlightBotId]);

  // form buat bot: daftar ticker/pair diambil dari konfigurasi aset
  // beranda (aset pilihan modal Pilih Aset, tersimpan per akun);
  // belum ada pilihan -> default aset populer.
  const [pairs, setPairs] = useState<string[]>(() =>
    pairsFromAssetConfig(readSelectedAssets(accountKey)),
  );
  const [pair, setPair] = useState(pairs[0]);
  const [strategy, setStrategy] = useState<Strategy>("scalping");
  const [capital, setCapital] = useState(1_000_000);
  const [risk, setRisk] = useState<Risk>("sedang");
  const [creating, setCreating] = useState(false);
  // Rekomendasi cerdas berbasis indikator untuk aset terpilih di modal.
  const [recommendation, setRecommendation] = useState<StrategyRecommendationData | null>(null);
  const [recommendationLoading, setRecommendationLoading] = useState(false);

  useEffect(() => {
    if (!showForm) return;
    let cancelled = false;
    setRecommendationLoading(true);
    setRecommendation(null);
    api
      .get<StrategyRecommendationData>(
        `/api/strategy-recommendation?pair=${encodeURIComponent(pair)}`,
      )
      .then((data) => {
        if (!cancelled) setRecommendation(data);
      })
      .catch(() => {
        if (!cancelled)
          setRecommendation({
            available: false,
            pair,
            message: "Rekomendasi belum bisa dimuat dari data pasar testnet.",
          });
      })
      .finally(() => {
        if (!cancelled) setRecommendationLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showForm, pair]);

  const applyRecommendation = () => {
    const rec = recommendation?.recommendation;
    if (!rec) return;
    setStrategy(rec.strategy);
    setRisk(rec.risk);
    setCapital(rec.capitalIdr);
  };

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
        // Bot baru di posisi pertama: mode swap mobile langsung
        // menunjukkannya.
        requestAnimationFrame(() => scrollToBotIndex(0));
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
          ref={topCreateButtonRef}
          type="button"
          className="btn btn-topup"
          onClick={openCreateForm}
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

      <div className="toast-stack">


        <Toast message={notice} tone="ok" onDismiss={() => setNotice(null)} />


        <Toast message={actionError} tone="err" onDismiss={() => setActionError(null)} />


      </div>

      {showForm && (
        <div className="asset-modal-backdrop" role="presentation" onClick={() => setShowForm(false)}>
        <div className="asset-modal create-bot-modal" role="dialog" aria-modal="true" aria-label="Buat bot baru" onClick={(e) => e.stopPropagation()}>
          <div className="section-head">
            <h2 className="card-title">Buat bot baru</h2>
            <button type="button" className="icon-btn" aria-label="Tutup" title="Tutup" onClick={() => setShowForm(false)}>
              <CloseIcon />
            </button>
          </div>
        <form
          id="buat-bot"
          className="form create-bot-form"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <section className="recommendation-box" aria-label="Rekomendasi strategi">
            <p className="recommendation-title">
              <TargetIcon /> Rekomendasi cerdas berbasis indikator
            </p>
            {recommendationLoading ? (
              <p className="muted">Menganalisis kondisi pasar {pair} dari data testnet…</p>
            ) : recommendation?.available && recommendation.recommendation ? (
              <>
                <p className="recommendation-main">
                  {strategyLabel[recommendation.recommendation.strategy]} · Risiko{" "}
                  {riskLabel[recommendation.recommendation.risk]} · Modal{" "}
                  {rp(recommendation.recommendation.capitalIdr)}
                </p>
                <ul className="recommendation-reasons">
                  {recommendation.recommendation.reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
                <button
                  type="button"
                  className="btn btn-topup recommendation-apply"
                  onClick={applyRecommendation}
                >
                  Pakai rekomendasi
                </button>
              </>
            ) : (
              <p className="muted">
                {recommendation?.message ?? "Data pasar testnet belum cukup untuk rekomendasi."}
              </p>
            )}
            <p className="muted recommendation-note">
              Analisis aturan/indikator dari data testnet 60 menit terakhir, bukan janji profit.
            </p>
          </section>
          <label className="field">
            <span>Pair</span>
            <select value={pair} onChange={(e) => setPair(e.target.value)}>
              {pairs.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
            <span className="muted small">Dari aset pilihan beranda</span>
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
            <MoneyInput value={capital} onChange={setCapital} placeholder="1.000.000" />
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
        </div>
        </div>
      )}

      {data.bots.length === 0 ? (
        <p className="card muted center">Belum ada bot. Tekan “Buat Bot Baru” untuk mulai.</p>
      ) : (
        <>
        <div
          className={`bot-swap-wrap${showSwapArrows ? " is-touching" : ""}`}
          onTouchStart={revealSwapArrows}
          onTouchEnd={scheduleHideSwapArrows}
          onTouchCancel={scheduleHideSwapArrows}
        >
        <div
          ref={swapRef}
          className="bot-swap"
          role="region"
          aria-roledescription="carousel"
          aria-label="Daftar bot"
          onScroll={onSwapScroll}
        >
          {data.bots.map((bot, index) => (
            <div
              key={bot.id}
              className="bot-swap-slide"
              role="group"
              aria-roledescription="slide"
              aria-label={`Bot ${index + 1} dari ${data.bots.length}: ${bot.pair}`}
            >
            <BotCard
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
                      <MoneyInput value={editCapital} onChange={setEditCapital} placeholder="1.000.000" />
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
              <BotActionChart key={`${bot.id}-${bot.pair}`} botId={bot.id} pair={bot.pair} botStatus={bot.status} emergencyStopped={bot.emergencyStopped} />
            </BotCard>
            </div>
          ))}
        </div>
        {data.bots.length > 1 && (
          <>
            <button
              type="button"
              className={`bot-swap-arrow bot-swap-arrow-prev${activeBotIndex <= 0 ? " is-end" : ""}`}
              style={swapCardHeight ? { top: swapCardHeight / 2 } : undefined}
              aria-label="Bot sebelumnya"
              title="Bot sebelumnya"
              disabled={activeBotIndex <= 0}
              onClick={() => scrollToBotIndex(activeBotIndex - 1)}
            >
              <ChevronLeftIcon />
            </button>
            <button
              type="button"
              className={`bot-swap-arrow bot-swap-arrow-next${activeBotIndex >= data.bots.length - 1 ? " is-end" : ""}`}
              style={swapCardHeight ? { top: swapCardHeight / 2 } : undefined}
              aria-label="Bot berikutnya"
              title="Bot berikutnya"
              disabled={activeBotIndex >= data.bots.length - 1}
              onClick={() => scrollToBotIndex(activeBotIndex + 1)}
            >
              <ChevronRightIcon />
            </button>
          </>
        )}
        </div>
        {data.bots.length > 1 && (
          <div className="bot-swap-dots" role="tablist" aria-label="Posisi bot">
            {data.bots.map((bot, index) => (
              <button
                key={bot.id}
                type="button"
                role="tab"
                aria-selected={activeBotIndex === index}
                aria-label={`Lihat bot ${index + 1}: ${bot.pair}`}
                className={`bot-swap-dot${activeBotIndex === index ? " is-active" : ""}`}
                onClick={() => scrollToBotIndex(index)}
              >
                <span aria-hidden />
              </button>
            ))}
          </div>
        )}
        </>
      )}
      {showCreateFab && !showForm && (
        <button
          type="button"
          className="btn btn-create-bot fab-create-bot"
          aria-label="Buat Bot Baru"
          title="Buat Bot Baru"
          onClick={openCreateForm}
        >
          <PlusIcon className="fab-plus-icon" />
        </button>
      )}
    </div>
  );
}
