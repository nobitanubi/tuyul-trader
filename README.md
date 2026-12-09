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
- Bot worker: proses Node terpisah (`src/worker`) untuk lokal; di deploy
  diganti endpoint tick cron/dashboard. Strategi & risk manager murni di
  `src/shared`, siklus engine bersama di `src/server/engine.ts`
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
  ditolak). Bila order testnet gagal, worker mencatat log dan tetap
  mencatat order paper — tidak crash.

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
  **Aktifkan lagi** di kartu yang sama ditekan; posisi tidak dijual
  otomatis. Kill switch global akun di Profil tetap menghentikan
  semua bot akun.
- Tidak ada panel pantau terpisah: fungsi pantau hidup di dalam
  kartu tiap bot (halaman
  Bot dan Dashboard) punya grafik pergerakan bot itu sendiri:
  riwayat klines 1m Binance Testnet 60 candle, lalu harga kini
  dipolling tiap 4 detik (hanya saat tab terlihat dan kartu masuk
  layar) dan disambungkan ke garis, lengkap harga terakhir,
  perubahan % 60 menit, sumbu harga/waktu, penanda
  beli/jual/tahan/pause/stop darurat, dan aksi terakhir bot itu.
- Semua angka terkait pergerakan bot ikut berubah realtime tanpa
  refresh manual: Dashboard (ekuitas, profit, P&L bot) dan halaman
  Bot polling 5 detik, Transaksi dan Analitik 10 detik, Profil dan
  saldo Testnet 15 detik. Polling hanya GET baca-saja (snapshot
  tidak dimutasi), berhenti saat tab tersembunyi, dan angka berubah
  di tempatnya tanpa flicker loading. Harga tidak tersedia =
  angka P&L ditandai basi, grafik menampilkan status tidak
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
   `supabase/migrations/0001_tuyul.sql` (idempoten). Tabel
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

Batasan deploy yang jujur:

- Cron Vercel Hobby terbatas (jadwal di `vercel.json` harian
  `0 0 * * *` UTC). Di luar itu bot paper bergerak saat dashboard
  dibuka (tick ter-throttle default 60 detik) — bukan bot 24 jam
  realtime. Untuk 24 jam sungguhan perlu VPS/worker terpisah.
- Binance testnet bisa ter-geo-block dari region server Vercel
  tertentu; harga lalu tidak tersedia (engine tidak trading) dan
  saldo/tes koneksi testnet melaporkan gagal apa adanya. Region
  fungsi bisa diganti di pengaturan Vercel bila itu terjadi.
- State satu baris JSONB, tulis-menang-terakhir: memuat semua akun,
  request bersamaan persis di detik yang sama bisa saling menimpa.
  Cukup untuk MVP; skala besar perlu PostgreSQL relasional per baris.
- Daftar akun terbuka tanpa verifikasi email/reset kata sandi mandiri;
  rate limit daftar & login per IP. Belum ada role/admin.

## Tes

```bash
npm test           # tes strategi, risk, guard testnet, dan API (node:test)
npm run smoke      # smoke test endpoint utama dengan DB sementara
```

## Batasan saat ini

- Multi-akun username + kata sandi, data terisolasi per akun; belum
  ada role/admin, verifikasi email, atau reset kata sandi mandiri.
  Tidak ada seed dummy untuk akun mana pun; semua akun mulai modal
  simulasi bersih Rp10.000.000 tanpa bot/transaksi. Key testnet dari env server hanya
  fallback akun nobi — akun lain wajib key sendiri dari Profil.
- Harga publik testnet bisa ter-geo-block dari sebagian jaringan; saat
  itu harga tidak tersedia dan engine tidak trading. Signed order + tes koneksi testnet
  belum teruji live sampai key testnet diisi (Pengaturan/`.env`) dan
  jaringan mengizinkan — dari VM pengembangan, testnet.binance.vision
  ter-geo-block sehingga tes koneksi melaporkan gagal apa adanya.
- Konversi USD→IDR memakai kurs Frankfurter (referensi ECB harian,
  cache 15 menit); `USD_IDR_RATE` hanya override eksplisit operator.
  Kurs gagal diambil = tick dilewati, tanpa kurs karangan. Angka
  uang tampil persis (tanpa pembulatan ringkas jt/rb) supaya modal
  kartu/detail/form selalu sama; ekuitas paper = modal disetor +
  profit terealisasi + belum terealisasi posisi terbuka pada harga
  testnet kini.
- Strategi scalping/DCA/grid versi sederhana untuk paper/testnet; bukan
  saran keuangan dan belum tentu profit.
- Lokal: worker dan API berbagi file SQLite yang sama. Deploy: snapshot
  JSONB Supabase satu baris untuk semua akun. Keduanya cocok untuk MVP;
  skala banyak user perlu PostgreSQL relasional + queue (Redis/BullMQ).
