import type { TutorialVisualKind } from "./tutorial-content";
import {
  BellIcon, ChartIcon, CheckIcon, CrownIcon, ExchangeIcon, HelpIcon, HomeIcon,
  KeyIcon, ListIcon, LockIcon, PauseIcon, ProfileIcon, RobotIcon, ShieldIcon,
  StopIcon, SwapIcon, TargetIcon, WarningIcon,
} from "./icons";

const CAPTIONS: Record<TutorialVisualKind, string> = {
  welcome: "Paper dan Testnet untuk belajar; Live masih terkunci.",
  account: "Daftar, masuk, lalu simpan kode pemulihan.",
  navigation: "Lima halaman utama dari menu bawah.",
  dashboard: "Saldo, KPI, grafik, bot, dan aktivitas dalam satu layar.",
  assets: "Pilih aset yang tampil dan menjadi daftar Pair bot.",
  mode: "Testnet aktif, Live tampil dengan gembok.",
  key: "API key Testnet disimpan terenkripsi di server.",
  bot: "Pair, strategi, modal, dan risiko sebelum bot dibuat.",
  strategy: "Scalping mengikuti tren, Grid untuk rentang, DCA bertahap.",
  risk: "TP di atas, SL di bawah, risiko menentukan lebar batas.",
  recommendation: "Rekomendasi indikator hanya mengisi form, bukan janji profit.",
  chart: "Grafik 60 menit dengan SMA, RSI, momentum, dan penanda aksi.",
  controls: "Pause menjeda entry, exit dikawal; Stop Darurat memberi pilihan penutupan.",
  transactions: "Cari, saring, urutkan, dan ekspor riwayat transaksi.",
  analytics: "Hasil, penurunan terbesar, alokasi, dan rincian periode.",
  backtest: "Uji strategi pada data lama sebelum memakai pengaturannya.",
  bell: "Notifikasi TP, SL, stop, error, dan keamanan.",
  install: "Pasang Tuyul Trader ke layar utama seperti aplikasi.",
  profile: "Foto, nama, paket, dan menu pengaturan dalam Profil.",
  security: "Kata sandi, kode pemulihan, sesi, dan data pribadi.",
  qr: "Scan QR contoh dengan aplikasi authenticator, lalu konfirmasi 6 digit.",
  package: "Gratis untuk Testnet, Premium untuk fitur lanjutan.",
  trial: "Trial Live mengikuti katalog paket, belum bisa diaktifkan saat ini.",
  payment: "QRIS atau transfer, bayar nominal persis, unggah bukti.",
  wallet: "Dana Live tetap di Binance pengguna, bukan ditampung Tuyul.",
  help: "Cari topik atau baca jawaban masalah yang sering terjadi.",
  book: "Istilah penting dijelaskan dengan bahasa sederhana.",
  warning: "Hasil simulasi bukan janji hasil masa depan.",
};

function ChartSvg({ variant = "line" }: { variant?: "line" | "grid" | "dca" | "risk" }) {
  const points = variant === "grid"
    ? "8,58 38,34 68,58 98,34 128,58 158,34 188,58 218,34 248,58"
    : variant === "dca"
      ? "8,30 42,48 76,62 110,54 144,70 178,58 212,42 248,28"
      : "8,72 42,58 76,64 110,42 144,48 178,30 212,36 248,16";
  return (
    <svg className="tutorial-svg" viewBox="0 0 256 92" aria-hidden="true" focusable="false">
      <path d="M8 82H248M8 10V82" className="tutorial-svg-axis" />
      {variant === "risk" && <>
        <path d="M8 22H248" className="tutorial-svg-tp" />
        <path d="M8 74H248" className="tutorial-svg-sl" />
        <circle cx="74" cy="52" r="5" className="tutorial-svg-dot" />
        <path d="M74 52 150 22M74 52 150 74" className="tutorial-svg-guide" />
      </>}
      <polyline points={points} className="tutorial-svg-line" />
      <polyline points="8,78 48,70 88,66 128,56 168,50 208,40 248,34" className="tutorial-svg-sma" />
      <circle cx="212" cy={variant === "grid" ? 46 : 36} r="4" className="tutorial-svg-dot" />
    </svg>
  );
}

function FakeQr() {
  const cells = Array.from({ length: 121 }, (_, i) => ((i * 37 + Math.floor(i / 11) * 17) % 5) < 2);
  return (
    <div className="tutorial-fake-qr" aria-hidden="true">
      {cells.map((on, i) => <span key={i} className={on ? "is-on" : ""} />)}
      <i className="tutorial-qr-eye eye-a" /><i className="tutorial-qr-eye eye-b" /><i className="tutorial-qr-eye eye-c" />
    </div>
  );
}

function PhoneMock({ kind }: { kind: TutorialVisualKind }) {
  return (
    <div className="tutorial-phone" aria-hidden="true">
      <div className="tutorial-phone-top"><span /><span /><span /></div>
      <div className="tutorial-phone-title">
        {kind === "dashboard" ? "Dashboard" : kind === "bot" ? "Buat bot baru" : kind === "profile" ? "Profil" : kind === "account" ? "Masuk" : "Tuyul Trader"}
      </div>
      <div className="tutorial-phone-card tutorial-phone-hero">
        <small>{kind === "dashboard" ? "Ekuitas Simulasi (Paper)" : kind === "bot" ? "Pair" : kind === "account" ? "Username" : "Status"}</small>
        <strong>{kind === "dashboard" ? "Rp10.000.000" : kind === "bot" ? "BTC/USDT" : kind === "account" ? "pengguna" : "Testnet"}</strong>
      </div>
      <div className="tutorial-phone-lines"><span /><span /><span /></div>
      <div className="tutorial-phone-action">{kind === "bot" ? "Buat bot" : kind === "account" ? "Masuk" : "Lihat detail"}</div>
    </div>
  );
}

function Scene({ kind }: { kind: TutorialVisualKind }) {
  switch (kind) {
    case "welcome":
      return <div className="tutorial-scene tutorial-scene-three">
        <div className="tutorial-mini-card is-mint"><RobotIcon /><strong>Paper</strong><small>Simulasi</small></div>
        <div className="tutorial-mini-card"><ExchangeIcon /><strong>Testnet</strong><small>Dana uji</small></div>
        <div className="tutorial-mini-card is-locked"><LockIcon /><strong>Live</strong><small>Terkunci</small></div>
      </div>;
    case "account": return <PhoneMock kind={kind} />;
    case "navigation":
      return <div className="tutorial-scene tutorial-nav-mock">
        {[HomeIcon, ChartIcon, RobotIcon, SwapIcon, ProfileIcon].map((Icon, i) => (
          <span key={i} className={i === 2 ? "is-center" : ""}><Icon /><small>{["Dashboard", "Analitik", "Bot", "Transaksi", "Profil"][i]}</small></span>
        ))}
      </div>;
    case "dashboard":
      return <div className="tutorial-scene tutorial-dashboard-mock">
        <div className="tutorial-balance-card"><small>Ekuitas Simulasi (Paper)</small><strong>Rp10.000.000</strong><span className="is-pos">Hari Ini +Rp25.000</span></div>
        <ChartSvg />
        <div className="tutorial-kpi-row"><span>Total Profit/Loss</span><span>Bot Aktif</span><span>Transaksi Untung</span></div>
      </div>;
    case "assets":
      return <div className="tutorial-scene tutorial-asset-list">
        {["BTC", "ETH", "SOL", "USDT"].map((asset, i) => <div key={asset}><span className="tutorial-check">{i < 3 && <CheckIcon />}</span><strong>{asset}</strong><small>{i === 3 ? "Quote pair" : `${asset}/USDT`}</small></div>)}
      </div>;
    case "mode":
      return <div className="tutorial-scene tutorial-mode-mock"><span className="is-active">Testnet<small>Dana uji</small></span><span className="is-locked"><LockIcon /> Live<small>Terkunci</small></span></div>;
    case "key":
      return <div className="tutorial-scene tutorial-key-mock"><KeyIcon /><div><strong>API key Binance Testnet</strong><span>••••••••••••••••</span><small>Secret tidak ditampilkan lagi</small></div><ShieldIcon /></div>;
    case "bot": return <PhoneMock kind={kind} />;
    case "strategy":
      return <div className="tutorial-scene tutorial-strategy-grid">
        <div><strong>Scalping</strong><ChartSvg /></div><div><strong>Grid</strong><ChartSvg variant="grid" /></div><div><strong>DCA</strong><ChartSvg variant="dca" /></div>
      </div>;
    case "risk":
      return <div className="tutorial-scene tutorial-risk-mock"><ChartSvg variant="risk" /><div><span className="is-tp">TP</span><span>Harga masuk</span><span className="is-sl">SL</span></div></div>;
    case "recommendation":
      return <div className="tutorial-scene tutorial-recommendation-mock"><TargetIcon /><div><strong>Rekomendasi indikator</strong><span>Strategi · Risiko · Modal</span><small>Alasan dari data 60 menit</small></div><span className="tutorial-pill">Pakai rekomendasi</span></div>;
    case "chart":
      return <div className="tutorial-scene tutorial-chart-mock"><ChartSvg /><div className="tutorial-legend"><span>SMA5</span><span>SMA20</span><span>RSI</span><span>Mom</span><span>Vol</span></div></div>;
    case "controls":
      return <div className="tutorial-scene tutorial-controls-mock">
        <div><PauseIcon /><strong>Pause</strong><small>Jeda — exit dikawal</small></div>
        <div><TargetIcon /><strong>Tutup saat target</strong><small>TP/SL dikawal</small></div>
        <div className="is-danger"><StopIcon /><strong>Tutup sekarang</strong><small>Bot terkunci</small></div>
      </div>;
    case "transactions":
      return <div className="tutorial-scene tutorial-tx-mock">
        {[["Beli (Long)", "+Rp12.500"], ["Jual (Tutup Long)", "+Rp48.000"], ["Stop loss", "-Rp21.000"]].map(([a, b]) => <div key={a}><span>{a}</span><strong className={b.startsWith("+") ? "is-pos" : "is-neg"}>{b}</strong></div>)}
      </div>;
    case "analytics":
      return <div className="tutorial-scene tutorial-analytics-mock"><ChartSvg /><div className="tutorial-kpi-row"><span>Hasil Bot</span><span>Penurunan Terbesar</span><span>Alokasi Modal</span></div></div>;
    case "backtest":
      return <div className="tutorial-scene tutorial-backtest-mock"><ChartIcon /><div><strong>Uji Strategi dari Data Lama</strong><span>200 · 500 candle</span><small>Return · Buy &amp; Hold · Fee</small></div><span className="tutorial-pill">Jalankan</span></div>;
    case "bell":
      return <div className="tutorial-scene tutorial-bell-mock"><BellIcon /><div><span>Take-profit tersentuh</span><span>Stop-loss tersentuh</span><span>Keamanan akun</span></div></div>;
    case "install": return <PhoneMock kind={kind} />;
    case "profile": return <PhoneMock kind={kind} />;
    case "security":
      return <div className="tutorial-scene tutorial-security-mock"><ShieldIcon /><div><strong>Keamanan akun</strong><span>Kata sandi · Kode pemulihan</span><small>Sesi login · Ekspor data</small></div><CheckIcon /></div>;
    case "qr":
      return <div className="tutorial-scene tutorial-qr-mock"><FakeQr /><div><strong>Scan QR contoh</strong><span>Google Authenticator / Authy</span><small>Lalu masukkan 6 digit kode</small></div></div>;
    case "package":
      return <div className="tutorial-scene tutorial-package-mock">
        <div><RobotIcon /><strong>Gratis</strong><small>5 bot Testnet</small></div>
        <div className="is-premium"><CrownIcon /><strong>Premium</strong><small>20 Live + 5 Testnet</small></div>
      </div>;
    case "trial":
      return <div className="tutorial-scene tutorial-trial-mock"><LockIcon /><div><strong>Trial Live</strong><span>Kuota &amp; durasi mengikuti katalog Paket</span><small>Belum bisa diaktifkan</small></div></div>;
    case "payment":
      return <div className="tutorial-scene tutorial-payment-mock"><FakeQr /><div><strong>QRIS / Transfer bank</strong><span>Total persis + kode unik</span><small>Unggah bukti → verifikasi</small></div></div>;
    case "wallet":
      return <div className="tutorial-scene tutorial-wallet-mock"><ExchangeIcon /><div><strong>Binance pengguna</strong><span>Deposit · Withdraw</span><small>API trade-only, withdrawal mati</small></div><ShieldIcon /></div>;
    case "help":
      return <div className="tutorial-scene tutorial-help-mock"><HelpIcon /><div><span>Bot tidak trading?</span><span>Saldo tidak muncul?</span><span>Pair tidak ada?</span></div></div>;
    case "book":
      return <div className="tutorial-scene tutorial-book-mock"><ListIcon /><div><span>Paper</span><span>Long</span><span>TP / SL</span><span>RSI</span><span>Drawdown</span></div></div>;
    case "warning":
      return <div className="tutorial-scene tutorial-warning-mock"><WarningIcon /><div><strong>Trading berisiko tinggi</strong><span>Hasil simulasi bukan janji profit.</span><small>Baca disclaimer sebelum memakai bot.</small></div></div>;
  }
}

export function TutorialVisual({ kind }: { kind: TutorialVisualKind }) {
  return (
    <figure className="tutorial-visual">
      <Scene kind={kind} />
      <figcaption>{CAPTIONS[kind]}</figcaption>
    </figure>
  );
}
