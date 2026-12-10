export type TutorialVisualKind =
  | "welcome" | "account" | "navigation" | "dashboard" | "assets" | "mode"
  | "key" | "bot" | "strategy" | "risk" | "recommendation" | "chart"
  | "controls" | "transactions" | "analytics" | "backtest" | "bell"
  | "install" | "profile" | "security" | "qr" | "package" | "trial"
  | "payment" | "wallet" | "help" | "book" | "warning";

export type TutorialCategory = {
  id: string;
  label: string;
  description: string;
};

export type TutorialTopic = {
  id: string;
  category: string;
  title: string;
  summary: string;
  keywords: string;
  visual: TutorialVisualKind;
  badge?: string;
  steps: string[];
  tips?: string[];
  warning?: string;
};

export const TUTORIAL_CATEGORIES: TutorialCategory[] = [
  { id: "mulai", label: "Mulai", description: "Kenalan, daftar, masuk, dan mengenal lima halaman utama." },
  { id: "dashboard", label: "Dashboard & Aset", description: "Membaca saldo, memilih aset, mode, dan API key Testnet." },
  { id: "bot", label: "Bot & Strategi", description: "Membuat bot, memilih strategi, risiko, TP/SL, dan rekomendasi." },
  { id: "pantau", label: "Pantau & Hasil", description: "Grafik, kontrol bot, transaksi, analitik, dan backtest." },
  { id: "akun", label: "Akun & Keamanan", description: "Notifikasi, PWA, profil, kata sandi, 2FA, dan sesi." },
  { id: "paket", label: "Paket & Pembayaran", description: "Gratis, Trial Live, Premium, QRIS, transfer, dan dana Binance." },
  { id: "bantuan", label: "Bantuan Lanjut", description: "Troubleshooting, FAQ, glosarium, dan peringatan risiko." },
];

const t = (topic: TutorialTopic): TutorialTopic => topic;

export const TUTORIAL_TOPICS: TutorialTopic[] = [
  t({ id:"kenalan", category:"mulai", title:"Kenalan dulu: paper, Testnet, dan Live", summary:"Pahami tiga istilah ini supaya tidak salah membaca saldo.", keywords:"simulasi paper testnet live uang asli saldo awal", visual:"welcome", badge:"Penting",
    steps:["Tuyul Trader saat ini dipakai untuk bot paper (simulasi) dan Binance Testnet.","Akun baru mulai dengan modal paper Rp10.000.000, tanpa bot atau transaksi contoh.","Label “Ekuitas Simulasi (Paper) — bukan uang asli” menunjukkan hasil simulasi akunmu.","Saldo Testnet adalah dana uji di akun Binance Testnet dan terpisah dari ekuitas paper.","Mode Live hanya tampilan terkunci. Order uang asli belum berjalan untuk paket apa pun."],
    warning:"Top Up di Dashboard menambah modal paper. Itu bukan deposit uang dan tidak bisa dicairkan." }),
  t({ id:"daftar", category:"mulai", title:"Daftar akun baru", summary:"Buat username, kata sandi, setujui ketentuan, lalu simpan kode pemulihan.", keywords:"register signup username password kode pemulihan syarat privasi", visual:"account",
    steps:["Di layar masuk, ketuk “Belum punya akun? Daftar”.","Isi Username 3–30 karakter: huruf kecil, angka, titik, strip, atau garis bawah, diawali huruf/angka.","Isi Kata sandi minimal 8 karakter dan Konfirmasi kata sandi.","Centang persetujuan Syarat penggunaan, Kebijakan Privasi, dan disclaimer risiko.","Ketuk “Daftar & Masuk”.","Saat 8 kode pemulihan tampil, simpan semuanya di tempat aman, lalu ketuk “Sudah saya simpan, masuk aplikasi”."],
    tips:["Tidak ada pendaftaran atau verifikasi lewat email.","Kode pemulihan hanya ditampilkan sekali dan masing-masing hanya bisa dipakai satu kali."] }),
  t({ id:"masuk-reset", category:"mulai", title:"Masuk, lupa kata sandi, dan verifikasi 2FA", summary:"Cara login normal, login dengan kode 2FA, dan reset memakai kode pemulihan.", keywords:"login masuk lupa password reset recovery authenticator", visual:"security",
    steps:["Isi Username dan Kata sandi, lalu ketuk “Masuk”.","Bila 2FA aktif, isi “Kode 2FA / kode pemulihan” dengan 6 digit dari aplikasi authenticator.","Ketuk “Verifikasi & Masuk”. Kode pemulihan juga bisa dipakai pada kolom ini.","Untuk reset, pilih “Lupa kata sandi? Pakai kode pemulihan”.","Isi username, satu kode pemulihan, dan kata sandi baru, lalu ketuk “Reset kata sandi”.","Setelah reset, semua sesi lama dicabut dan 2FA dimatikan. Buat kode pemulihan baru dan aktifkan 2FA lagi."],
    warning:"Tanpa kata sandi dan tanpa kode pemulihan, tidak ada reset lewat email." }),
  t({ id:"navigasi", category:"mulai", title:"Mengenal lima halaman utama", summary:"Dashboard, Analitik, Bot, Transaksi, dan Profil dari navigasi bawah.", keywords:"menu bawah dashboard analitik bot transaksi profil swipe geser", visual:"navigation",
    steps:["Urutan menu bawah: Dashboard – Analitik – Bot – Transaksi – Profil.","Tombol Bot di tengah menonjol karena menjadi pusat pengelolaan bot.","Header menampilkan lonceng notifikasi dan saklar Testnet / Live.","Ketuk menu untuk berpindah halaman. Di banyak area, geser kiri/kanan juga bisa berpindah mengikuti urutan menu.","Saat membaca Tutorial, geser halaman dinonaktifkan agar bacaan tidak berpindah sendiri. Gunakan tombol Kembali ke Profil."] }),
  t({ id:"dashboard-saldo", category:"dashboard", title:"Membaca Dashboard dan saldo", summary:"Ekuitas, hasil hari ini, KPI, grafik 24 jam, bot, dan aktivitas terbaru.", keywords:"dashboard ekuitas kpi profit loss win rate bot aktif aktivitas", visual:"dashboard",
    steps:["Sapaan “Halo {username}” dan angka besar menunjukkan ekuitas paper.","“Hari Ini” menunjukkan perubahan hasil hari berjalan.","KPI menampilkan Total Profit/Loss, Transaksi Untung, dan Bot Aktif.","Grafik “Hasil 1 Hari (24 Jam)” merangkum hasil transaksi tertutup 24 jam terakhir.","“Bot Saya” menampilkan kartu ringkas. Ketuk kartu untuk melompat ke bot itu di halaman Bot.","“Aktivitas Terbaru” menunjukkan kejadian transaksi terakhir."],
    tips:["Kartu bot di Dashboard tidak punya tombol aksi. Pause, Stop Darurat, dan pengaturan ada di halaman Bot."] }),
  t({ id:"saldo-testnet-topup", category:"dashboard", title:"Saldo Testnet dan Top Up paper", summary:"Dua saldo yang berbeda: dana uji Binance dan modal simulasi.", keywords:"saldo testnet top up modal paper bebas terkunci konversi rupiah dolar", visual:"assets",
    steps:["Di kartu saldo, ketuk “Tampilkan aset” untuk membuka Saldo Testnet.","Setiap aset menampilkan total, Bebas, dan Terkunci.","Saklar Konversi Rp/$ mengubah tampilan nilai perkiraan.","Tanda “—” berarti harga atau kurs tidak tersedia, bukan saldo nol.","Top Up memilih nominal paper atau “Nominal lain (Rp)” untuk menambah modal simulasi.","Saldo Testnet tidak dihitung sebagai bagian ekuitas paper."],
    warning:"Saldo Testnet adalah dana uji Binance. Top Up paper bukan deposit dan tidak bisa ditarik." }),
  t({ id:"pilih-aset", category:"dashboard", title:"Memilih aset yang tampil dan bisa dibuat bot", summary:"Pilih Aset menentukan daftar Pair saat membuat bot.", keywords:"pilih aset mata populer pair btc eth sol usdt sembunyikan", visual:"assets",
    steps:["Buka Saldo Testnet, lalu ketuk ikon mata untuk membuka “Pilih Aset”.","Gunakan “Cari aset” bila daftar panjang.","Centang aset pada kategori Populer atau Lainnya.","“Pilih semua” dan “Batal semua” bekerja per kategori.","Ketuk “Selesai”. Pilihan tersimpan untuk akunmu.","Saat membuat bot, aset pilihan menjadi Pair ASET/USDT. USDT dilewati sebagai pair."],
    tips:["Aset yang sedang dipakai bot aktif atau posisi terbuka tidak bisa disembunyikan.","Bila belum pernah memilih, daftar Pair memakai aset populer bawaan."] }),
  t({ id:"testnet-live", category:"dashboard", title:"Mode Testnet vs Live", summary:"Testnet aktif untuk dana uji; Live masih terkunci global.", keywords:"mode live terkunci uang asli peringatan ketik live", visual:"mode", badge:"Live terkunci",
    steps:["Mode Testnet memakai dana uji dan bukan uang asli.","Memilih Live membuka “Peringatan Mode Live”.","Pengguna harus mencentang pemahaman risiko dan mengetik LIVE untuk melihat tampilan Live.","Di tampilan Live, Saldo Live dan API key Live tetap terkunci.","Bot Live tidak bisa dibuat dan order uang asli belum berjalan.","Kembali ke Testnet untuk memakai bot yang tersedia saat ini."],
    warning:"Label ekuitas dapat berubah di tampilan Live, tetapi angkanya tetap ekuitas paper yang sama. Jangan menganggapnya saldo uang asli." }),
  t({ id:"api-key-testnet", category:"dashboard", title:"Menghubungkan API key Binance Testnet", summary:"Simpan key testnet, tes koneksi, baca saldo, atau hapus key.", keywords:"api key secret binance testnet exchange tes koneksi hapus", visual:"key",
    steps:["Buka Profil → Pengaturan → Akun Exchange.","Pastikan mode Testnet aktif.","Tempel API Key (Testnet) dan Secret Key (Testnet) dari testnet.binance.vision.","Ketuk “Simpan key”.","Ketuk “Tes koneksi” untuk memastikan key terbaca.","Gunakan ikon hapus di kiri bila ingin kembali ke mode paper tanpa order testnet."],
    tips:["Key disimpan terenkripsi di server, tidak disimpan di browser, dan secret tidak ditampilkan lagi.","Tanpa key, bot tetap berjalan paper dari harga pasar Testnet."],
    warning:"Jangan masukkan API key akun Binance Live ke kolom Testnet." }),
  t({ id:"buat-bot", category:"bot", title:"Membuat bot pertama", summary:"Pilih pair, strategi, modal, dan risiko dari modal Buat bot baru.", keywords:"buat bot tambah bot pair modal strategi risiko environment", visual:"bot",
    steps:["Buka halaman Bot, lalu ketuk tombol melayang “+” (Tambah Bot) di kanan bawah.","Pastikan Environment bot adalah Testnet. Live tampil terkunci dan tidak bisa dipilih.","Pilih Pair dari aset pilihan beranda.","Pilih Strategi: Scalping, Grid, atau DCA.","Isi Modal (Rp). Modal harus lebih dari Rp0.","Pilih Risiko Rendah, Sedang, atau Tinggi.","Periksa ringkasan tombol, lalu ketuk “Buat bot {pair} · {modal}”."],
    tips:["TP/SL tidak diisi pada form buat bot. Atur setelah bot dibuat melalui Atur & Detail.","Kuota paket mengikuti Katalog Paket pemilik; nilai berlaku tampil di modal Paket langganan."] }),
  t({ id:"strategi-scalping", category:"bot", title:"Strategi Scalping", summary:"Mengikuti tren terkonfirmasi untuk transaksi yang relatif cepat.", keywords:"scalping tren long short paper sma rsi momentum volatilitas", visual:"strategy",
    steps:["Scalping membaca tren dari SMA, RSI, momentum, dan volatilitas.","Tren naik terkonfirmasi dapat membuka Long.","Tren turun terkonfirmasi dapat membuka Short paper.","Target dasar sekitar TP 0,6% dan SL 0,3%, lalu disesuaikan volatilitas dan risiko.","Ada kunci profit bertahap dan jeda antartransaksi untuk mengurangi keputusan beruntun."],
    warning:"Short di Tuyul adalah Short paper, bukan short spot sungguhan di Binance." }),
  t({ id:"strategi-grid", category:"bot", title:"Strategi Grid", summary:"Dirancang untuk pasar sideways atau bergerak dalam rentang.", keywords:"grid sideways rentang long short paper", visual:"strategy",
    steps:["Grid cocok dipertimbangkan saat harga bergerak naik-turun dalam rentang.","Di bawah harga tengah, bot dapat membuka Long saat penurunan mulai berhenti.","Di atas harga tengah, bot dapat membuka Short paper saat kenaikan mulai berhenti.","Target dasar sekitar TP 0,9% dan SL 0,45%, disesuaikan kondisi dan risiko.","Bila harga menembus rentang dengan kuat, strategi ini bisa merugi."],
    tips:["Jangan memilih Grid hanya karena namanya populer. Periksa tren dan volatilitas pair lebih dulu."] }),
  t({ id:"strategi-dca", category:"bot", title:"Strategi DCA", summary:"Akumulasi Long bertahap untuk horizon yang lebih sabar.", keywords:"dca akumulasi long bertahap rata rata modal tertahan", visual:"strategy",
    steps:["DCA membeli Long secara bertahap, bukan sekali penuh.","Pembelian dapat lebih besar saat harga berada di bawah rata-rata.","Target dasar sekitar TP 10% dan SL 8%, disesuaikan risiko.","Strategi ini membutuhkan kesabaran karena posisi dapat terbuka lebih lama.","Pastikan modal bot memang siap tertahan dan tidak dibutuhkan segera."],
    warning:"DCA tidak menghilangkan risiko penurunan harga yang panjang." }),
  t({ id:"risiko-modal-tpsl", category:"bot", title:"Modal, risiko, TP, dan SL", summary:"Atur batas untung dan rugi per bot dengan sadar.", keywords:"modal risiko rendah sedang tinggi take profit stop loss tp sl", visual:"risk",
    steps:["Modal adalah batas dana simulasi/testnet yang dialokasikan untuk bot itu.","Risiko Rendah, Sedang, dan Tinggi mengubah lebar TP/SL serta batas penurunan sebelum bot berhenti membuka posisi baru: sekitar 5%, 10%, dan 20%.","Buka Atur & Detail untuk melihat Take Profit / TP (%) dan Stop Loss / SL (%).","TP dan SL dapat diisi 0,01–100%, dan TP harus lebih besar daripada SL.","Mengganti Risiko mengisi ulang TP/SL rekomendasi. Edit manual tidak ditimpa kecuali Risiko diganti lagi.","Ketuk “Simpan pengaturan” setelah selesai."],
    warning:"Angka TP/SL dasar bukan janji profit dan hasil nyata dipengaruhi harga, fee, serta eksekusi." }),
  t({ id:"rekomendasi", category:"bot", title:"Rekomendasi cerdas berbasis indikator", summary:"Saran strategi, risiko, dan modal dari data Testnet 60 menit terakhir.", keywords:"rekomendasi cerdas indikator pakai rekomendasi pelajari alasan", visual:"recommendation",
    steps:["Pada modal buat bot atau Atur & Detail, buka akordeon Strategi.","Pilih Rekomendasi untuk melihat saran berdasarkan pair terpilih.","Baca strategi, risiko, modal, dan alasan indikatornya.","Ketuk “Pakai rekomendasi” untuk mengisi form.","Periksa lagi isian form sebelum membuat bot atau menyimpan pengaturan.","Buka Pelajari untuk membaca penjelasan Scalping, Grid, DCA, dan tingkat risiko."],
    tips:["Rekomendasi adalah aturan indikator, bukan AI eksternal dan bukan janji profit.","Bila data pasar belum cukup, aplikasi menampilkan pesan apa adanya."] }),
  t({ id:"kartu-grafik-indikator", category:"pantau", title:"Kartu bot, grafik, dan indikator", summary:"Membaca saldo realtime, SMA, RSI, momentum, volatilitas, dan penanda aksi.", keywords:"kartu bot grafik candle sma5 sma20 rsi momentum vol trailing zoom", visual:"chart",
    steps:["Kartu bot menampilkan pair, strategi, posisi Long/Short paper, Saldo Realtime, Modal, Profit/Loss, Transaksi Untung, dan Risiko.","Grafik memakai candle 1 menit Binance Testnet selama 60 menit terakhir.","Pilih mode garis atau candlestick, lalu zoom dan geser grafik bila perlu.","SMA5 dan SMA20 adalah rata-rata harga jangka pendek dan lebih panjang.","RSI membantu melihat kondisi jenuh beli/jual; Mom adalah momentum; Vol adalah volatilitas.","Penanda menunjukkan Beli, Jual, Tahan, Pause, atau Stop.","Buka “Lihat detail teknis” dan “Aksi terakhir” untuk rincian bot."],
    tips:["Tanda (basi) berarti angka harga terakhir belum segar.","Bila harga gagal diambil, grafik tidak diganti garis karangan."] }),
  t({ id:"atur-detail-bot", category:"pantau", title:"Atur & Detail, tutup sebagian, hapus bot", summary:"Mengubah bot yang sudah dibuat tanpa membuat ulang dari nol.", keywords:"atur detail tutup 25 50 100 hapus bot simpan", visual:"controls",
    steps:["Ketuk ikon Atur & Detail pada kartu bot.","Ubah Modal, Strategi, Risiko, TP, atau SL, lalu ketuk “Simpan pengaturan”.","Bila posisi terbuka, pilihan Tutup 25%, 50%, atau 100% dapat menutup sebagian/seluruh posisi tanpa mengunci bot.","“Hapus bot” meminta konfirmasi dan tidak bisa dibatalkan."],
    warning:"Periksa pair pada judul Atur & Detail sebelum menyimpan atau menghapus, terutama bila punya banyak bot." }),
  t({ id:"pause-stop-darurat", category:"pantau", title:"Pause, Stop Darurat per bot, dan stop global", summary:"Bedakan menjeda, menutup saat target, menutup sekarang, dan menghentikan semua bot.", keywords:"pause lanjut stop darurat tutup saat target tutup sekarang kill switch global aktifkan lagi", visual:"controls", badge:"Penting",
    steps:["Pause hanya menjeda bot dan tidak menutup posisi. Ketuk Lanjut untuk menjalankan lagi.","Stop Darurat per bot membuka peringatan berisi arah, harga masuk, harga kini, dan Profit/Loss berjalan.","Pilih Batal bila tidak jadi menghentikan.","Pilih “Tutup saat target” agar bot tidak membuka posisi baru dan menutup saat TP/SL tersentuh, lalu terkunci.","Pilih “Tutup sekarang” untuk menutup posisi saat itu juga. Bila tidak ada posisi, tombolnya “Stop sekarang”.","Bot yang berhenti darurat terkunci sampai kamu menekan “Aktifkan lagi”.","Tombol merah “Stop Semua Bot” rata kiri pada toolbar halaman Bot, sejajar ikon pencarian dan filter meminta konfirmasi, lalu tick berikutnya tidak mengambil keputusan trading baru untuk akun ini. Posisi terbuka tidak ditutup oleh tombol ini dan exit otomatis tidak dijalankan; order Testnet yang sudah terkirim tetap dapat direkonsiliasi. Saat stop global aktif, tombol berubah hijau menjadi “Jalankan Semua Bot”; ketuk untuk mengizinkan tick berikutnya mengikuti status tiap bot lagi."],
    warning:"Bila harga kini tidak tersedia, penutupan posisi belum bisa dilakukan sampai harga terbaca." }),
  t({ id:"transaksi", category:"pantau", title:"Riwayat Transaksi, filter, dan ekspor", summary:"Cari transaksi, saring status/aset/tanggal, lalu unduh CSV atau JSON.", keywords:"transaksi riwayat buy sell stop loss terbuka filter ekspor csv json", visual:"transactions",
    steps:["Halaman Transaksi menampilkan Profit/Loss Hari Ini dan ringkasan Buy, Sell, Stop Loss, serta Terbuka.","Gunakan “Cari pair” untuk mencari pair tertentu.","Buka Filter untuk memilih Semua, Buy, Sell, Stop Loss, Profit, atau Loss.","Saring berdasarkan Aset dan Tanggal (Asia/Jakarta), atau gunakan Reset tanggal.","Urutkan Terbaru atau Nominal terbesar dan atur Per halaman.","Ekspor mengikuti filter: CSV untuk dasar; JSON khusus Premium."],
    tips:["Label Sell (Short paper) dan Tutup Short menunjukkan posisi paper, bukan short spot sungguhan."] }),
  t({ id:"analitik", category:"pantau", title:"Membaca Analitik", summary:"Hasil bot, penurunan terbesar, posisi terbuka, alokasi, dan rincian Premium.", keywords:"analitik hasil bot penurunan terbesar alokasi benchmark expectancy premium", visual:"analytics",
    steps:["Pilih periode 7 Hari untuk analitik dasar.","“Hasil Bot” dan grafiknya menunjukkan Total Profit/Loss periode itu.","Ringkasan memuat Transaksi Untung, Total Transaksi, Penurunan Terbesar, dan Perbandingan Untung/Rugi.","Periksa Posisi Terbuka, Profit/Loss per Pair, dan Alokasi Modal.","Periode 1 Bulan/3 Bulan, Saldo dari Waktu ke Waktu, Benchmark BTC, dan Rincian Tambahan adalah fitur Premium.","Topup paper tidak dihitung sebagai Profit/Loss."],
    tips:["Penurunan Terbesar membantu melihat seberapa dalam hasil pernah turun dari puncaknya."] }),
  t({ id:"backtest", category:"pantau", title:"Uji Strategi dari Data Lama (Backtest)", summary:"Menguji strategi pada candle lama sebelum memakai pengaturan itu.", keywords:"backtest uji strategi candle walk forward return buy hold fee", visual:"backtest",
    steps:["Dari halaman Bot, ketuk “Uji strategi”.","Pilih Pair, Strategi, dan Risiko.","Pilih Interval candle dan Jumlah candle. Gratis sampai 500 candle.","Isi Modal simulasi (Rp), lalu ketuk “Jalankan Backtest”.","Baca Return, Buy & Hold, Trade Tertutup, Transaksi Untung, Penurunan Terbesar, serta Fee + Biaya Eksekusi.","Uji Bertahap / Walk-Forward 4 bagian dan 1000/2000 candle khusus Premium."],
    warning:"Backtest memakai data lama dan asumsi biaya. Hasilnya bukan janji hasil berikutnya." }),
  t({ id:"notifikasi", category:"akun", title:"Notifikasi in-app dan Web Push", summary:"Atur pemberitahuan TP, SL, stop, error, dan keamanan.", keywords:"notifikasi lonceng push tp sl error keamanan premium", visual:"bell",
    steps:["Ketuk lonceng di header untuk membuka pusat notifikasi.","Badge menunjukkan jumlah yang belum dibaca.","Ketuk item untuk menandainya dibaca, atau gunakan “Tandai semua dibaca”.","Di Profil → Notifikasi, atur Semua notifikasi dan jenis Take-profit, Stop-loss, Bot berhenti, Error, serta Keamanan.","Web Push perangkat ini khusus Premium dan hanya bekerja bila server, browser, dan izin perangkat mendukung.","Mematikan push di perangkat tetap bisa dilakukan kapan saja."],
    tips:["Notifikasi in-app dan pengaturan jenisnya tersedia untuk semua paket."] }),
  t({ id:"pwa-install", category:"akun", title:"Memasang Tuyul Trader seperti aplikasi (PWA)", summary:"Tambahkan ke layar utama dari browser yang mendukung.", keywords:"pwa install pasang layar utama ios bagikan nanti", visual:"install",
    steps:["Saat prompt “Install Tuyul Trader” muncul, ketuk Install pada browser yang mendukung.","Di iPhone/iPad, gunakan Bagikan → Tambahkan ke Layar Utama → Tambah.","Ketuk Nanti bila belum ingin memasang; prompt ditunda.","Setelah terpasang, buka Tuyul Trader dari ikon layar utama."],
    tips:["PWA tidak mengubah status Live. Eksekusi uang asli tetap terkunci."] }),
  t({ id:"profil-foto", category:"akun", title:"Profil, edit foto, dan identitas", summary:"Ganti foto dan nama; username login tetap tidak berubah.", keywords:"profil edit foto nama username identitas paket langganan keluar", visual:"profile",
    steps:["Di Profil, ketuk foto atau “edit profil”.","Di Pengaturan Profil, ketuk foto untuk memilih gambar baru. Gambar dipotong persegi otomatis.","Username tampil redup karena merupakan identitas login dan tidak diubah di sini.","Ubah Nama maksimal 60 karakter.","Ketuk “Simpan identitas”.","Kartu Paket langganan membuka pilihan paket dan pembayaran.","Tombol Keluar berada di bawah halaman Profil."] }),
  t({ id:"keamanan-password-recovery", category:"akun", title:"Kata sandi dan kode pemulihan", summary:"Ganti kata sandi dan kelola kode pemulihan dengan aman.", keywords:"ganti kata sandi kode pemulihan buat ulang keamanan", visual:"security",
    steps:["Buka Profil → edit profil → Pengaturan Profil.","Pada Ganti kata sandi, isi kata sandi sekarang, kata sandi baru, dan konfirmasi.","Ketuk “Ganti kata sandi”.","Di bagian keamanan, periksa sisa Kode pemulihan yang aktif.","“Buat ulang kode pemulihan” membuat set baru dan menghanguskan kode lama.","Simpan kode baru di pengelola kata sandi atau tempat aman lain."],
    warning:"Jangan membagikan kata sandi, kode pemulihan, API secret, atau kode 2FA kepada siapa pun." }),
  t({ id:"2fa-qr", category:"akun", title:"Mengaktifkan 2FA dengan scan QR", summary:"Hubungkan Google Authenticator/Authy dan konfirmasi kode 6 digit.", keywords:"2fa totp qr authenticator google authy kunci manual matikan", visual:"qr",
    steps:["Buka Pengaturan Profil dan isi “Kata sandi (untuk aksi keamanan di bawah)”.","Pada 2FA (TOTP), ketuk “Aktifkan 2FA”.","Scan QR code dengan Google Authenticator atau Authy.","Bila tidak bisa scan, pilih “Tidak bisa scan? Pakai kunci manual”.","Masukkan 6 digit kode dari aplikasi authenticator.","Ketuk “Konfirmasi kode 2FA”.","Untuk mematikan 2FA, aplikasi meminta kata sandi dan kode verifikasi."],
    tips:["Fitur keamanan tidak dikunci Premium.","Pastikan jam perangkat authenticator akurat bila kode selalu ditolak."] }),
  t({ id:"sesi-data-hapus", category:"akun", title:"Sesi login, riwayat, ekspor data, dan hapus akun", summary:"Cabut sesi lain, unduh data pribadi, atau hapus akun permanen.", keywords:"sesi login cabut riwayat ekspor data pribadi hapus akun permanen", visual:"security",
    steps:["Di Pengaturan Profil, buka Sesi login untuk melihat perangkat ini dan sesi lain.","Ketuk Cabut pada sesi tertentu atau “Cabut semua sesi lain”.","“Riwayat login & keamanan” menampilkan aktivitas terakhir.","“Ekspor data saya (JSON)” mengunduh data pribadi tanpa kata sandi atau secret.","Hapus akun meminta kata sandi dan mengetik username sebagai konfirmasi.","Penghapusan ditolak bila masih ada posisi terbuka."],
    warning:"Hapus akun bersifat permanen. Ekspor data lebih dulu bila masih membutuhkan riwayat." }),
  t({ id:"paket-gratis-premium", category:"paket", title:"Paket Gratis dan Premium", summary:"Kuota Testnet/Live dan fitur lanjutan yang dikunci.", keywords:"paket gratis premium kuota 5 20 feature lock worker web push", visual:"package",
    steps:["Ketuk pill paket di Profil atau kartu Paket langganan.","Paket dasar saat ini: maksimal 5 bot Testnet, 0 Live, backtest sampai 500 candle, analitik dasar 7 hari, ekspor CSV, dan notifikasi in-app. Nilai berlaku mengikuti katalog pemilik di modal ini.","Premium saat ini: maksimal 20 bot Live + 5 bot Testnet, worker 24 jam, backtest lanjutan/walk-forward, analitik lanjutan, ekspor JSON, dan Web Push. Nama, kuota, fitur, harga, dan durasi bisa diubah pemilik; yang berlaku adalah yang tampil di modal Paket langganan.","Kuota Testnet dan Live terpisah.","Fitur keamanan tetap tersedia untuk semua paket."],
    warning:"Premium tidak membuka eksekusi Live saat ini. Live global tetap terkunci dan worker hanya berjalan bila benar-benar terpasang." }),
  t({ id:"trial-live", category:"paket", title:"Trial Live 1 bot selama 3 hari", summary:"Trial sekali per akun dan belum bisa diaktifkan selama Live terkunci.", keywords:"trial live 3 hari sekali aktivasi syarat habis posisi", visual:"trial", badge:"Belum aktif",
    steps:["Trial saat ini memberi kuota 1 bot Live selama 3 hari, sekali per akun; kuota dan durasi berlaku mengikuti katalog pemilik di modal Paket langganan.","Syarat aktivasi tampil pada modal Paket langganan.","Saat ini tombol “Aktifkan Trial Live” nonaktif karena Live global masih terkunci.","Trial tidak terbakar selama belum bisa diaktifkan.","Nanti hitungan baru dimulai setelah Live dibuka, API key Live terverifikasi trade-only, dan pengguna menekan aktivasi final.","Setelah trial habis, bot berhenti membuka transaksi baru; posisi lama tidak dipaksa tutup dan tetap dikawal TP/SL atau ditutup manual."] }),
  t({ id:"pembayaran", category:"paket", title:"Membayar Premium via QRIS atau transfer bank", summary:"Pilih paket, buat invoice, bayar nominal persis, unggah bukti, tunggu verifikasi.", keywords:"pembayaran premium qris transfer bank invoice kode unik bukti nota status", visual:"payment",
    steps:["Buka modal Paket langganan dari Profil.","Pilih paket Premium yang tersedia. Nama, durasi, dan harga diatur pemilik platform.","Pilih metode QRIS atau Transfer bank yang aktif.","Ketuk “Buat invoice”.","Bayar “Total yang harus dibayar persis”, termasuk Kode unik, sebelum Batas waktu bayar 24 jam.","Untuk QRIS, scan gambar merchant atau unduh gambarnya. Untuk transfer, salin nomor rekening dan nominal.","Unggah bukti pembayaran, periksa pratinjau, lalu ketuk “Kirim bukti”.","Pantau status Menunggu pembayaran, Menunggu verifikasi, Disetujui, Ditolak, atau Dibatalkan."],
    tips:["Satu akun hanya punya satu invoice pending.","Bila sudah terlanjur membayar, jangan batalkan invoice; unggah buktinya.","Premium aktif setelah diverifikasi manual dan memperpanjang masa aktif yang masih berjalan."],
    warning:"Bila paket atau metode belum dikonfigurasi pemilik, checkout menampilkan belum tersedia. Tidak ada checkout otomatis/payment gateway saat ini." }),
  t({ id:"deposit-withdraw-binance", category:"paket", title:"Deposit dan withdraw dana Live di Binance", summary:"Tuyul tidak menampung saldo trading; dana tetap di akun Binance pengguna.", keywords:"deposit withdraw withdrawal binance dana live custody trade only api", visual:"wallet", badge:"Live terkunci",
    steps:["Pembayaran langganan ke pemilik platform terpisah dari dana trading.","Top Up paper hanya modal simulasi dan tidak bisa dicairkan.","Nanti bila Live dibuka, deposit dan withdraw dilakukan langsung melalui akun Binance milik pengguna.","Tuyul tidak menampung saldo trading pengguna.","API key Live nantinya wajib trade-only dengan withdrawal mati.","Sebelum withdraw di Binance, pause bot dan periksa/tutup posisi terbuka lebih dulu."],
    warning:"Saat ini belum ada deposit, withdraw, API key Live, atau order uang asli yang aktif di Tuyul Trader." }),
  t({ id:"troubleshooting", category:"bantuan", title:"Troubleshooting: masalah yang sering terjadi", summary:"Bot tidak trading, saldo tidak muncul, pair tidak ada, invoice tertahan, dan push gagal.", keywords:"troubleshooting masalah bot tidak trading saldo pair invoice push basi error", visual:"help",
    steps:["Bot tidak trading: periksa Pause, Stop Darurat global, kuota bot, harga tidak tersedia, dan apakah strategi memang belum memberi sinyal.","Saldo Testnet tidak muncul: pastikan API key Testnet tersimpan, Tes koneksi berhasil, dan aset dipilih di Pilih Aset.","Pair tidak ada saat buat bot: centang asetnya dulu di Pilih Aset.","Angka bertanda (basi): harga terakhir belum segar; tunggu pembaruan atau periksa koneksi.","Invoice baru tidak bisa dibuat: selesaikan, unggah bukti, atau batalkan invoice pending yang ada.","Web Push tidak aktif: periksa paket Premium, dukungan browser, izin notifikasi, dan konfigurasi server.","Kode 2FA ditolak: periksa jam perangkat dan pastikan kode berasal dari akun Tuyul yang benar."] }),
  t({ id:"faq", category:"bantuan", title:"FAQ singkat", summary:"Jawaban cepat untuk pertanyaan pemula.", keywords:"faq pertanyaan apakah profit aman live premium trial email", visual:"help",
    steps:["Apakah bot menjamin profit? Tidak. Bot dan rekomendasi adalah alat bantu aturan otomatis.","Apakah saldo paper bisa ditarik? Tidak, karena bukan uang asli.","Apakah Premium membuka Live? Belum. Live global tetap terkunci.","Apakah trial hangus bila tombolnya belum bisa ditekan? Tidak.","Apakah perlu email? Tidak. Login memakai username dan kata sandi.","Apakah Short memakai dana sungguhan? Tidak, Short saat ini Short paper.","Apakah fitur keamanan berbayar? Tidak. 2FA, recovery, Stop Darurat, TP/SL, dan tutup manual tidak dikunci Premium."] }),
  t({ id:"glosarium", category:"bantuan", title:"Glosarium istilah trading di aplikasi", summary:"Arti paper, pair, Long, Short paper, TP/SL, RSI, drawdown, dan istilah lain.", keywords:"glosarium istilah paper pair long short tp sl rsi sma momentum volatilitas drawdown expectancy walk forward totp", visual:"book",
    steps:["Paper: simulasi tanpa uang asli. Testnet: dana uji Binance.","Pair: pasangan aset, misalnya BTC/USDT.","Long: posisi yang berharap harga naik. Short paper: simulasi posisi saat harga turun.","TP (Take Profit): target menutup saat profit. SL (Stop Loss): batas menutup saat rugi.","Trailing: pengaman yang mengikuti kenaikan profit lalu mengunci sebagian hasil saat harga berbalik.","SMA5/SMA20: rata-rata harga 5 dan 20 titik. RSI: indikator jenuh beli/jual. Momentum: kekuatan arah gerak. Volatilitas: besar naik-turun harga.","Penurunan Terbesar/drawdown: penurunan terdalam dari puncak hasil.","Expectancy: rata-rata hasil per trade tertutup. Walk-forward: backtest bertahap pada beberapa bagian data.","Kode unik: angka tambahan kecil agar pembayaran manual mudah dikenali. TOTP: kode 2FA 6 digit yang berubah berkala."] }),
  t({ id:"peringatan-risiko", category:"bantuan", title:"Peringatan risiko sebelum memakai bot", summary:"Baca ini sebelum menganggap hasil simulasi sebagai hasil masa depan.", keywords:"risiko disclaimer rugi modal backtest testnet bukan nasihat keuangan", visual:"warning", badge:"Wajib dibaca",
    steps:["Trading kripto berisiko tinggi, termasuk kehilangan seluruh modal.","Hasil paper, Testnet, rekomendasi, dan backtest bukan janji hasil berikutnya.","Bot, indikator, dan rekomendasi bukan nasihat keuangan.","Harga dan kurs bisa tertunda, berbeda dari pasar Live, atau tidak tersedia.","Tick bot dapat tertunda atau gagal, sehingga eksekusi tidak selalu tepat pada harga yang terlihat.","Gunakan modal dan risiko yang benar-benar siap kamu tanggung, dan baca Syarat, Privasi & Disclaimer di Profil."] }),
];

export const TUTORIAL_TOPIC_IDS = new Set(TUTORIAL_TOPICS.map((topic) => topic.id));

function normalize(value: string): string {
  return value.toLocaleLowerCase("id-ID").normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
}

export function filterTutorialTopics(query: string, category: string): TutorialTopic[] {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  return TUTORIAL_TOPICS.filter((topic) => {
    if (category !== "semua" && topic.category !== category) return false;
    if (!words.length) return true;
    const haystack = normalize([
      topic.title,
      topic.summary,
      topic.keywords,
      topic.badge ?? "",
      ...topic.steps,
      ...(topic.tips ?? []),
      topic.warning ?? "",
    ].join(" "));
    return words.every((word) => haystack.includes(word));
  });
}
