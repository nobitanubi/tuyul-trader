# Tuyul Trader — Kontrak Antar-Modul (koordinator)

Nama produk tampil: **Tuyul Trader** (folder tetap tradebot-ai).
Stack: Vite + React + TypeScript (web), Node.js + TypeScript via tsx (API & worker),
SQLite bawaan Node (`node:sqlite`), tes `node:test`. Alasan bukan Next.js:
dashboard ini SPA mobile + API/worker terpisah; Next menambah beban build/SSR yang
tidak dibutuhkan dan worker tetap proses terpisah. Dokumentasikan di README.

## Kepemilikan file (jangan sentuh wilayah agen lain)
- Frontend: `src/web/**`, `index.html`, `vite.config.ts`
- Backend/API+DB: `src/server/**`
- Engine/strategi/risk: `src/worker/**`, `src/shared/strategy.ts`, `src/shared/risk.ts`, `src/shared/binance.ts`
- QA/keamanan: `tests/**`, `.env.example`, `.gitignore`
- Koordinator: `package.json`, `tsconfig*.json`, `README.md`, integrasi akhir.

## API (base http://localhost:8787 lokal / origin yang sama di deploy, JSON)
Auth multi-akun: akun = users(username unik lower-case, password_hash
scrypt). Daftar terbuka username 3-30 [a-z0-9_.-] + kata sandi min 8 +
konfirmasi; duplikat 409. Akun legacy nobi: kata sandi awal env
TUYUL_LOGIN_PASSWORD (env diabaikan setelah hash ada); state lama
(auth_user/settings/kredensial/sesi global) termigrasi idempoten jadi
milik nobi, hash sama. Sesi cookie httpOnly+Secure+SameSite=Lax
(hash token + user_id di sessions), rate-limit login gagal & daftar
per IP. Semua endpoint data ter-scope akun sesi (bot akun lain = 404);
settings/killSwitch/kredensial per user_id; key env hanya fallback
nobi. Endpoint wajib sesi bila auth aktif, kecuali health, auth/me,
auth/login, auth/register, auth/logout, cron/tick (secret). Auth aktif
bila mode deploy / env terisi / ada akun berkata sandi; lokal tanpa
keduanya auto-login demo nobi. Mode deploy tanpa kata sandi awal nobi
= server menolak.
- GET /api/auth/me -> {authenticated,authRequired,username}
- POST /api/auth/register {username,password,confirmPassword} -> 201 {ok,authenticated,authRequired,username} + Set-Cookie; akun baru saldo paper Rp10.000.000 bersih
- POST /api/auth/login {username,password} -> {ok,authenticated,authRequired,username} + Set-Cookie; salah 401 generik, terkunci 429
- POST /api/auth/logout -> {ok,authenticated:false} + cookie dihapus
- POST /api/auth/change-password {currentPassword,newPassword} -> {ok} (sesi lain akun itu dicabut)
- GET|POST /api/cron/tick (Authorization Bearer TUYUL_CRON_SECRET/CRON_SECRET atau x-cron-secret) -> TickSummary
- POST /api/engine/tick {} (sesi; hanya bot akun login, throttle per akun TUYUL_TICK_MIN_INTERVAL_MS default 5 dtk) -> TickSummary+{skipped} | {ok,skipped:true,reason:"throttle",nextInMs}; cron tick menjalankan bot semua akun, kill switch/kredensial per pemilik
- GET /api/testnet-balance -> {configured,ok,source,balances:[{asset,free,locked,total}],message,ts} saldo testnet asli, terpisah dari paper; gagal = ok:false balances:[]
- GET /api/health -> {ok:true, app:"Tuyul Trader", mode:"paper"|"testnet", killSwitch:boolean}
- GET /api/dashboard -> {user:{name,balanceIdr}, profitTodayIdr, profitTodayPct, totalProfitIdr, totalProfitPct, winRate, totalTrades, activeBots, performance:[{label,valueIdr,startAt}] (24 bucket profit terealisasi per jam, 24 jam terakhir Asia/Jakarta, label "HH.00"), performance24h:{totalIdr,totalPct,best:{label,valueIdr},worst:{label,valueIdr},currentHourLabel,bots:[{botId,pair,strategy,totalIdr,valuesIdr[24]}]}, bots:[Bot], activity:[Activity]}
- GET /api/transactions?filter=all|buy|sell|stop_loss|profit|loss&asset=BTC/USDT&from=YYYY-MM-DD&to=YYYY-MM-DD -> {summary,assets,range,items:[Tx]} (tanggal Asia/Jakarta inklusif)
- GET /api/transactions/export?format=csv|json&filter=&asset=&from=&to= -> unduhan transaksi akun sesi mengikuti filter; CSV BOM+escape, JSON {exportedAt,from,to,filter,asset,count,items}
- GET /api/bots -> {bots:[Bot], summary:{total,active,totalPnlIdr,reservedCapitalIdr,availableCapitalIdr,accountEquityIdr,tier}}
- POST /api/bots {pair,strategy:"scalping"|"dca"|"grid",capitalIdr,risk:"rendah"|"sedang"|"tinggi",takeProfitPct?,stopLossPct?} -> 201 {bot} (TP/SL default dari strategi+risiko)
- PATCH /api/bots/:id {capitalIdr?,risk?,strategy?,takeProfitPct?,stopLossPct?} -> {bot} (TP/SL per bot 0,01–100%, TP>SL, dipakai engine bot itu; risiko diganti tanpa TP/SL eksplisit = TP/SL auto-isi dari strategi+risiko baru+volatilitas bot, edit manual tidak ditimpa kecuali risiko diganti lagi)
- POST /api/bots/:id/toggle -> {bot} (409 bila bot stop darurat terkunci)
- POST /api/bots/:id/pause -> {bot} status jeda (409 bila terkunci)
- POST /api/bots/:id/resume -> {bot} status aktif (409 bila terkunci)
- POST /api/bots/:id/emergency-stop {mode?:"now"|"target"} -> {bot, emergencyClose, closeOnTarget}. mode now (default): emergencyStopped:true, status jeda, terkunci; posisi terbuka ditutup pada harga realtime (long paper/testnet, short paper), emergencyClose berisi arah/harga masuk/harga tutup/Profit/Loss terealisasi atau null bila tanpa posisi; harga tidak tersedia -> 503 tanpa perubahan. mode target (posisi terbuka): bot status jeda + closeOnTarget {takeProfitPct,stopLossPct} dibekukan dari TP/SL per bot saat dipilih, tidak membuka posisi baru, engine memantau exit saja dan menutup posisi saat TP/SL tersentuh lalu emergencyStopped:true/terkunci (kartu warna stop); tanpa posisi langsung stop terkunci. Bot membawa openPosition (arah, harga masuk, harga kini, Profit/Loss berjalan Rp+%) untuk modal peringatan 3 tombol sejajar: batal ikon saja, Tutup saat target, Tutup/Stop sekarang. Pause tidak menutup posisi.
- POST /api/bots/:id/reactivate -> {bot} emergencyStopped:false, status aktif (satu-satunya pembuka kunci stop darurat)
  Semua aksi bot ter-scope akun (bot akun lain 404) + audit log.
- POST /api/bots/bulk {action:"pause"|"resume"|"stop",ids:number[1..50]} -> {action,results:[{id,ok,error?}],bots} (stop = stop darurat sekarang per bot terpilih)
- POST /api/bots/:id/duplicate -> 201 {bot} salin konfigurasi, status jeda, tanpa posisi; kuota tier+reservasi modal ditegakkan
- POST /api/bots/:id/close-position {pct:1..100} -> {bot,closedPosition} tutup manual sebagian/penuh tanpa mengunci bot
- DELETE /api/bots/:id -> {ok:true}
- GET /api/ops/status -> {ok,checkedAt,worker,cron,dashboard,alerts:[{kind,severity,title,message,at,botId?}],recentEvents,thresholds} monitoring operasional khusus pemilik/admin di dashboard platform /ctrl (pengguna biasa 403) (heartbeat worker/cron; alert worker mati/belum jalan, cron gagal/basi, Binance error/rate-limit/geo, konflik snapshot, bot lama tidak tick); baca-saja
- POST /api/backtest {pair,strategy,risk?,interval?,limit?,folds?,capitalIdr?,takeProfitPct?,stopLossPct?} -> metrik backtest candle historis Binance Testnet (strategi/fee/spread/slippage sama, close-only, kurs konstan) + walkForward segmen konfigurasi tetap + assumptions; tidak memutasi state; candle/kurs tidak tersedia 502 jujur
- GET /api/analytics?period=7d|1m|3m -> {period,totalProfitIdr,totalProfitPct,series,equitySeries:[{label,equityIdr,contributedIdr,realizedCumulativeIdr,topupIdr,unrealizedIdr}],equity,benchmark:{available,pair,source,returnPct?,hypotheticalProfitIdr?,note},advanced:{expectancyIdr,averageWinIdr,averageLossIdr,medianClosedIdr,bestClosedIdr,worstClosedIdr,holding,byStrategy,byBot,distribution},openPositions,winRate,totalTrades,maxDrawdownPct,profitFactor,profitByPair,allocation} (benchmark BTC testnet cache 5 mnt, gagal=available:false)
- PATCH /api/profile {name} -> {name,username} (nama tampil 1-60 karakter; username login/paket tidak diubah)
- GET /api/profile -> {name,tier,tierInfo:{key:"gratis"|"premium",label,maxBots,usedBots,remainingBots,grantedAt},isAdmin,balanceIdr,exchangeConnected,exchangeCredentials,mode,settings}
- GET /api/ctrl/overview (admin saja: TUYUL_ADMIN_USERNAMES, default legacy nobi; selain itu 403) -> {totals:{users,premium,bots},users:[{username,tier,tierKey,maxBots,botCount,createdAt,isAdmin}],note} tanpa data sensitif
- PATCH /api/admin/users/:username/tier {tier:"gratis"|"premium"} (admin saja) -> {username,tier,tierInfo}; pemberian manual tercatat audit, tanpa pembayaran. Tier: Gratis maks 5 bot, Premium maks 20 (dibatasi env kuota bila lebih kecil); Premium lama tanpa tier_granted_at dimigrasi Gratis
- GET /api/exchange-credentials -> CredentialStatus + {mode}
- POST /api/exchange-credentials {apiKey,secretKey} -> CredentialStatus + {mode} (simpan terenkripsi; environment selain 'testnet' ditolak 400)
- DELETE /api/exchange-credentials -> {ok,deleted} + CredentialStatus + {mode}
- POST /api/exchange-credentials/test -> {ok,message,environment:'testnet',source} (signed GET account, tanpa order; gagal = ok:false)
CredentialStatus = {configured:boolean,source:'settings'|'env'|null,environment:'testnet',apiKeyLast4:string|null} — secret/key penuh tidak pernah dikembalikan.
- PATCH /api/settings {notifications?} -> {settings} (pengaturan risiko/TP-SL global Profil dihapus; field lain ditolak 400)
- POST /api/topup {amountIdr} -> {balanceIdr}
- POST /api/kill-switch {enabled:boolean} -> {killSwitch:boolean}
- GET /api/market/:symbol -> {symbol,price:number|null,source:"binance-testnet"|"unavailable",ts} (realtime saja, tanpa mock)
- GET /api/bots/:id/activity-chart[?live=1] -> {ts,bot,currentPrice:number|null,priceSource,candles:[{ts,open,high,low,close}],candlesSource,interval:"1m",windowMinutes:60,changePct:number|null,points,events} grafik pergerakan bot itu saja: klines 1m Binance Testnet 60 candle (cache server 15 dtk) + harga kini; ?live=1 polling ringan tanpa klines ulang (candles kosong). Bot akun lain 404. Web: grafik di tiap kartu bot polling harga 1 dtk saat tab terlihat & kartu di viewport, penanda beli/jual/tahan/pause/stop + aksi terakhir; tidak ada panel pantau terpisah.
- POST /api/auth/reset-password {username,recoveryCode,newPassword} -> {ok} (kode pemulihan sekali pakai, sesi dicabut, TOTP mati; rate limit login)
- POST /api/auth/consent {acceptTerms:true} -> {ok,consent} persetujuan Syarat/Privasi versi berlaku (daftar wajib centang; akun lama diminta saat login)
- GET /api/auth/security -> {consent,totp,recoveryCodesRemaining,sessions,loginHistory}; POST /api/auth/recovery-codes {password} -> kode baru sekali tampil; POST /api/auth/totp/setup {password} -> {secret,otpauthUri} sekali tampil, /confirm {code}, /disable {password,code}; login akun ber-TOTP butuh totpCode (atau kode pemulihan) — secret TOTP terenkripsi master key, replay counter ditolak. Passkey belum ada.
- GET /api/auth/sessions · DELETE /api/auth/sessions/:id16 · POST /api/auth/sessions/revoke-others · GET /api/auth/login-history (IP hanya hash)
- GET /api/account/export -> JSON data pribadi akun sesi (tanpa hash kata sandi/secret/token); POST /api/account/delete {password,confirmUsername} -> hapus permanen (409 bila posisi terbuka). Menghapus akun legacy nobi tidak menamai ulang pengguna lain dan tidak men-seed ulang nobi (penanda settings user_id=0); username nobi dicadangkan dari pendaftaran.
- GET /api/notifications?limit= · POST /api/notifications/:id/read · POST /api/notifications/read-all · GET|PATCH /api/notifications/preferences {enabled,take_profit,stop_loss,stop,error,security} · GET /api/notifications/push · POST .../push/subscribe|unsubscribe (Web Push hanya bila VAPID env terisi; outbox diproses akhir tick engine, maks 3 coba)
- GET /api/ops/status + POST /api/backtest: lihat di atas (monitoring tahap 2). Benchmark analitik: cache hanya data pasar BTC; hypotheticalProfitIdr dihitung per akun tiap request.
- GET /api/bot-activity -> {ts,bots:[{id,pair,strategy,status,emergencyStopped,price:number|null,priceSource,lastAction,lastActionAt}],events} pantau aksi bot realtime akun sesi. Tanpa panel pantau terpisah di web (pantau per kartu bot). Polling angka realtime web (semua GET baca-saja, berhenti saat tab tersembunyi, tanpa flicker): Dashboard & Bot 1 dtk, Transaksi & Analitik 2 dtk, Profil & saldo Testnet 5 dtk, grafik per bot 1 dtk + interpolasi tampilan requestAnimationFrame (~16ms/frame, bukan data baru). Kartu bot padat: identitas -> status -> grid angka kunci -> grafik -> aksi terakhir -> tepat 3 tombol sejajar (Atur & Detail satu blok, Pause/Lanjut atau Aktifkan lagi, Stop Darurat); tanpa font bold.
Error: {error:string} + status 4xx. Validasi input wajib.

Bot = {id,pair,strategy,capitalIdr,risk,status:"aktif"|"jeda",emergencyStopped:boolean,takeProfitPct,stopLossPct,closeOnTarget:{takeProfitPct,stopLossPct}|null,pnlPct,pnlIdr,winRate,pnlRealtime,positionDirection:"long"|"short"|null,marketIndicators:{smaFast,smaSlow,rsi,momentumPct,volatilityPct,trend:"naik"|"turun"|"sideways"}|null} (modal persis capitalIdr tersimpan di semua tampilan tanpa pembulatan ringkas; pnlIdr = terealisasi transaksi tertutup bot itu + belum terealisasi posisi terbuka pada harga testnet kini, pnlPct basis capitalIdr terkini; winRate dari transaksi tertutup bot itu; 0 bila belum ada)
Tx = {id,pair,side:"BUY"|"SELL"|"STOP_LOSS"|"SHORT"|"COVER"|"COVER_STOP_LOSS",amountIdr,priceIdr,createdAt} (SHORT buka short paper, COVER tutup short)
Activity = {id,text,detail,amountIdr|null,createdAt}

## DB
Lokal: SQLite file data/tuyul.db. Deploy Vercel: snapshot seluruh tabel
sebagai JSONB satu baris di Supabase public.tuyul_state(id=1) via REST
service-role (SUPABASE_URL+SUPABASE_SERVICE_ROLE_KEY server-only, RLS
aktif tanpa policy publik, migrasi supabase/migrations/0001_tuyul.sql);
tiap request hidrasi SQLite in-memory -> handler sama -> simpan snapshot
bila mutasi. Master key di deploy wajib env TUYUL_MASTER_KEY.
Tabel: users(username unik lower, password_hash scrypt), bots(user_id, emergency_stopped, take_profit_pct, stop_loss_pct — bot lama di-backfill dari TP/SL efektif strategi+risiko+volatilitas sebelumnya, manual tidak ditimpa migrasi),
positions, orders(idempotency_key UNIQUE), transactions(user_id),
settings(PK user_id+key), audit_log(user_id), exchange_credentials
(PK user_id+environment 'testnet'|'live', api_key_enc, secret_enc,
api_key_last4 — AES-256-GCM; hanya 'testnet' dipakai, live belum
diaktifkan), auth_user(cermin legacy nobi), sessions(token_hash,user_id),
login_attempts(ip_hash), register_attempts(ip_hash), engine_state
(history_json, realized_pnl_idr), ops_heartbeats(source+instance_id),
ops_events(kind,severity,user_id,dedupe_key; retensi 30 hari/maks 500), recovery_codes(code_hash), login_history, notifications(user_id,kind,dedupe_key; retensi 200/akun), push_subscriptions(endpoint unik), push_outbox. Semua tabel ini ikut snapshot (SNAPSHOT_TABLES); GET ekspor + GET pertama snapshot lama yang termigrasi ikut menyimpan snapshot agar audit/migrasi menetap. Tidak ada seed dummy: akun awal
nobi & akun terdaftar sama-sama modal simulasi Rp10.000.000 tanpa
bot/transaksi, statistik 0. Migrasi bersih dummy satu kali
(penanda settings dummyCleanedV1) menghapus bot/transaksi/posisi/
order/engine_state lama nobi + reset modal, mempertahankan akun/
hash/sesi/settings/kill switch/kredensial testnet.

## Worker / tick
Worker persisten `npm run worker` (`--once`/`--check`, produksi
`node dist-server/worker/index.js`): mode sqlite lokal atau supabase
(snapshot yang sama dengan Vercel, simpan bersyarat versi, konflik =
tick dibuang tanpa ulang + alert), lease heartbeat anti worker dobel
(instance kedua standby), backoff eksponensial, shutdown rapi,
health `/healthz` opsional localhost. Siap jalan di VPS
(docs/WORKER-VPS.md + deploy/tuyul-worker.service) tetapi tidak
terpasang otomatis. Tanpa worker: tick cron/dashboard. Semuanya
menjalankan runEngineTick yang sama (src/server/engine.ts).
Loop worker tiap WORKER_INTERVAL_MS (default 2000, VPS disarankan 15000):
cek kill switch di settings -> berhenti trading; bot emergency_stopped
dilewati; untuk tiap bot aktif ambil harga realtime Binance testnet
public (gagal = tick bot dilewati, tanpa harga mock), strategi murni di
src/shared/strategy.ts memutuskan buy/sell/hold, risk manager di
src/shared/risk.ts memvalidasi (modal per bot, max drawdown, stop-loss),
order paper dicatat idempotent (key unik per bot+interval+side+arah), transaksi +
audit log ditulis. Scalping/grid dua arah (long + short) dengan konfirmasi
tren SMA/RSI/momentum/volatilitas, profil per aset dari volatilitas terukur aset itu (ambang masuk/TP/SL diskalakan 0,6x–1,8x, TP scalping dasar 0,6% = 2x SL), trailing kunci profit (aktif di ~40% TP, tutup bila mundur ~20% TP dari puncak; puncak persisten di engine_state.peak_pnl_pct), cooldown 3 tick antar pembukaan; tick dashboard ter-throttle default 2 detik;
DCA tetap akumulasi long. Spot testnet tidak bisa short: short selalu
paper (source paper-short), signed order testnet hanya long bila key terisi —
prioritas dari Pengaturan (exchange_credentials terenkripsi, dibaca ulang
tiap tick), fallback env BINANCE_TESTNET_API_KEY/SECRET; base URL dikunci
https://testnet.binance.vision, guard menolak host live. Tanpa key: paper penuh.
Secret tidak pernah dikirim ke frontend / endpoint mana pun.

## Env (server-only, lengkap di .env.example)
Lokal: PORT, DB_PATH, WORKER_INTERVAL_MS. Auth: TUYUL_LOGIN_PASSWORD.
Deploy: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TUYUL_MASTER_KEY (wajib),
TUYUL_CRON_SECRET + CRON_SECRET (nilai sama), TUYUL_TICK_MIN_INTERVAL_MS.
Binance: BINANCE_TESTNET_API_KEY, BINANCE_TESTNET_API_SECRET,
BINANCE_TESTNET_BASE_URL (default testnet, guard), USD_IDR_RATE.

Audit angka realtime: ekuitas paper (dashboard/profil) = modal disetor
(balance_idr awal+topup) + profit terealisasi + belum terealisasi posisi
terbuka harga testnet kini; persen profit/drawdown basis modal disetor
(drawdown basis ekuitas puncak); totalTrades = transaksi tertutup;
profitFactor null bila tanpa loss; alokasi modal persen 1 desimal total
tepat 100,0; bot aktif mengecualikan jeda/stop darurat; kurs USD/IDR
Frankfurter cache 15 mnt (USD_IDR_RATE hanya override eksplisit), gagal
= tick dilewati. TP/SL per bot (form Atur & Detail) dipakai engine bot
itu untuk exit + trailing (arm 40% TP, giveback 20% TP) + freeze tutup
saat target; tidak ada lagi batas risiko/drawdown global Profil.
