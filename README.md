# Tuyul Trader

Dashboard bot trading mobile-first (5 halaman: Dashboard, Transaksi, Bot,
Analitik, Profil) dengan API lokal, database SQLite, dan bot worker terpisah.
Mode bawaan **paper** (simulasi, uang contoh). Integrasi exchange hanya
**Binance Spot Testnet** — tidak ada jalur trading live dan tidak ada
fitur withdrawal.

## Stack

- Web/PWA: Vite + React + TypeScript (`src/web`)
- API: Node.js + TypeScript via tsx, `node:http` tanpa framework (`src/server`);
  di deploy menjadi fungsi serverless Vercel (`api/[...path].js`)
- Bot worker: proses Node persisten terpisah (`src/worker`, siap jalan
  24 jam di VPS — lihat `docs/WORKER-VPS.md`; belum terpasang sampai
  operator menjalankannya). Mode sqlite (lokal/API satu mesin) atau
  supabase (state yang sama dengan deploy Vercel, simpan bersyarat
  versi + lease anti worker dobel + heartbeat/health endpoint).
  Tanpa worker, deploy bergerak lewat tick cron/dashboard. Strategi &
  risk manager murni di `src/shared`, siklus engine bersama di
  `src/server/engine.ts`
- Database lokal: SQLite bawaan Node (`node:sqlite`), file `data/tuyul.db`.
  Database deploy: snapshot state JSONB satu baris di Supabase
  (`tuyul_state`, RLS tanpa policy publik) — lihat bagian Deploy

Catatan arsitektur: rencana awal Next.js diganti Vite SPA karena dashboard ini
aplikasi mobile satu halaman yang bicara ke API lokal, sedangkan bot engine
memang harus proses 24 jam terpisah — SSR Next tidak dibutuhkan dan hanya
menambah beban build. Bentuk modular monolith-nya tetap sama; nanti API/worker
bisa dipindah ke VPS dan web di-deploy statis tanpa mengubah kontrak API
(lihat `CONTRACT.md`).

## Cara menjalankan

Prasyarat: Node.js 22+ (dikembangkan di Node 24).

```bash
npm install
npm run api        # terminal 1: API di http://localhost:8787
npm run worker     # terminal 2: bot worker (paper/testnet)
npm run dev        # terminal 3: web di http://localhost:5173
```

Buka `http://localhost:5173` di browser HP/desktop. Web mem-proxy `/api`
ke API lokal. Database dibuat otomatis saat API pertama jalan (akun awal `nobi`,
modal simulasi/paper Rp10.000.000, tanpa bot/transaksi contoh —
statistik mulai 0 dari trade yang benar-benar terjadi).

Akun & login: daftar terbuka dari layar login (username unik
case-insensitive + kata sandi min. 8 + konfirmasi); tiap akun data
paper/bot/transaksi/settings/kill switch/kredensial testnet-nya
terpisah, akun baru mulai saldo paper bersih Rp10.000.000 tanpa
bot/transaksi contoh. `TUYUL_LOGIN_PASSWORD` adalah kata sandi awal
akun legacy **nobi** (di-hash scrypt, sesi cookie httpOnly; ganti
kata sandi dari Profil, sesi lain akun itu dicabut). State lama
satu-pengguna termigrasi otomatis & idempoten menjadi akun nobi
dengan hash kata sandi yang sama. Data dummy lama akun nobi
dibersihkan satu kali oleh migrasi idempoten (bot/transaksi/posisi/
order contoh dihapus, modal simulasi direset Rp10.000.000) tanpa
menghapus akun, hash kata sandi, sesi, settings, kill switch, atau
kredensial testnet terenkripsi. Tanpa
env itu dan belum ada akun terdaftar, mode lokal jalan tanpa login
(auto-login demo nobi); di mode deploy login wajib dan server
menolak jalan tanpa kata sandi awal akun nobi.

Build produksi web:

```bash
npm run build      # typecheck + vite build ke dist/
npx vite preview   # sajikan hasil build (proxy /api tetap ke :8787)
```

## Mode paper vs testnet

- **Paper (bawaan):** tanpa API key, worker mensimulasikan order dari harga
  realtime publik testnet; bila harga gagal diambil, engine tidak
  trading (tidak ada harga mock/karangan). Semua order tercatat
  `source: "paper"`.
- **Testnet:** isi kredensial Binance **testnet** — cara paling gampang
  dari halaman **Profil → API key Binance Testnet** di aplikasi (tempel
  API Key + Secret Key testnet, Simpan, lalu Tes Koneksi). Key dikirim
  hanya ke API lokal, disimpan **terenkripsi at-rest** (AES-256-GCM) di
  database server, tidak disimpan di browser, dan secret tidak pernah
  ditampilkan lagi (status hanya menampilkan 4 karakter terakhir API
  key). Tombol **Hapus key** menghapusnya dari server. Alternatif lama
  lewat `.env` tetap jalan sebagai fallback; key dari Pengaturan
  diprioritaskan worker di atas env. Worker mengirim signed order ke
  `https://testnet.binance.vision` (base URL dikunci guard; host live
  ditolak). Bila order testnet gagal/tidak tereksekusi, posisi TIDAK
  berubah dan tidak dialihkan ke paper; kegagalan dicatat sebagai
  order failed. Satu-satunya pengecualian Stop Darurat "tutup
  sekarang": penutupan paper berlabel jelas paper-testnet-failed.
  Order yang hasilnya belum diketahui (timeout/NEW/partial terbuka)
  berstatus pending/unknown dan direkonsiliasi tiap tick lewat
  origClientOrderId sebelum gate harga/kurs; bot ditahan dari order
  baru dan tidak bisa dihapus sampai tuntas. Tanpa kredensial/
  dekripsi gagal ada alert + jalur penyelesaian manual di halaman
  Bot (retry rekonsiliasi, atau tandai tidak masuk hanya bila belum
  ada fill + konfirmasi; fill tidak pernah dikarang).

```bash
cp .env.example .env
# opsional: isi BINANCE_TESTNET_API_KEY dan BINANCE_TESTNET_API_SECRET di .env
# (atau input dari halaman Profil di aplikasi)
```

Soal angka realtime vs mockup, apa adanya:

- Modal, statistik, dan transaksi di dashboard adalah
  **simulasi/paper** (modal simulasi Rp10.000.000 + pembukuan trade
  bot yang benar-benar terjadi), bukan uang/saldo exchange asli.
- Setelah key testnet tersimpan, bagian **Saldo Testnet** di dalam kartu saldo/ekuitas Dashboard membaca saldo
  akun Binance Testnet asli lewat signed `GET /api/v3/account`,
  terpisah dari statistik paper. Bila jaringan/geo-block gagal, bagian itu
  menampilkan status gagal — tidak ada angka palsu yang ditampilkan
  sebagai realtime.
- Harga pasar realtime dari publik Binance Testnet; bila gagal,
  `source: "unavailable"` + `price: null` dan engine melewati tick
  bot itu — tidak ada fallback mock.

Master key enkripsi: env `TUYUL_MASTER_KEY` (hex 64 char / base64 32
byte) bila diisi; bila kosong, server membuat file master key lokal
berizin `600` di samping file DB (`data/.tuyul-master-key`, sudah masuk
`.gitignore`; bisa diarahkan lewat `TUYUL_MASTER_KEY_FILE`). File itu +
DB jangan dibagikan/di-commit. Bila master key hilang/berubah, key
tersimpan tidak bisa didekripsi — hapus lalu simpan ulang dari
Pengaturan.

**Soal key live (beneran):** penyimpanan kredensial sudah dirancang
siap diperluas (tabel punya kolom `environment` testnet/live), TAPI
saat ini UI dan engine **testnet saja** — key live tidak diterima untuk
trading dan tidak ada jalur order live. Mengaktifkan live butuh
keputusan eksplisit nobi dulu, plus pengaman tambahan sebelum jalan:
konfirmasi mode live yang jelas, key trade-only **tanpa withdrawal**
(+ IP whitelist bila bisa), batas risiko/modal yang ketat, dan kill
switch yang teruji. Tanpa itu semua, live tetap mati.

Aturan keamanan:

- `.env` hanya di server/worker, tidak pernah di frontend, tidak di-commit
  (sudah di `.gitignore`). Jangan tempel secret ke chat/log/screenshot.
- Pakai key **testnet saja**. Jangan pernah mengisi key akun Binance live.
- Setiap kartu bot (Dashboard & halaman Bot) punya tepat 3 tombol
  aksi sejajar horizontal: **Atur & Detail** (satu blok gabungan
  pengaturan + detail bot), **Pause/Lanjut** (atau **Aktifkan lagi**
  saat terkunci), dan **Stop Darurat**. Stop darurat per bot
  mengunci bot itu (toggle/pause/resume ditolak) sampai tombol
  **Aktifkan lagi** di kartu yang sama ditekan; modal peringatan
  memberi pilihan batal, tutup saat target TP/SL, atau tutup sekarang.
  Kill switch global akun di Profil tetap menghentikan
  semua bot akun.
- Tidak ada panel pantau terpisah: fungsi pantau hidup di dalam
  kartu tiap bot (halaman
  Bot dan Dashboard) punya grafik pergerakan bot itu sendiri:
  riwayat klines 1m Binance Testnet 60 candle, lalu harga kini
  dipolling tiap 1 detik (hanya saat tab terlihat dan kartu masuk
  layar) dan disambungkan ke garis, lengkap harga terakhir,
  perubahan % 60 menit, sumbu harga/waktu, penanda
  beli/jual/tahan/pause/stop darurat, dan aksi terakhir bot itu.
- Semua angka terkait pergerakan bot ikut berubah realtime tanpa
  refresh manual: Dashboard (ekuitas, profit, Profit/Loss bot) dan halaman
  Bot polling 1 detik, Transaksi dan Analitik 2 detik, Profil dan
  saldo Testnet 5 detik. Polling hanya GET baca-saja (snapshot
  tidak dimutasi), berhenti saat tab tersembunyi, dan angka berubah
  di tempatnya tanpa flicker loading. Harga tidak tersedia =
  angka Profit/Loss ditandai basi, grafik menampilkan status tidak
  tersedia, bukan garis karangan.
- Layout kartu padat informasi: identitas -> status -> angka kunci
  (label kecil di atas nilai dalam grid sejajar) -> grafik -> aksi
  terakhir -> 3 tombol aksi. Tanpa font bold.

Variabel env lengkap ada di `.env.example`.

## Deploy (Vercel + Supabase)

Target: frontend Vite + API serverless di Vercel (HTTPS), state
persisten di Supabase proyek yang sudah ada. Vercel serverless tidak
punya disk/SQLite persisten dan worker 24 jam tidak jalan di sana,
jadi state disimpan sebagai snapshot JSONB satu baris di tabel
`tuyul_state` dan bot bergerak lewat tick cron + tick saat dashboard
dibuka.

Urutan langkah:

1. **Migrasi Supabase** — buka Supabase dashboard proyek
   `bfwtjoznirrnkkpzunzo` → SQL Editor → jalankan
   `supabase/migrations/0001_tuyul.sql` lalu
   `supabase/migrations/0002_tuyul_images.sql` (idempoten; gambar
   QRIS/bukti/avatar di tabel privat terpisah, snapshot hanya
   path/mime/ukuran/sha256). Tabel
   `tuyul_state` RLS aktif tanpa policy publik; hanya service-role
   dari server yang bisa akses.
2. **Import repo ke Vercel** — framework Vite terdeteksi dari
   `vercel.json` (`buildCommand: npm run build:deploy`,
   `outputDirectory: dist`, fungsi `api/[...path].js`, cron harian
   `/api/cron/tick`, rewrite SPA). Node 24.x dari `engines`.
3. **Isi Environment Variables** di Vercel (Production; Preview juga
   bila mau), semua server-only, jangan ada yang berawalan `VITE_`:
   - `SUPABASE_URL=https://bfwtjoznirrnkkpzunzo.supabase.co`
   - `SUPABASE_SERVICE_ROLE_KEY` — dari Supabase Settings → API
     (service-role, bukan anon key)
   - `TUYUL_LOGIN_PASSWORD` — kata sandi awal akun nobi (min. 8
     karakter); setelah login pertama ganti dari Profil, env ini
     lalu diabaikan. Pengguna lain daftar sendiri dari layar login
   - `TUYUL_MASTER_KEY` — hex 64 karakter (`openssl rand -hex 32`);
     wajib, tidak ada file master key di serverless. Jangan diganti
     setelah key testnet tersimpan, atau key tidak bisa didekripsi
   - `TUYUL_CRON_SECRET` dan `CRON_SECRET` — nilai acak panjang yang
     **sama** (Vercel Cron mengirim `Authorization: Bearer CRON_SECRET`)
   - Opsional: `BINANCE_TESTNET_API_KEY`/`BINANCE_TESTNET_API_SECRET`
     (atau input dari Profil), `USD_IDR_RATE`,
     `TUYUL_TICK_MIN_INTERVAL_MS`
4. **Deploy**, buka URL-nya dari HP, login username `nobi` dengan
   kata sandi awal (atau yang sudah diganti), ganti kata sandi di
   Profil, lalu input API key testnet di Profil → API key Binance
   Testnet → Tes koneksi.

Akun, keamanan & notifikasi (tahap 3):

- Daftar wajib persetujuan Syarat/Privasi/disclaimer (versi tercatat
  per akun; akun lama diminta setuju saat login berikutnya).
- Tanpa email: reset kata sandi memakai **kode pemulihan** sekali
  pakai yang ditampilkan sekali saat daftar / dibuat ulang di
  Profil → Keamanan (server hanya menyimpan hash-nya). **Kode
  pemulihan setara kunci akun**: siapa pun yang memegangnya bisa
  mereset kata sandi dan mematikan 2FA. Simpan seperti kata sandi;
  tidak ada pemberitahuan/reset lewat email.
- 2FA TOTP (aplikasi authenticator) opsional di Profil → Keamanan;
  secret terenkripsi master key. Passkey/WebAuthn belum tersedia.
- Daftar sesi + cabut sesi lain, riwayat login/keamanan, ekspor data
  pribadi JSON, dan hapus akun permanen ada di Profil → Keamanan.
- Pusat notifikasi in-app (lonceng header) untuk event take-profit,
  stop-loss, stop, error, dan keamanan, dengan preferensi per jenis
  di Profil → Notifikasi.
- Web Push (fitur Premium; notifikasi keamanan + in-app bebas untuk
  semua paket) opsional tanpa layanan berbayar: isi `VAPID_PUBLIC_KEY`,
  `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` di env server (generate:
  `node scripts/generate-vapid.mjs`). Tanpa VAPID, push dilaporkan
  belum dikonfigurasi dan hanya notifikasi in-app yang berjalan;
  antrean push diproses worker/cron/tick dashboard.
- Paket nyata (satu sumber entitlement di server, katalog
  `entitlement_packages` diedit owner di /ctrl → Katalog Paket dan
  mengalir ke klien/engine/checkout): seed awal Gratis 5 bot
  Testnet/0 Live; Premium manual 20 bot Live + 5 bot
  Testnet (tetap dibatasi `TUYUL_MAX_BOTS_PER_ACCOUNT` per environment
  bila operator memasang batas lebih kecil). Trial Live 1 bot selama
  3 hari sekali per akun, dimulai saat pengguna memilih mengaktifkan
  — tetapi mode Live global masih terkunci, jadi aktivasi trial
  sekarang menjawab 423 dan trial tidak terbakar. Setelah trial
  habis bot tidak membuka transaksi baru; posisi lama tidak dipaksa
  tutup. Exit otomatis hanya berjalan saat tick berjalan
  (dashboard/cron/worker), harga+kurs segar, dan Stop global tidak
  aktif; Pause tidak menghentikan exit, tutup manual/Stop Darurat
  per bot tetap bisa saat Stop global. Kuota/durasi trial mengikuti
  katalog Paket (seed 1 bot/3 hari), bukan angka statis di tutorial. Fitur Premium: worker 24 jam (entry; Gratis Testnet
  di worker exit-only, entry tetap jalan via dashboard/cron),
  backtest lanjutan/walk-forward, analitik lanjutan + periode
  1m/3m, ekspor JSON/rentang >30 hari, Web Push. Keamanan akun dan
  ekspor data pribadi bebas untuk semua paket. Premium lama tanpa
  catatan pemberian admin dimigrasi jadi Gratis. Dashboard platform
  `/ctrl` hanya untuk `TUYUL_ADMIN_USERNAMES` (default akun legacy
  nobi): totals/trial/kuota per pengguna, ubah tier + reset trial
  manual tercatat audit, tanpa data sensitif. Kartu Pengguna berbentuk
  akordeon; tombol Aktifkan paket trial mengikuti status aktif katalog
  Trial yang sama dengan halaman Paket dan hanya memeriksa kesiapan
  dari sisi owner—hitungan tetap dimulai aktivasi final pengguna. Data kontrol wajib
  2FA aktif; owner/admin yang belum mengaktifkannya menyelesaikan
  setup QR + kode verifikasi langsung di `/ctrl`, bukan lewat Profil
  aplikasi klien.
- Pembayaran langganan manual QRIS + transfer bank: owner upload
  gambar QRIS merchant, isi rekening, isi harga + durasi Premium di
  Katalog Paket `/ctrl` (menjadi opsi checkout utama; opsi durasi
  tambahan bisa dibuat di modul pembayaran); data yang
  sama mengalir ke modal langganan klien. Pengguna memilih paket +
  metode, membayar nominal persis berkode unik, mengunggah bukti
  (dikompres di browser, metadata dibuang server, maks 512 KB),
  lalu owner menyetujui/menolak di `/ctrl`. Persetujuan idempoten
  dan memperpanjang Premium dari masa aktif; Premium kedaluwarsa
  otomatis kembali Gratis. Belum ada payment gateway/checkout
  otomatis, dan harga tidak di-hardcode — checkout tampil belum
  tersedia sampai owner mengonfigurasi paket + metode.
- Kuota anti-abuse: bot/akun mengikuti tier di atas,
  total akun (default 500, `TUYUL_MAX_ACCOUNTS`), sesi/akun (10),
  perangkat push/akun (5), plus rate limit login/daftar/reset per IP.
- Header CSP + pemeriksaan Origin/CSRF eksplisit untuk request mutasi.

Batasan deploy yang jujur:

- Cron Vercel Hobby terbatas (jadwal di `vercel.json` harian
  `0 0 * * *` UTC). Di luar itu bot paper bergerak saat dashboard
  dibuka (tick ter-throttle default 2 detik) — bukan bot 24 jam
  realtime. Untuk 24 jam sungguhan jalankan worker di VPS
  (`docs/WORKER-VPS.md`, mode supabase); worker siap jalan tetapi
  tidak terpasang otomatis oleh deploy ini.
- Binance testnet bisa ter-geo-block dari region server Vercel
  tertentu; harga lalu tidak tersedia (engine tidak trading) dan
  saldo/tes koneksi testnet melaporkan gagal apa adanya. Region
  fungsi bisa diganti di pengaturan Vercel bila itu terjadi.
  Rekomendasi: fungsi Vercel dan Supabase sewilayah (mis. sin1
  Singapura bila Supabase di Singapura) untuk latensi snapshot
  terendah — tetapi region saat ini (fra1) dipilih karena Binance
  Testnet ter-geo-block dari sin1, jadi jangan pindah ke sin1
  sebelum memastikan akses Binance dari region itu; vercel.json
  sengaja tidak diubah di sini.
- State satu baris JSONB memuat semua akun; simpan bersyarat versi
  membuat snapshot basi tidak menimpa yang lebih baru (mutasi
  pengguna diulang otomatis, tick konflik dilewati + dicatat alert).
  Cukup untuk MVP; skala besar perlu PostgreSQL relasional per baris.
- Monitoring/alert operasional in-app di dashboard platform /ctrl
  (`GET /api/ops/status`, khusus owner/admin + 2FA): worker mati/belum jalan,
  cron gagal/basi, Binance error/rate-limit/geo-block, konflik
  snapshot, bot lama tidak tick. Tanpa email/push eksternal.
- Backtest (`POST /api/backtest`) memakai strategi/fee/spread/
  slippage yang sama; hanya close candle, kurs konstan, konfigurasi
  tetap antar-segmen (tanpa optimasi parameter). Default interval
  1m = basis entry live; interval lain dilabeli timescale berbeda
  dan tidak bisa berstatus bukti edge terbukti. TP/SL + ambang
  entry + grid band dibekukan selama run (parameter eksplisit
  persis bot, atau profil dasar strategi+risiko). Gratis limit
  maks 500 candle tanpa walk-forward; Premium limit 2000 +
  walk-forward maks 8 folds.
- Daftar akun terbuka tanpa verifikasi email; reset kata sandi mandiri
  memakai kode pemulihan sekali pakai (bukan email). Rate limit
  daftar/login/reset per IP. Admin terbatas hanya untuk tier manual
  (di atas); username legacy nobi dicadangkan dan tidak bisa
  didaftarkan ulang setelah akun pemilik dihapus.

## Tes

```bash
npm test           # tes strategi, risk, guard testnet, dan API (node:test)
npm run smoke      # smoke test endpoint utama dengan DB sementara
```

## Batasan saat ini

- Multi-akun username + kata sandi, data terisolasi per akun; admin
  lewat dashboard platform /ctrl (paket/pembayaran/pengguna/ops,
  wajib 2FA). Belum ada verifikasi email; reset kata sandi mandiri
  memakai kode pemulihan sekali pakai.
  Tidak ada seed dummy untuk akun mana pun; semua akun mulai modal
  simulasi bersih Rp10.000.000 tanpa bot/transaksi. Key testnet dari env server hanya
  fallback akun nobi — akun lain wajib key sendiri dari Profil.
- Harga publik testnet bisa ter-geo-block dari sebagian jaringan; saat
  itu harga tidak tersedia dan engine tidak trading. Signed order + tes koneksi testnet
  belum teruji live sampai key testnet diisi (Pengaturan/`.env`) dan
  jaringan mengizinkan — dari VM pengembangan, testnet.binance.vision
  ter-geo-block sehingga tes koneksi melaporkan gagal apa adanya.
- Konversi USD→IDR memakai kurs Frankfurter (referensi ECB harian,
  cache 15 menit, tanggal referensi maks 5 hari, sanity
  Rp5.000–50.000, negative cache kegagalan 30 detik);
  `USD_IDR_RATE` override eksplisit operator (sanity sama; isi
  `USD_IDR_RATE_SET_AT` agar umurnya jujur dan override >7 hari
  ditolak). Umur kurs tampil di Dashboard/halaman Bot. Harga maks
  berumur 15 detik untuk keputusan, lompatan >25% dari sampel
  terakhir ditolak sebagai data tidak waras, dan order MARKET
  dibatalkan bila harga bergerak melewati batas deviasi sejak
  keputusan (entry 1%, exit 3%). Kurs/harga gagal/basi = tick
  dilewati, tanpa angka karangan. Angka
  uang tampil persis (tanpa pembulatan ringkas jt/rb) supaya modal
  kartu/detail/form selalu sama; ekuitas paper = modal disetor +
  profit terealisasi + belum terealisasi posisi terbuka pada harga
  testnet kini.
- Strategi scalping/DCA/grid versi sederhana untuk paper/testnet; bukan
  saran keuangan dan belum tentu profit. TP adalah target profit
  **bersih** setelah fee + spread/slippage keluar, SL jarak harga
  **kotor** protektif dari harga pokok (rugi bersih estimasi = SL +
  biaya keluar ±0,13% baseline); TP/SL manual minimal 0,25% (lantai
  biaya roundtrip), rasio reward/risk bersih + risiko maks per trade
  (% modal dan Rp) tampil di Atur & Detail. Ukuran order berbasis
  target kerugian bersih per trade (SL melebar = ukuran mengecil,
  cap per strategi/risiko + cap modal episode + cap korelasi
  pair/arah akun). Grid memakai tranche nyata per level dengan
  spacing kelipatan band dan exit band syarat untung bersih minimum;
  DCA maks 5 tranche/episode dengan filter downtrend dan berhenti
  averaging setelah partial TP. Cooldown berbasis waktu: 60 detik
  setelah buka, 5 menit setelah TP, 15 menit setelah SL (exit tidak
  pernah diblokir). Live tetap terkunci.
- Timescale & risk tahap 4: entry/add live hanya dievaluasi saat
  candle 1 menit tertutup (indikator momentum8/SMA5/20/RSI14/vol14
  dari close 1m ber-timestamp; gap/basi me-reset riwayat, bukan
  momentum semu), exit protektif tetap tiap tick ±2 detik.
  Volatilitas candle dipisah dari aproksimasi volatilitas tick
  untuk biaya eksekusi. Profil entry/grid dibekukan selama episode
  posisi terbuka. Ekuitas/eksposur/reservasi modal/batas rugi
  harian memakai mark-to-market (unrealized loss mengurangi
  ekuitas; eksposur short = buyback kini; harga basi memblokir
  entry/buat bot/kenaikan modal secara jujur, exit tetap boleh).
  Order melewati sisa cap 80/40/60% dipotong (clip) ke sisa cap
  selama ≥ notional minimum. Drawdown bot = peak-to-trough ekuitas
  MTM (puncak persisten; reset baseline setelah 24 jam terblokir
  flat). Saat posisi terbuka strategi/risiko/TP-SL terkunci dan
  modal tidak bisa di bawah deployed.
- Lokal: worker dan API berbagi file SQLite yang sama (kunci tick
  per bot lintas proses + saveState bersyarat versi). Deploy:
  snapshot JSONB Supabase satu baris untuk semua akun — dimuat/
  dihidrasi/disimpan utuh tiap request, jadi retensi snapshot
  memangkas audit keputusan (1.500), audit non-keamanan (5.000),
  order terminal per bot (500; pending tidak pernah dipangkas),
  notifikasi per akun (200), dan transaksi sisi-buka tertua per
  akun (5.000). Transaksi tertutup adalah buku besar Profit/Loss
  dan tidak dipangkas, jadi snapshot tetap tumbuh seiring ledger;
  batas jujur arsitektur ini adalah skala MVP — skala banyak user
  perlu PostgreSQL relasional per baris + queue. Snapshot pertama
  insert-if-absent (bukan upsert), gambar content-addressed diunggah
  aditif sebelum snapshot dan yatimnya dipangkas setelah snapshot
  sukses + grace 1 jam, dan worker menolak skema snapshot lebih
  baru dari binernya (perbarui worker bersamaan deploy). Tick cron
  beranggaran 20 detik (fungsi 30 detik) dengan paralel antar-akun
  terbatas; bot satu akun sekuensial, bot belum mulai ditunda tick
  berikut.

## Analitik, ekspor & UX tahap 4

- Label tampil keuntungan/kerugian memakai **Profit/Loss**.
- Analitik Gratis hanya 7 hari dasar; analitik lanjutan Premium:
  kurva ekuitas (topup dipisahkan dari Profit/Loss,
  unrealized hanya titik terakhir harga kini), benchmark BTC
  buy-and-hold dari candle Binance Testnet bila tersedia (gagal =
  tidak tersedia, tidak dikarang), expectancy, rata-rata win/loss,
  median, holding time FIFO, Profit/Loss per strategi/bot, distribusi
  trade tertutup, dan ringkasan posisi terbuka.
- Transaksi: filter tanggal Asia/Jakarta + ekspor mengikuti
  filter/jenis/aset/tanggal (`GET /api/transactions/export`).
  Gratis CSV rentang maks 30 hari kolom dasar; JSON/rentang panjang
  Premium. Ekspor data akun selalu bebas.
- Bot: cari/filter status-strategi/sortir,
  tutup posisi 25%/50%/100% dari Atur & Detail, tampilan reservasi
  modal + posisi terbuka, panduan Mode Pemula yang bisa disembunyikan.
- Deep-link tab/bot lewat hash, mis. `#tab=analitik` atau
  `#tab=bot&bot=123`.


## Data pasar mainnet read-only & bukti edge

Backtest bisa memilih data Binance mainnet publik
(`data-api.binance.vision`, GET klines/ticker/exchangeInfo saja,
tanpa API key/tanda tangan) atau testnet. Ini **bukan** jalur
trading Live: order Live tetap terkunci dan guard testnet tidak
berubah. `MARKET_DATA_SOURCE=testnet` adalah default harga
paper/worker; `mainnet` hanya memengaruhi bot paper tanpa key
testnet (bot ber-key tetap harga/filter testnet agar konsisten
dengan order testnet). Bila jaringan/geo-block membuat mainnet
tidak terjangkau, hasil dilaporkan `unavailable`/fallback testnet
berlabel jelas — data tidak dikarang. Metrik backtest, Monte Carlo,
dan gerbang bukti edge hanya mengukur bukti; bukan klaim strategi
menguntungkan.
