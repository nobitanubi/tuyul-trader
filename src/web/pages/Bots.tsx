import { useEffect, useId, useRef, useState } from "react";
import { api } from "../api";
import type { Bot, BotsData, Risk, Strategy, StrategyRecommendationData } from "../types";
import { balanceToneClass, num, pct, pctPlain, rp, rpSigned, riskLabel, strategyLabel } from "../format";
import { BotCard, ErrorBox, Loading, Toast, useLivePolling, useToast, useLoad } from "../components/ui";
import { BotActionChart } from "../components/BotActionChart";
import Backtest from "./Backtest";
import { MoneyInput } from "../components/MoneyInput";
import { ConfirmDialog, CustomCheckbox, CustomSelect, NumberField, SearchField } from "../components/controls";
import { strategyExitLevels } from "../../shared/strategy";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, InfoIcon, LockIcon, PieIcon, PlayIcon, PlusIcon, SlidersIcon, StopIcon, TargetIcon, TrendDownIcon, TrendUpIcon } from "../components/icons";
import { QuotaSplit } from "../components/entitlement";
import { pairsFromAssetConfig, readSelectedAssets } from "../asset-config";



/**
 * Rekomendasi cerdas berbasis indikator aset (aturan/indikator dari
 * data testnet, BUKAN AI eksternal dan bukan janji profit). Dipakai
 * sama di modal buat bot dan modal Atur & Detail bot yang sudah ada.
 */
function RecommendationBox({
  pair,
  loading,
  data,
  onApply,
}: {
  pair: string;
  loading: boolean;
  data: StrategyRecommendationData | null;
  onApply: () => void;
}) {
  return (
    <section className="recommendation-box" aria-label="Rekomendasi strategi">
      <p className="recommendation-title">
        <TargetIcon /> Rekomendasi cerdas berbasis indikator
      </p>
      {loading ? (
        <p className="muted">Menganalisis kondisi pasar {pair} dari data testnet…</p>
      ) : data?.available && data.recommendation ? (
        <>
          <p className="recommendation-main">
            {strategyLabel[data.recommendation.strategy]} · Risiko{" "}
            {riskLabel[data.recommendation.risk]} · Modal{" "}
            {rp(data.recommendation.capitalIdr)}
          </p>
          <ul className="recommendation-reasons">
            {data.recommendation.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          <button type="button" className="btn btn-topup recommendation-apply" onClick={onApply}>
            Pakai rekomendasi
          </button>
        </>
      ) : (
        <p className="muted">
          {data?.message ?? "Data pasar testnet belum cukup untuk rekomendasi."}
        </p>
      )}
      <p className="muted recommendation-note">
        Analisis aturan/indikator dari data testnet 60 menit terakhir, bukan AI
        eksternal dan bukan janji profit.
      </p>
    </section>
  );
}

/**
 * Judul Strategi + akordeon Rekomendasi/Pelajari. Dipakai sama di
 * paling atas modal buat bot dan modal Atur & Detail. Rekomendasi
 * berisi narasi rekomendasi yang sudah ada; Pelajari menjelaskan
 * strategi + risiko sesuai perilaku nyata mesin bot.
 */
function StrategySection({
  pair,
  loading,
  data,
  onApply,
}: {
  pair: string;
  loading: boolean;
  data: StrategyRecommendationData | null;
  onApply: () => void;
}) {
  const [openPanels, setOpenPanels] = useState<ReadonlySet<"rekomendasi" | "pelajari">>(
    () => new Set(),
  );
  const baseId = useId().replace(/:/g, "");
  const toggle = (panel: "rekomendasi" | "pelajari") =>
    setOpenPanels((current) => {
      const next = new Set(current);
      if (next.has(panel)) next.delete(panel);
      else next.add(panel);
      return next;
    });
  return (
    <section className="strategy-guide" aria-label="Strategi">
      <h3 className="strategy-guide-title">Strategi</h3>
      <div className="strategy-accordion" role="group" aria-label="Rekomendasi dan pelajari strategi">
        <button
          type="button"
          className={`strategy-accordion-btn${openPanels.has("rekomendasi") ? " is-open" : ""}`}
          aria-expanded={openPanels.has("rekomendasi")}
          aria-controls={`${baseId}-rekomendasi`}
          onClick={() => toggle("rekomendasi")}
        >
          <TargetIcon /> Rekomendasi
          <ChevronRightIcon className="strategy-accordion-chevron" />
        </button>
        <button
          type="button"
          className={`strategy-accordion-btn${openPanels.has("pelajari") ? " is-open" : ""}`}
          aria-expanded={openPanels.has("pelajari")}
          aria-controls={`${baseId}-pelajari`}
          onClick={() => toggle("pelajari")}
        >
          <InfoIcon /> Pelajari
          <ChevronRightIcon className="strategy-accordion-chevron" />
        </button>
      </div>
      {openPanels.has("rekomendasi") && (
        <div id={`${baseId}-rekomendasi`} className="strategy-accordion-panel">
          <RecommendationBox pair={pair} loading={loading} data={data} onApply={onApply} />
        </div>
      )}
      {openPanels.has("pelajari") && (
        <div id={`${baseId}-pelajari`} className="strategy-accordion-panel strategy-learn">
          <div className="strategy-learn-item">
            <h4>Scalping</h4>
            <p>
              Mengikuti tren yang terkonfirmasi indikator (SMA, RSI, momentum,
              volatilitas): tren naik membuka Long, tren turun membuka Short
              paper. Cocok saat pasar bergerak searah; target dasar profit
              0,6% dan stop-loss 0,3%, disesuaikan volatilitas aset dan risiko,
              dengan kunci profit bertahap serta jeda antartransaksi.
            </p>
          </div>
          <div className="strategy-learn-item">
            <h4>Grid</h4>
            <p>
              Memanfaatkan harga yang bergerak menyamping dalam rentang:
              membuka Long di bawah harga tengah saat penurunan berhenti, atau
              Short paper di atas harga tengah saat kenaikan berhenti. Cocok
              untuk pasar sideways; target dasar profit 0,9% dan stop-loss
              0,45%, disesuaikan volatilitas aset dan risiko. Risikonya harga
              menembus rentang dan terus bergerak melawan posisi.
            </p>
          </div>
          <div className="strategy-learn-item">
            <h4>DCA</h4>
            <p>
              Akumulasi Long bertahap mengikuti jadwal, dengan ukuran lebih
              besar saat harga turun di bawah rata-rata. Cocok untuk rencana
              lebih panjang atau pasar sangat volatil, bukan mengejar gerakan
              cepat; target dasar profit 10% dan stop-loss 8%, diskalakan oleh
              risiko. Modal bisa tertahan lebih lama dan pembelian bertahap
              tidak menjamin harga akan pulih.
            </p>
          </div>
          <div className="strategy-learn-item strategy-risk-learn">
            <h4>Jenis risiko</h4>
            <ul>
              <li><strong>Rendah:</strong> target dan stop-loss lebih rapat, batas penurunan Profit/Loss bot sebelum berhenti membuka posisi baru lebih ketat (bawaan risiko 5%). Gerakan hasil lebih kecil, tetapi posisi bisa tertutup lebih cepat oleh ayunan harga.</li>
              <li><strong>Sedang:</strong> pengaturan dasar yang seimbang, dengan batas penurunan bawaan risiko 10%.</li>
              <li><strong>Tinggi:</strong> target dan stop-loss lebih lebar, batas penurunan bawaan risiko 20%. Ruang gerak lebih besar, tetapi kerugian berjalan juga bisa jauh lebih besar.</li>
            </ul>
            <p>Angka target/stop-loss di atas adalah dasar sebelum penyesuaian volatilitas aset dan risiko; bukan janji profit. TP/SL tiap bot diatur di Atur &amp; Detail bot itu, bukan pengaturan global Profil.</p>
          </div>
        </div>
      )}
    </section>
  );
}

export default function Bots({
  accountKey,
  focusBotId = null,
  onFocusConsumed,
  killSwitch,
  onKillSwitchChange,
}: {
  /** Akun aktif: kunci konfigurasi aset beranda (modal Pilih Aset). */
  accountKey: string;
  /** Bot yang ditunjuk dari kartu beranda: scroll + sorot sesaat. */
  focusBotId?: string | number | null;
  onFocusConsumed?: () => void;
  /** Stop darurat global (kill switch) semua bot akun; null = belum terbaca. */
  killSwitch: boolean | null;
  onKillSwitchChange: (enabled: boolean) => void;
}) {
  const { data, setData, error, loading, reload } = useLoad<BotsData>(() =>
    api.get("/api/bots"),
  );
  // Angka bot (Profit/Loss, status, ringkasan) mengikuti pergerakan realtime.
  useLivePolling(reload, 1_000);
  const [busy, setBusy] = useState<string | number | null>(null);
  const [notice, setNotice] = useToast();
  const [actionError, setActionError] = useToast();
  const [showForm, setShowForm] = useState(false);
  // Modal peringatan stop darurat: bot yang sedang dimintai pilihan
  // lanjut stop (tutup posisi) atau batal. Datanya diambil dari
  // polling realtime, jadi status transaksi ikut bergerak.
  const [emergencyBotId, setEmergencyBotId] = useState<string | number | null>(null);
  const [pendingDeleteBot, setPendingDeleteBot] = useState<Bot | null>(null);
  const [botQuery, setBotQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("semua");
  const [strategyFilter, setStrategyFilter] = useState("semua");
  const [botSort, setBotSort] = useState("terbaru");
  const [showBotFilter, setShowBotFilter] = useState(false);
  const [selectedBotIds, setSelectedBotIds] = useState<(string | number)[]>([]);
  const [confirmBulkStop, setConfirmBulkStop] = useState(false);
  const [confirmKillSwitch, setConfirmKillSwitch] = useState(false);
  const [killBusy, setKillBusy] = useState(false);
  const [showBacktestPage, setShowBacktestPage] = useState(false);
  // Satu blok gabungan pengaturan + detail per bot.
  const [openPanel, setOpenPanel] = useState<string | number | null>(null);
  // Sorotan sesaat untuk bot yang ditunjuk dari beranda.
  const [highlightBotId, setHighlightBotId] = useState<string | number | null>(null);
  const focusHandledRef = useRef<string | number | null>(null);
  // Tambah Bot hanya lewat FAB 64x64 yang selalu tersedia di halaman
  // Bot (sembunyi hanya saat modal terbuka).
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

  // Form buat bot baru berupa modal, dibuka FAB Tambah Bot.
  // Konfigurasi aset beranda dibaca ulang tiap modal dibuka, jadi
  // perubahan pilihan aset di beranda langsung berlaku di sini.
  // Tombol global = kill switch yang sama seperti dulu di Profil.
  // Saat bot aktif labelnya "Stop Semua Bot" dan wajib konfirmasi;
  // saat berhenti labelnya "Jalankan Semua Bot" dan langsung jalan lagi.
  const performKillSwitch = async (next: boolean) => {
    setKillBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await api.post<{ killSwitch: boolean }>("/api/kill-switch", { enabled: next });
      onKillSwitchChange(res.killSwitch);
      setNotice(
        res.killSwitch
          ? "Stop global aktif: tick berikutnya tidak mengambil keputusan trading baru. Tekan Jalankan Semua Bot untuk mengizinkannya lagi."
          : "Stop global dimatikan. Tick berikutnya kembali mengikuti status dan aturan tiap bot.",
      );
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal mengubah status semua bot.");
    } finally {
      setKillBusy(false);
    }
  };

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
    const focusIndex = data.bots.findIndex((b) => String(b.id) === String(focusBotId));
    if (focusIndex >= 0) {
      setHighlightBotId(data.bots[focusIndex].id);
      requestAnimationFrame(() => {
        if (window.matchMedia("(max-width: 640px)").matches && swapRef.current) {
          // Mobile mode swap: geser trek ke kartu bot itu, lalu
          // pastikan treknya terlihat di layar.
          scrollToBotIndex(focusIndex);
          swapRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
        } else {
          document
            .getElementById(`bot-card-${data.bots[focusIndex].id}`)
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
  const [editTakeProfit, setEditTakeProfit] = useState("");
  const [editStopLoss, setEditStopLoss] = useState("");
  // Rekomendasi cerdas yang sama untuk aset bot di modal Atur & Detail.
  const [editRecommendation, setEditRecommendation] = useState<StrategyRecommendationData | null>(null);
  const [editRecommendationLoading, setEditRecommendationLoading] = useState(false);
  const openBotPair = data?.bots.find((b) => b.id === openPanel)?.pair ?? null;

  useEffect(() => {
    if (openPanel === null || !openBotPair) return;
    let cancelled = false;
    setEditRecommendationLoading(true);
    setEditRecommendation(null);
    api
      .get<StrategyRecommendationData>(
        `/api/strategy-recommendation?pair=${encodeURIComponent(openBotPair)}`,
      )
      .then((recData) => {
        if (!cancelled) setEditRecommendation(recData);
      })
      .catch(() => {
        if (!cancelled)
          setEditRecommendation({
            available: false,
            pair: openBotPair,
            message: "Rekomendasi belum bisa dimuat dari data pasar testnet.",
          });
      })
      .finally(() => {
        if (!cancelled) setEditRecommendationLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [openPanel, openBotPair]);

  // Pakai rekomendasi hanya mengisi form; tersimpan setelah Simpan.
  const applyEditRecommendation = () => {
    const rec = editRecommendation?.recommendation;
    if (!rec) return;
    setEditStrategy(rec.strategy);
    setEditRisk(rec.risk);
    setEditCapital(rec.capitalIdr);
    const openBot = data?.bots.find((b) => b.id === openPanel);
    const auto = strategyExitLevels(rec.strategy, rec.risk, openBot?.assetProfile?.volatilityPct ?? null);
    setEditTakeProfit(String(auto.takeProfitPct));
    setEditStopLoss(String(auto.stopLossPct));
  };

  // Selalu dari state terakhir (functional) supaya angka kartu —
  // termasuk modal — langsung sinkron dengan respons server terbaru.
  function applyBots(next: Bot[] | ((prev: Bot[]) => Bot[])) {
    setData((prev) => {
      const bots = typeof next === "function" ? next(prev?.bots ?? []) : next;
      return {
        bots,
        summary: {
          ...(prev?.summary ?? {}),
          total: bots.length,
          active: bots.filter((b) => b.status === "aktif" && !b.emergencyStopped && !b.closeOnTarget).length,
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

  // Stop darurat TIDAK langsung jalan: buka modal peringatan berisi
  // status realtime transaksi berjalan, user memilih batal (ikon),
  // tutup saat target TP/SL, atau tutup sekarang.
  const askEmergencyStop = (bot: Bot) => setEmergencyBotId(bot.id);
  const emergencyBot = data?.bots.find((b) => b.id === emergencyBotId) ?? null;

  const confirmEmergencyStop = (bot: Bot, mode: "now" | "target") =>
    run(async () => {
      setBusy(bot.id);
      try {
        const { bot: updated, emergencyClose, closeOnTarget } = await api.post<{
          bot: Bot;
          emergencyClose: { realizedPnlIdr: number } | null;
          closeOnTarget: { takeProfitPct: number; stopLossPct: number } | null;
        }>(`/api/bots/${bot.id}/emergency-stop`, { mode });
        replaceBot(updated);
        setEmergencyBotId(null);
        setNotice(
          closeOnTarget
            ? `Bot ${updated.pair} tidak membuka posisi baru. Posisi ditutup saat TP +${closeOnTarget.takeProfitPct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}% atau SL -${closeOnTarget.stopLossPct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}%, lalu bot terkunci.`
            : emergencyClose
              ? `Bot ${updated.pair} stop darurat: posisi ditutup (${rpSigned(emergencyClose.realizedPnlIdr)}) dan bot terkunci.`
              : `Bot ${updated.pair} kena stop darurat dan terkunci.`,
        );
      } finally {
        setBusy(null);
      }
    });

  const botAction = (bot: Bot, action: "reactivate") =>
    run(async () => {
      setBusy(bot.id);
      try {
        const { bot: updated } = await api.post<{ bot: Bot }>(
          `/api/bots/${bot.id}/${action}`,
        );
        replaceBot(updated);
        setNotice(`Bot ${updated.pair} diaktifkan lagi.`);
      } finally {
        setBusy(null);
      }
    });


  const closePartial = (bot: Bot, pctClose: number) => run(async () => {
    setBusy(bot.id);
    try {
      const { bot: updated, closedPosition } = await api.post<{ bot: Bot; closedPosition: { realizedPnlIdr: number } | null }>(
        `/api/bots/${bot.id}/close-position`, { pct: pctClose });
      replaceBot(updated);
      setNotice(`Posisi ${updated.pair} ditutup ${pctClose}%${closedPosition ? ` (${rpSigned(closedPosition.realizedPnlIdr)})` : ""}. Bot tidak terkunci.`);
    } finally { setBusy(null); }
  });

  const bulkAction = (action: "pause" | "resume" | "stop") => run(async () => {
    const ids = selectedBotIds.map(Number).filter(Number.isInteger);
    if (!ids.length) return;
    const { results, bots } = await api.post<{ results: { id: number; ok: boolean; error?: string }[]; bots: Bot[] }>(
      "/api/bots/bulk", { action, ids });
    applyBots(bots);
    const ok = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    setSelectedBotIds([]);
    setNotice(`${ok} bot berhasil ${action === "pause" ? "dijeda" : action === "resume" ? "dilanjutkan" : "dihentikan darurat"}.`);
    if (failed.length) setActionError(`${failed.length} bot gagal: ${failed.map((r) => r.error).filter(Boolean).join(" ")}`);
    void reload();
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
          environment: "testnet",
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
      const takeProfitPct = Number(editTakeProfit.replace(",", "."));
      const stopLossPct = Number(editStopLoss.replace(",", "."));
      if (!Number.isFinite(takeProfitPct) || takeProfitPct < 0.01 || takeProfitPct > 100)
        throw new Error("Take Profit (TP) harus antara 0,01–100%.");
      if (!Number.isFinite(stopLossPct) || stopLossPct < 0.01 || stopLossPct > 100)
        throw new Error("Stop Loss (SL) harus antara 0,01–100%.");
      if (!(takeProfitPct > stopLossPct))
        throw new Error("Take Profit (TP) harus lebih besar dari Stop Loss (SL).");
      setBusy(bot.id);
      try {
        const { bot: updated } = await api.patch<{ bot: Bot }>(`/api/bots/${bot.id}`, {
          capitalIdr: Math.round(editCapital),
          risk: editRisk,
          strategy: editStrategy,
          takeProfitPct,
          stopLossPct,
        });
        replaceBot(updated);
        // Form + detail langsung memakai nilai tersimpan dari server
        // (modal persis sama di kartu, detail, dan form).
        setEditCapital(updated.capitalIdr);
        setEditRisk(updated.risk);
        setEditStrategy(updated.strategy);
        setEditTakeProfit(String(updated.takeProfitPct));
        setEditStopLoss(String(updated.stopLossPct));
        setNotice(`Pengaturan bot ${updated.pair} disimpan. Modal ${rp(updated.capitalIdr)}.`);
        setOpenPanel(null);
      } finally {
        setBusy(null);
      }
    });

  const remove = (bot: Bot) => setPendingDeleteBot(bot);
  const confirmRemove = (bot: Bot) => {
    setPendingDeleteBot(null);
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

  if (showBacktestPage) return <Backtest onBack={() => { setShowBacktestPage(false); window.scrollTo({ top: 0, left: 0, behavior: "auto" }); }} />;
  if (loading && !data) return <Loading label="Memuat daftar bot…" />;
  if (error && !data) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return null;
  const visibleBots = data.bots
    .filter((bot) => !botQuery.trim() || bot.pair.toLowerCase().includes(botQuery.trim().toLowerCase()) || bot.strategy.includes(botQuery.trim().toLowerCase()))
    .filter((bot) => statusFilter === "semua" || (statusFilter === "aktif" ? bot.status === "aktif" && !bot.emergencyStopped && !bot.closeOnTarget : statusFilter === "jeda" ? bot.status === "jeda" && !bot.emergencyStopped : statusFilter === "terbuka" ? Boolean(bot.openPosition) : bot.emergencyStopped || Boolean(bot.closeOnTarget)))
    .filter((bot) => strategyFilter === "semua" || bot.strategy === strategyFilter)
    .slice()
    .sort((a, b) => botSort === "pair" ? a.pair.localeCompare(b.pair) : botSort === "profit" ? b.pnlIdr - a.pnlIdr : botSort === "modal" ? b.capitalIdr - a.capitalIdr : Number(b.id) - Number(a.id));
  const openBots = data.bots.filter((bot) => bot.openPosition);
  const entitlement = data.summary.entitlement ?? data.entitlement ?? null;
  const liveLockReason = entitlement?.live.reason?.trim()
    || "Live global masih terkunci, jadi bot Live belum bisa dibuat.";

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title-big">Bot Saya</h1>
        <div className="bots-head-actions">
          <button type="button" className="btn btn-ghost btn-backtest-open" onClick={() => { setShowBacktestPage(true); window.scrollTo({ top: 0, left: 0, behavior: "auto" }); }}>
            Uji strategi
          </button>
          <button
            type="button"
            className={`btn btn-stop-all${killSwitch ? " is-stopped" : " is-running"}`}
            aria-pressed={killSwitch ?? undefined}
            aria-label={
              killSwitch === null
                ? "Status semua bot belum terbaca"
                : killSwitch
                  ? "Jalankan Semua Bot, stop global aktif"
                  : "Stop Semua Bot, stop global tidak aktif"
            }
            disabled={killBusy || killSwitch === null}
            onClick={() => {
              if (killSwitch) void performKillSwitch(false);
              else setConfirmKillSwitch(true);
            }}
          >
            {killSwitch ? <PlayIcon className="inline-icon" /> : <StopIcon className="inline-icon" />}
            {killSwitch ? "Jalankan Semua Bot" : "Stop Semua Bot"}
          </button>
        </div>
      </div>

      <section className="card" aria-label="Ringkasan bot">
        <dl className="kv-grid kv-grid-3">
          <div className="kv">
            <dt>Total Bot</dt>
            <dd className="kpi-value">{num(data.summary.total)}</dd>
          </div>
          <div className="kv">
            <dt>Aktif</dt>
            <dd className="kpi-value pos">{num(killSwitch ? 0 : data.summary.active)}</dd>
          </div>
          <div className="kv">
            <dt>Total Profit/Loss</dt>
            <dd className={`kpi-value ${data.summary.totalPnlIdr >= 0 ? "pos" : "neg"}`}>
              {rpSigned(data.summary.totalPnlIdr)}
            </dd>
          </div>
        </dl>
      </section>


      <section className="card capital-card" aria-label="Modal terpakai dan posisi terbuka">
        <div className="capital-head">
          <span className="capital-head-icon" aria-hidden><PieIcon /></span>
          <h2 className="card-title">Modal Terpakai &amp; Posisi Terbuka</h2>
          <span className="capital-open-count">{num(openBots.length)} posisi</span>
        </div>
        <dl className="kv-grid kv-grid-3 capital-summary">
          <div className="kv"><dt>Saldo hasil transaksi</dt><dd>{data.summary.accountEquityIdr == null ? "—" : rp(data.summary.accountEquityIdr)}</dd></div>
          <div className="kv"><dt>Modal dipakai bot</dt><dd>{data.summary.reservedCapitalIdr == null ? "—" : rp(data.summary.reservedCapitalIdr)}</dd></div>
          <div className="kv"><dt>Sisa modal tersedia</dt><dd className={(data.summary.availableCapitalIdr ?? 0) < 0 ? "neg" : "pos"}>{data.summary.availableCapitalIdr == null ? "—" : rp(data.summary.availableCapitalIdr)}</dd></div>
        </dl>
        {data.summary.accountEquityIdr != null && data.summary.accountEquityIdr > 0 && data.summary.reservedCapitalIdr != null && (() => {
          const usedPct = Math.min(100, Math.max(0, (data.summary.reservedCapitalIdr / data.summary.accountEquityIdr) * 100));
          return (
            <div className="capital-progress-wrap">
              <div className="capital-progress" role="progressbar" aria-label="Persentase modal terpakai" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(usedPct)}>
                <span style={{ width: `${usedPct}%` }} />
              </div>
              <span className="capital-progress-label">{pctPlain(usedPct)} modal terpakai</span>
            </div>
          );
        })()}
        {entitlement ? (
          <>
            <p className="muted small">Paket {entitlement.tier.label} · kuota bot terpisah per environment:</p>
            <QuotaSplit entitlement={entitlement} compact />
            {entitlement.live.globalLocked && (
              <p className="locked-reason small"><LockIcon className="inline-icon" /> {liveLockReason}</p>
            )}
          </>
        ) : data.summary.tier && <p className="muted small">Paket {data.summary.tier.label}: {num(data.summary.tier.usedBots)}/{num(data.summary.tier.maxBots)} bot terpakai.</p>}
        {openBots.length === 0 ? <p className="muted small">Tidak ada posisi terbuka.</p> : (
          <ul className="open-position-list">{openBots.map((bot) => (
            <li key={bot.id} className={`open-position-row ${bot.openPosition?.direction === "long" ? "is-long" : "is-short"}`}>
              <span className="open-position-main">
                <span className="pair-name">{bot.pair} <span className={`badge ${bot.openPosition?.direction === "long" ? "badge-green" : "badge-red"}`}>{bot.openPosition?.direction === "long" ? "Long" : "Short"}</span></span>
                <span className="open-position-prices">
                  <span><small>Masuk</small>{rp(bot.openPosition?.entryPriceIdr ?? 0)}</span>
                  <span><small>Kini</small>{bot.openPosition?.currentPriceIdr == null ? "—" : rp(bot.openPosition.currentPriceIdr)}</span>
                </span>
              </span>
              <strong className={`open-position-pnl ${(bot.openPosition?.unrealizedPnlIdr ?? 0) >= 0 ? "pos" : "neg"}`}>
                {bot.openPosition?.unrealizedPnlIdr == null ? "—" : <>{bot.openPosition.unrealizedPnlIdr >= 0 ? <TrendUpIcon className="inline-icon" /> : <TrendDownIcon className="inline-icon" />} {rpSigned(bot.openPosition.unrealizedPnlIdr)}</>}
              </strong>
            </li>
          ))}</ul>
        )}
      </section>

      <section className="card" aria-label="Cari filter sortir bot">
        <div className="bot-search-row">
          <label className="field bot-search-field"><span>Cari bot</span><SearchField ariaLabel="Cari bot" placeholder="Cari pair/strategi, mis. BTC" value={botQuery} onChange={setBotQuery} /></label>
          <button
            type="button"
            className={`icon-btn bot-filter-btn${showBotFilter ? " is-open icon-btn-on" : ""}${statusFilter !== "semua" || strategyFilter !== "semua" || botSort !== "terbaru" ? " has-active" : ""}`}
            aria-label="Filter bot"
            aria-expanded={showBotFilter}
            aria-controls="bot-filter-accordion"
            onClick={() => setShowBotFilter((v) => !v)}
          >
            <SlidersIcon />
          </button>
        </div>
        {showBotFilter && (
          <div id="bot-filter-accordion" className="form bot-filter-accordion">
            <label className="field"><span>Status</span><CustomSelect ariaLabel="Filter status bot" value={statusFilter} onChange={setStatusFilter} options={[{value:"semua",label:"Semua status"},{value:"aktif",label:"Aktif"},{value:"jeda",label:"Jeda"},{value:"terbuka",label:"Posisi terbuka"},{value:"stop",label:"Stop/target"}]} /></label>
            <label className="field"><span>Strategi</span><CustomSelect ariaLabel="Filter strategi bot" value={strategyFilter} onChange={setStrategyFilter} options={[{value:"semua",label:"Semua strategi"},{value:"scalping",label:"Scalping"},{value:"dca",label:"DCA"},{value:"grid",label:"Grid"}]} /></label>
            <label className="field"><span>Sortir</span><CustomSelect ariaLabel="Sortir bot" value={botSort} onChange={setBotSort} options={[{value:"terbaru",label:"Terbaru"},{value:"pair",label:"Pair A-Z"},{value:"profit",label:"Profit/Loss terbesar"},{value:"modal",label:"Modal terbesar"}]} /></label>
          </div>
        )}
        <p className="muted small">Menampilkan {num(visibleBots.length)} dari {num(data.bots.length)} bot. Centang kartu untuk aksi massal.</p>
        {selectedBotIds.length > 0 && (
          <div className="btn-row" role="group" aria-label="Aksi massal bot terpilih">
            <strong>{num(selectedBotIds.length)} dipilih</strong>
            <button type="button" className="btn btn-ghost" disabled={killSwitch === true} onClick={() => void bulkAction("pause")}>Pause massal</button>
            <button type="button" className="btn btn-ghost" disabled={killSwitch === true} onClick={() => void bulkAction("resume")}>Lanjut massal</button>
            <button type="button" className="btn btn-danger-ghost" onClick={() => setConfirmBulkStop(true)}>Stop massal</button>
            <button type="button" className="btn btn-ghost" onClick={() => setSelectedBotIds([])}>Batal pilih</button>
          </div>
        )}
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
            <button type="button" className="icon-btn" aria-label="Tutup" onClick={() => setShowForm(false)}>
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
          <p className="notice" role="status">Bukti edge belum terbukti/gagal hanya peringatan untuk bot paper/testnet; bot tetap boleh dibuat dan dijalankan. Live tetap terkunci.</p>
          <StrategySection
            pair={pair}
            loading={recommendationLoading}
            data={recommendation}
            onApply={applyRecommendation}
          />
          <fieldset className="field environment-field">
            <legend>Environment bot</legend>
            <div className="environment-options" role="radiogroup" aria-label="Environment bot">
              <button
                type="button"
                role="radio"
                aria-checked="true"
                className="environment-option is-selected"
              >
                <CheckIcon className="inline-icon" />
                <span>
                  <strong>Testnet</strong>
                  <small>Dana uji, aktif untuk bot baru</small>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked="false"
                aria-disabled="true"
                aria-describedby="bot-live-lock-reason"
                className="environment-option is-locked"
                disabled
              >
                <LockIcon className="inline-icon" />
                <span>
                  <strong>Live</strong>
                  <small>Uang asli, terkunci</small>
                </span>
              </button>
            </div>
            <p id="bot-live-lock-reason" className="locked-reason small">
              <LockIcon className="inline-icon" /> {liveLockReason}
            </p>
          </fieldset>
          <label className="field">
            <span>Pair</span>
            <CustomSelect
              ariaLabel="Pair"
              value={pair}
              options={pairs.map((p) => ({ value: p, label: p }))}
              onChange={setPair}
            />
            <span className="muted small">Dari aset pilihan beranda</span>
          </label>
          <label className="field">
            <span>Strategi</span>
            <CustomSelect
              ariaLabel="Strategi"
              value={strategy}
              options={[
                { value: "scalping", label: "Scalping" },
                { value: "dca", label: "DCA" },
                { value: "grid", label: "Grid" },
              ]}
              onChange={setStrategy}
            />
          </label>
          <label className="field">
            <span>Modal (Rp)</span>
            <MoneyInput value={capital} onChange={setCapital} placeholder="1.000.000" />
          </label>
          <label className="field">
            <span>Risiko</span>
            <CustomSelect
              ariaLabel="Risiko"
              value={risk}
              options={[
                { value: "rendah", label: "Rendah" },
                { value: "sedang", label: "Sedang" },
                { value: "tinggi", label: "Tinggi" },
              ]}
              onChange={setRisk}
            />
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
      ) : visibleBots.length === 0 ? (
        <p className="card muted center">Tidak ada bot cocok dengan cari/filter ini.</p>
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
          {visibleBots.map((bot, index) => (
            <div
              key={bot.id}
              className="bot-swap-slide"
              role="group"
              aria-roledescription="slide"
              aria-label={`Bot ${index + 1} dari ${visibleBots.length}: ${bot.pair}`}
            >
            <label className="muted small"><CustomCheckbox ariaLabel={`Pilih bot ${bot.pair} untuk aksi massal`} checked={selectedBotIds.includes(bot.id)} onChange={(checked) => setSelectedBotIds((prev) => checked ? [...prev, bot.id] : prev.filter((id) => id !== bot.id))} /> Pilih untuk aksi massal</label>
            {bot.edge && bot.edge.status !== "terbukti" && <p className="notice err" role="status">Bukti edge {bot.edge.status.replaceAll("_", " ")}: {bot.edge.reasons[0]} Bot paper/testnet tetap boleh jalan.</p>}
            <BotCard
              bot={bot}
              highlighted={highlightBotId === bot.id}
              globalStopped={killSwitch === true}
              busy={busy === bot.id}
              panelOpen={openPanel === bot.id}
              onOpenPanel={(b) => {
                setOpenPanel(b.id);
                setEditCapital(b.capitalIdr);
                setEditRisk(b.risk);
                setEditStrategy(b.strategy);
                setEditTakeProfit(String(b.takeProfitPct ?? b.assetProfile?.takeProfitPct ?? ""));
                setEditStopLoss(String(b.stopLossPct ?? b.assetProfile?.stopLossPct ?? ""));
              }}
              onToggle={(b) => void toggle(b)}
              onEmergencyStop={askEmergencyStop}
              onReactivate={(b) => void botAction(b, "reactivate")}
              panel={openPanel === bot.id ? (
                <div className="asset-modal-backdrop" role="presentation" onClick={() => setOpenPanel(null)}>
                <div className="asset-modal bot-detail-modal" role="dialog" aria-modal="true" aria-label={`Atur dan detail bot ${bot.pair}`} onClick={(e) => e.stopPropagation()}>
                  <div className="section-head">
                    <h2 className="card-title">Atur &amp; Detail · {bot.pair}</h2>
                    <button type="button" className="icon-btn" aria-label="Tutup" onClick={() => setOpenPanel(null)}>
                      <CloseIcon />
                    </button>
                  </div>
                <div className="bot-panel">
                  {bot.openPosition && (
                    <section className="manual-close-card" aria-labelledby={`manual-close-title-${bot.id}`}>
                      <div className="manual-close-head">
                        <h3 id={`manual-close-title-${bot.id}`}>Tutup Posisi Manual</h3>
                        <span>Posisi {bot.openPosition.direction} terbuka</span>
                      </div>
                      <p className="manual-close-status">
                        Profit/Loss berjalan{" "}
                        <span className={bot.openPosition.unrealizedPnlIdr == null || bot.openPosition.unrealizedPnlIdr === 0 ? "muted" : bot.openPosition.unrealizedPnlIdr > 0 ? "pos" : "neg"}>
                          {bot.openPosition.unrealizedPnlIdr == null ? "—" : rpSigned(bot.openPosition.unrealizedPnlIdr)}
                        </span>
                      </p>
                      <p className="muted small">Pilih persentase posisi yang ingin ditutup sekarang. Tutup sebagian tidak mengunci bot.</p>
                      <div className="manual-close-actions" role="group" aria-label="Pilih persentase tutup posisi manual">
                        {[25, 50, 100].map((pctClose) => (
                          <button
                            key={pctClose}
                            type="button"
                            className={`btn manual-close-btn${pctClose === 100 ? " manual-close-btn-full" : ""}`}
                            disabled={busy === bot.id || bot.openPosition?.currentPriceIdr == null}
                            onClick={() => void closePartial(bot, pctClose)}
                          >
                            <CloseIcon />
                            <span>Tutup {pctClose}% posisi</span>
                          </button>
                        ))}
                      </div>
                    </section>
                  )}
                  <form
                    className="form edit-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void saveEdit(bot);
                    }}
                  >
                    <StrategySection
                      pair={bot.pair}
                      loading={editRecommendationLoading}
                      data={editRecommendation}
                      onApply={applyEditRecommendation}
                    />
                    <label className="field">
                      <span>Modal (Rp)</span>
                      <MoneyInput value={editCapital} onChange={setEditCapital} placeholder="1.000.000" />
                    </label>
                    <label className="field">
                      <span>Strategi</span>
                      <CustomSelect
                        ariaLabel="Strategi"
                        value={editStrategy}
                        options={[
                          { value: "scalping", label: "Scalping" },
                          { value: "dca", label: "DCA" },
                          { value: "grid", label: "Grid" },
                        ]}
                        onChange={setEditStrategy}
                      />
                    </label>
                    <label className="field field-wide">
                      <span>Risiko</span>
                      <CustomSelect
                        ariaLabel="Risiko"
                        value={editRisk}
                        options={[
                          { value: "rendah", label: "Rendah" },
                          { value: "sedang", label: "Sedang" },
                          { value: "tinggi", label: "Tinggi" },
                        ]}
                        onChange={(nextRisk) => {
                          setEditRisk(nextRisk);
                          // TP/SL terisi otomatis saat risiko dipilih;
                          // edit manual sesudahnya tidak ditimpa sampai
                          // risiko diganti lagi.
                          const auto = strategyExitLevels(editStrategy, nextRisk, bot.assetProfile?.volatilityPct ?? null);
                          setEditTakeProfit(String(auto.takeProfitPct));
                          setEditStopLoss(String(auto.stopLossPct));
                        }}
                      />
                    </label>
                    <label className="field">
                      <span>Take Profit / TP (%)</span>
                      <NumberField
                        ariaLabel="Take Profit TP persen"
                        min={0}
                        max={100}
                        step={0.1}
                        value={editTakeProfit}
                        onChange={setEditTakeProfit}
                      />
                    </label>
                    <label className="field">
                      <span>Stop Loss / SL (%)</span>
                      <NumberField
                        ariaLabel="Stop Loss SL persen"
                        min={0}
                        max={100}
                        step={0.1}
                        value={editStopLoss}
                        onChange={setEditStopLoss}
                      />
                    </label>
                    <p className="muted small field-wide">
                      TP/SL terisi otomatis saat risiko dipilih dan bisa diedit manual; edit manual tidak ditimpa kecuali risiko diganti lagi.
                    </p>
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
              <BotActionChart key={`${bot.id}-${bot.pair}`} botId={bot.id} pair={bot.pair} botStatus={bot.status} emergencyStopped={bot.emergencyStopped} globalStopped={killSwitch === true} />
            </BotCard>
            </div>
          ))}
        </div>
        {visibleBots.length > 1 && (
          <>
            <button
              type="button"
              className={`bot-swap-arrow bot-swap-arrow-prev${activeBotIndex <= 0 ? " is-end" : ""}`}
              style={swapCardHeight ? { top: swapCardHeight / 2 } : undefined}
              aria-label="Bot sebelumnya"
              disabled={activeBotIndex <= 0}
              onClick={() => scrollToBotIndex(activeBotIndex - 1)}
            >
              <ChevronLeftIcon />
            </button>
            <button
              type="button"
              className={`bot-swap-arrow bot-swap-arrow-next${activeBotIndex >= visibleBots.length - 1 ? " is-end" : ""}`}
              style={swapCardHeight ? { top: swapCardHeight / 2 } : undefined}
              aria-label="Bot berikutnya"
              disabled={activeBotIndex >= visibleBots.length - 1}
              onClick={() => scrollToBotIndex(activeBotIndex + 1)}
            >
              <ChevronRightIcon />
            </button>
          </>
        )}
        </div>
        {visibleBots.length > 1 && (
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
      {emergencyBot && (
        <div
          className="asset-modal-backdrop live-modal-backdrop"
          role="presentation"
          onClick={() => setEmergencyBotId(null)}
        >
          <div
            className="asset-modal live-modal emergency-modal"
            role="alertdialog"
            aria-modal="true"
            aria-label={`Peringatan stop darurat bot ${emergencyBot.pair}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="section-head">
              <h2 className="card-title">Peringatan Stop Darurat</h2>
              <button
                type="button"
                className="icon-btn"
                aria-label="Batal"
                onClick={() => setEmergencyBotId(null)}
              >
                <CloseIcon />
              </button>
            </div>
            {emergencyBot.openPosition ? (
              <>
                <p className="muted">
                  Bot {emergencyBot.pair} masih punya transaksi berjalan. Pilih
                  “Tutup sekarang” untuk menutup pada harga kini, atau “Tutup saat
                  target” agar bot berhenti membuka posisi baru dan posisi ini
                  ditutup otomatis saat menyentuh TP/SL yang sudah ditentukan,
                  lalu bot terkunci sampai kamu menekan “Aktifkan lagi”.
                </p>
                <dl className="emergency-status" aria-label="Status realtime transaksi berjalan">
                  <div><dt>Pair</dt><dd>{emergencyBot.pair}</dd></div>
                  <div><dt>Arah</dt><dd>{emergencyBot.openPosition.direction === "long" ? "Long" : "Short"}</dd></div>
                  <div><dt>Harga masuk</dt><dd>{rp(emergencyBot.openPosition.entryPriceIdr)}</dd></div>
                  <div>
                    <dt>Harga kini</dt>
                    <dd>{emergencyBot.openPosition.currentPriceIdr !== null ? rp(emergencyBot.openPosition.currentPriceIdr) : "— belum tersedia"}</dd>
                  </div>
                  <div>
                    <dt>Profit/Loss berjalan</dt>
                    <dd className={emergencyBot.openPosition.unrealizedPnlIdr !== null ? balanceToneClass(emergencyBot.openPosition.unrealizedPnlIdr) : undefined}>
                      {emergencyBot.openPosition.unrealizedPnlIdr !== null
                        ? `${rpSigned(emergencyBot.openPosition.unrealizedPnlIdr)} (${pct(emergencyBot.openPosition.unrealizedPnlPct ?? 0, 2)})`
                        : "—"}
                    </dd>
                  </div>
                  <div><dt>Saldo realtime</dt><dd>{rp(emergencyBot.balanceRealtimeIdr ?? emergencyBot.capitalIdr + emergencyBot.pnlIdr)}</dd></div>
                </dl>
                <p className="muted small">
                  Status terakhir di atas diperbarui realtime; harga penutupan
                  “Tutup sekarang” mengikuti harga saat tombol ditekan.
                  {emergencyBot.openPosition.currentPriceIdr === null &&
                    " Harga kini belum tersedia, jadi penutupan belum bisa dilakukan — tunggu sebentar atau batalkan."}
                </p>
              </>
            ) : (
              <>
                <p className="muted">
                  Bot {emergencyBot.pair} tidak punya transaksi berjalan, jadi
                  “Tutup saat target” tidak relevan. “Stop sekarang” membuat bot
                  langsung berhenti dan terkunci sampai kamu menekan “Aktifkan lagi”.
                </p>
                <dl className="emergency-status" aria-label="Status bot">
                  <div><dt>Pair</dt><dd>{emergencyBot.pair}</dd></div>
                  <div><dt>Saldo realtime</dt><dd>{rp(emergencyBot.balanceRealtimeIdr ?? emergencyBot.capitalIdr + emergencyBot.pnlIdr)}</dd></div>
                </dl>
              </>
            )}
            <p className="emergency-choice">
              Pilih: batal, tutup saat target, atau {emergencyBot.openPosition ? "tutup" : "stop"} sekarang?
            </p>
            <div className="live-modal-actions emergency-actions">
              <button
                type="button"
                className="btn btn-ghost emergency-cancel"
                aria-label="Batal — tidak stop"
                disabled={busy === emergencyBot.id}
                onClick={() => setEmergencyBotId(null)}
              >
                <CloseIcon />
              </button>
              <button
                type="button"
                className="btn btn-target"
                disabled={busy === emergencyBot.id || !emergencyBot.openPosition}
                onClick={() => void confirmEmergencyStop(emergencyBot, "target")}
              >
                Tutup saat target
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={
                  busy === emergencyBot.id ||
                  (emergencyBot.openPosition !== null &&
                    emergencyBot.openPosition !== undefined &&
                    emergencyBot.openPosition.currentPriceIdr === null)
                }
                onClick={() => void confirmEmergencyStop(emergencyBot, "now")}
              >
                {busy === emergencyBot.id
                  ? "Menutup…"
                  : emergencyBot.openPosition
                    ? "Tutup sekarang"
                    : "Stop sekarang"}
              </button>
            </div>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={pendingDeleteBot !== null}
        heading="Hapus bot?"
        message={pendingDeleteBot ? `Hapus bot ${pendingDeleteBot.pair}? Tindakan ini tidak bisa dibatalkan.` : ""}
        confirmLabel="Hapus bot"
        danger
        onCancel={() => setPendingDeleteBot(null)}
        onConfirm={() => { if (pendingDeleteBot) confirmRemove(pendingDeleteBot); }}
      />
      <ConfirmDialog
        open={confirmBulkStop}
        heading="Stop darurat massal?"
        message={`${selectedBotIds.length} bot terpilih dihentikan darurat sekarang; posisi terbuka ditutup pada harga kini dan bot terkunci.`}
        confirmLabel="Stop massal"
        danger
        onCancel={() => setConfirmBulkStop(false)}
        onConfirm={() => { setConfirmBulkStop(false); void bulkAction("stop"); }}
      />
      <ConfirmDialog
        open={confirmKillSwitch}
        heading="Stop Semua Bot?"
        message={(
          <ul className="custom-confirm-list">
            <li>Mulai tick berikutnya, engine tidak mengambil keputusan trading baru untuk akun ini: tidak membuka/menambah posisi dan tidak menjalankan exit otomatis (TP/SL, trailing, tutup sebagian, pembalikan tren, atau Tutup saat target).</li>
            <li>Tombol ini tidak menutup posisi yang sudah terbuka.</li>
            <li>Pengecualian: order Testnet yang sudah terkirim sebelum stop dan masih pending/unknown tetap dicek saat tick berjalan bila harga, kurs, dan kredensial tersedia. Fill yang terbukti diterapkan sekali, jadi posisi masih bisa berubah; rekonsiliasi tidak mengirim order baru.</li>
            <li>Tutup manual lewat Atur &amp; Detail tetap tersedia.</li>
            <li>Mengaktifkan stop ini hanya mengubah pengaturan global, bukan status aktif/jeda/terkunci tiap bot. Jalankan Semua Bot mengizinkan tick berikutnya mengikuti status tiap bot lagi.</li>
          </ul>
        )}
        confirmLabel="Stop Semua Bot"
        danger
        busy={killBusy}
        onCancel={() => setConfirmKillSwitch(false)}
        onConfirm={() => { setConfirmKillSwitch(false); void performKillSwitch(true); }}
      />
      {!showForm && !emergencyBotId && !pendingDeleteBot && !confirmBulkStop && !confirmKillSwitch && (
        <button
          type="button"
          className="btn btn-create-bot fab-create-bot"
          aria-label="Tambah Bot"
          onClick={openCreateForm}
        >
          <PlusIcon className="fab-plus-icon" />
        </button>
      )}
    </div>
  );
}
