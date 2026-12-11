# Worker Tuyul Trader 24 Jam di VPS

Dokumen ini membuat worker **siap jalan** 24 jam. Worker belum
terpasang di mana pun sampai operator menjalankan langkah di bawah
di VPS miliknya. Live tetap dikunci: worker hanya paper atau
signed order Binance **Testnet**; host live ditolak saat startup.

## Pilih mode state (penting)

| Mode | State | Kapan dipakai |
| --- | --- | --- |
| `supabase` | Snapshot Supabase yang sama dengan deploy Vercel | **Mendampingi aplikasi Vercel** (kasus umum). Worker VPS + dashboard Vercel membaca/menulis state yang sama. |
| `sqlite` | File SQLite lokal | Hanya bila API juga jalan di mesin yang sama dan memakai file DB yang sama. Worker sqlite di VPS terpisah dari Vercel akan membuat state bot **bercabang** — jangan. |

`TUYUL_WORKER_MODE=auto` (bawaan) memilih `supabase` bila
`SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` terisi, selain itu
`sqlite`.

Konkurensi mode supabase aman sejauh arsitektur snapshot: tiap
siklus muat snapshot → tick → simpan **bersyarat versi**. Bila
dashboard/cron/pengguna menyimpan duluan, hasil tick dibuang
(tidak menimpa state baru, tick tidak diulang agar order testnet
tidak dobel) dan kejadian konflik dicatat untuk alert. Dua worker
sekaligus dicegah lease singleton + fencing token: klaim atomik
(SQLite BEGIN IMMEDIATE / CAS snapshot Supabase) sebelum tick,
instance kedua standby dan tidak menulis snapshot, heartbeat
berkala memperpanjang lease selama tick panjang, dan worker lama
yang lease-nya diambil alih gagal fencing sebelum order berikutnya.
Heartbeat standby tidak dihitung hidup (dua standby tidak deadlock
dan health tidak sehat hanya karena standby).

## Prasyarat

- VPS Linux dengan Node.js 24.x (`node --version`).
- Akses keluar HTTPS ke `testnet.binance.vision` (harga/order
  testnet), Supabase (mode supabase), dan Frankfurter (kurs).
  Bila wilayah VPS kena geo-block Binance, alert akan menunjukkannya
  apa adanya; pindah wilayah VPS adalah keputusan operator.
- Kode aplikasi di VPS (git clone repo / salin folder). Dokumen ini
  tidak memuat kredensial apa pun; semua secret diisi operator di
  file env VPS.

## Pasang

```bash
sudo useradd --system --home /opt/tuyul-trader --shell /usr/sbin/nologin tuyul
sudo mkdir -p /opt/tuyul-trader /etc/tuyul-trader
# Salin/clone kode ke /opt/tuyul-trader, lalu:
cd /opt/tuyul-trader
npm ci
npm run build:server   # menghasilkan dist-server/ (termasuk worker)
sudo chown -R tuyul:tuyul /opt/tuyul-trader
```

Server/worker hasil build hanya memakai modul bawaan Node, jadi
runtime tidak butuh `node_modules` — tetapi `npm ci` tetap perlu
untuk build (TypeScript/tsx adalah devDependencies).

## Konfigurasi env

Buat `/etc/tuyul-trader/worker.env` (chmod 600, milik user tuyul).
Isi nilai sendiri; contoh di bawah hanya nama variabel:

```ini
TUYUL_WORKER_MODE=supabase
TUYUL_WORKER_ID=vps-1
WORKER_INTERVAL_MS=15000
TUYUL_WORKER_HEALTH_HOST=127.0.0.1
TUYUL_WORKER_HEALTH_PORT=8788
SUPABASE_URL=<url proyek Supabase yang sama dengan Vercel>
SUPABASE_SERVICE_ROLE_KEY=<service-role key, server-only>
TUYUL_MASTER_KEY=<master key yang sama dengan Vercel>
# Opsional fallback key testnet akun legacy; key per akun dari
# halaman Profil lebih diutamakan. JANGAN isi key live.
# BINANCE_TESTNET_API_KEY=
# BINANCE_TESTNET_API_SECRET=
```

Catatan:

- `TUYUL_MASTER_KEY` wajib sama dengan deploy agar kredensial
  testnet terenkripsi dari Profil bisa dibaca worker.
- Interval 15 detik disarankan untuk VPS (tick 2 detik membebani
  snapshot + rate-limit Binance). Bot scalping tetap dievaluasi
  tiap siklus; ini bukan HFT.
- Jangan commit file env, jangan tempel secret ke chat/log.

Validasi sebelum jalan:

```bash
cd /opt/tuyul-trader
sudo -u tuyul env $(grep -v '^#' /etc/tuyul-trader/worker.env | xargs) \
  node dist-server/worker/index.js --check
```

`--check` memvalidasi konfigurasi + koneksi state dan mencetak
ringkasan JSON tanpa secret. `--once` menjalankan satu siklus
lalu keluar (alternatif cron VPS, mis. tiap menit).

## Jalankan dengan systemd

```bash
sudo cp deploy/tuyul-worker.service /etc/systemd/system/
# Sesuaikan User/WorkingDirectory/EnvironmentFile bila perlu.
sudo systemctl daemon-reload
sudo systemctl enable --now tuyul-worker
sudo systemctl status tuyul-worker
journalctl -u tuyul-worker -f
curl -s http://127.0.0.1:8788/healthz
```

`/healthz` menjawab 200 bila tick terakhir ok dan segar, atau
standby dengan lease leader yang terbukti segar; 503 bila
basi/error/standby tanpa leader segar. Bind hanya localhost; jangan
ekspos ke internet tanpa reverse proxy + autentikasi sendiri.

Alternatif PM2: `pm2 start dist-server/worker/index.js --name
tuyul-worker` dengan env yang sama, lalu `pm2 save`. Pilih salah
satu supervisor saja.

## Monitoring & alert

Halaman **Analitik → Status Operasional** (API `GET
/api/ops/status`) menampilkan heartbeat worker/cron dan alert:

- worker belum pernah jalan / tidak berdenyut / standby,
- cron tick gagal atau basi (saat worker juga tidak hidup),
- Binance error, rate-limit (429/418), geo-block (451),
- konflik snapshot state,
- bot aktif lama tidak tick berhasil
  (`TUYUL_BOT_STALE_MS`, bawaan 15 menit).

Alert in-app saja; tidak ada email/push eksternal. Untuk pantauan
luar, arahkan uptime monitor operator ke `/healthz` lewat jalur
aman (mis. SSH tunnel / jaringan privat).

## Operasi

- **Update:** tarik kode baru → `npm ci && npm run build:server`
  → `sudo systemctl restart tuyul-worker`. Shutdown rapi menunggu
  tick berjalan (maks `TUYUL_WORKER_SHUTDOWN_TIMEOUT_MS`).
- **Dua VPS:** beri `TUYUL_WORKER_ID` berbeda; satu jadi leader,
  lain standby otomatis (tanpa menulis snapshot di mode supabase)
  dan mengambil alih bila lease leader kedaluwarsa melewati
  `TUYUL_WORKER_LEASE_STALE_MS`; fencing token naik saat takeover.
- **Backup:** mode supabase mengikuti backup Supabase; mode sqlite
  backup file `DB_PATH` (+ `-wal`/`-shm`) saat worker berhenti.
- **Rollback:** kembali ke kode sebelumnya, build ulang, restart.
  Skema ops (`ops_heartbeats`, `ops_worker_lease`, `ops_events`) aditif dan ikut
  snapshot; versi lama mengabaikannya.
- **Troubleshooting:** `journalctl -u tuyul-worker -n 100`,
  `curl /healthz`, kartu Status Operasional, lalu cek env
  (`--check`). Error konfigurasi membuat worker keluar dengan
  kode 2 dan pesan jelas; systemd akan me-restart — perbaiki env
  dulu agar tidak loop.
