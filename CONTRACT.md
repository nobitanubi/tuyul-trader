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
(hash token + user_id di sessions), rate-limit login/reset gagal penghitung terpisah per username (5) DAN per IP (20), clear hanya username sukses, backoff 15 menit→1 jam→24 jam, gagal 2FA/kode pemulihan ikut penghitung yang sama (X-Forwarded-For hanya dipercaya di Vercel/TUYUL_TRUST_PROXY=1, selain itu IP socket; login gagal tetap tercatat walau konflik snapshot final). Semua endpoint data ter-scope akun sesi (bot akun lain = 404);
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
- GET /api/health -> tanpa sesi hanya {ok:true}; dengan sesi {ok:true, app:"Tuyul Trader", mode:"paper"|"testnet", killSwitch:boolean}
- GET /api/dashboard -> {entitlement,user:{name,balanceIdr}, profitTodayIdr, profitTodayPct, totalProfitIdr, totalProfitPct, winRate, totalTrades, activeBots, performance:[{label,valueIdr,startAt}] (24 bucket profit terealisasi per jam, 24 jam terakhir Asia/Jakarta, label "HH.00"), performance24h:{totalIdr,totalPct,best:{label,valueIdr},worst:{label,valueIdr},currentHourLabel,bots:[{botId,pair,strategy,totalIdr,valuesIdr[24]}]}, bots:[Bot], activity:[Activity]}
- GET /api/transactions?filter=all|buy|sell|stop_loss|profit|loss&asset=BTC/USDT&from=YYYY-MM-DD&to=YYYY-MM-DD -> {summary,assets,range,items:[Tx]} (tanggal Asia/Jakarta inklusif)
- GET /api/transactions/export?format=csv|json&filter=&asset=&from=&to= -> unduhan transaksi akun sesi mengikuti filter; CSV BOM+escape, JSON {exportedAt,from,to,filter,asset,count,items}. Gratis: CSV saja rentang eksplisit maks 30 hari kolom dasar; JSON/rentang >30 hari/tanpa rentang Premium 403 {error,entitlement,featureLock}. Ekspor akun selalu bebas
- GET /api/bots -> {bots:[Bot], entitlement, summary:{total,active,totalPnlIdr,reservedCapitalIdr,availableCapitalIdr,accountEquityIdr,tier,entitlement}}
- POST /api/bots {pair,strategy:"scalping"|"dca"|"grid",capitalIdr,risk:"rendah"|"sedang"|"tinggi",takeProfitPct?,stopLossPct?,environment?:"testnet"|"live"} -> 201 {bot} (TP/SL default dari strategi+risiko; environment default testnet, kuota per environment; create Live 423 selama Live global terkunci)
- PATCH /api/bots/:id {capitalIdr?,risk?,strategy?,takeProfitPct?,stopLossPct?,environment?} (environment berubah ditolak 400; sama = no-op) -> {bot} (TP bersih/SL kotor per bot 0,25–100% lantai biaya roundtrip estimasi 0,25%, TP>SL, dipakai engine bot itu; bot lama tersimpan di bawah lantai tetap jalan, lantai hanya menolak buat/edit manual baru; risiko diganti tanpa TP/SL eksplisit = TP/SL auto-isi dari strategi+risiko baru+volatilitas candle 1m bot, edit manual tidak ditimpa kecuali risiko diganti lagi; posisi terbuka: strategi/risiko/TP-SL berubah ditolak 409 (nilai sama no-op), modal turun di bawah max(harga pokok, eksposur MTM) ditolak 409, kenaikan modal dicek reservasi ekuitas MTM dan harga basi 409; exit-only/tutup manual tidak terpengaruh)
- POST /api/bots/:id/toggle -> {bot} (409 bila bot stop darurat terkunci)
- POST /api/bots/:id/pause -> {bot} status jeda (409 bila terkunci)
- POST /api/bots/:id/resume -> {bot} status aktif (409 bila terkunci)
- POST /api/bots/:id/emergency-stop {mode?:"now"|"target"} -> {bot, emergencyClose, closeOnTarget}. mode now (default): emergencyStopped:true, status jeda, terkunci; posisi terbuka ditutup pada harga realtime (long paper/testnet, short paper), emergencyClose berisi arah/harga masuk/harga tutup/Profit/Loss terealisasi atau null bila tanpa posisi; harga tidak tersedia -> 503 tanpa perubahan. mode target (posisi terbuka): bot status jeda + closeOnTarget {takeProfitPct,stopLossPct} dibekukan dari TP/SL per bot saat dipilih, tidak membuka posisi baru, engine memantau exit saja dan menutup posisi saat TP/SL tersentuh lalu emergencyStopped:true/terkunci (kartu warna stop); tanpa posisi langsung stop terkunci. Bot membawa openPosition (arah, harga masuk, harga kini, Profit/Loss berjalan Rp+%) untuk modal peringatan 3 tombol sejajar: batal ikon saja, Tutup saat target, Tutup/Stop sekarang. Pause = jeda entry, exit posisi terbuka tetap dikawal TP/SL/trailing; tidak menutup posisi.
- POST /api/bots/:id/reactivate {confirmCancelCloseOnTarget?} -> {bot} emergencyStopped:false, status aktif (satu-satunya pembuka kunci stop darurat; pada mode Tutup saat target wajib confirmCancelCloseOnTarget:true karena membatalkannya me-resume entry, tanpa konfirmasi 409)
  Semua aksi bot ter-scope akun (bot akun lain 404) + audit log.
- POST /api/bots/:id/close-position {pct:1..100} -> {bot,closedPosition} tutup manual sebagian/penuh tanpa mengunci bot
- DELETE /api/bots/:id -> {ok:true} (409 bila posisi terbuka ATAU order testnet pending/unknown/partial-terbuka belum tuntas — fill tidak boleh yatim)
- POST /api/bots/:id/pending-orders/:orderId/resolve {action:"retry"|"mark-not-executed",confirmNotExecuted?} -> {resolved,pending,message} resolusi manual owner akun bot: retry rekonsiliasi sekarang; mark-not-executed hanya bila belum ada fill diterapkan + konfirmasi eksplisit order tidak pernah masuk Binance (audit pending_order_manual_resolution, fill tidak dikarang). Bot membawa pendingOrders[] + exitOnlyReason (over-kuota/trial habis/worker Gratis); dashboard/bots membawa marketData{usdIdrRate,fxSource,fxDate,fxTs,fxAgeMs,fxReferenceAgeMs}
- GET /api/ops/status -> {ok,checkedAt,worker,cron,dashboard,snapshot:{bytes,thresholdBytes,overThreshold} (ambang env TUYUL_SNAPSHOT_ALERT_BYTES, alert snapshot_large),alerts:[{kind,severity,title,message,at,botId?}],recentEvents,thresholds} monitoring operasional khusus pemilik/admin di dashboard platform /ctrl (pengguna biasa 403) (heartbeat worker/cron; alert worker mati/belum jalan, cron gagal/basi, Binance error/rate-limit/geo, konflik snapshot, bot lama tidak tick); baca-saja
- POST /api/backtest {pair,strategy,risk?,interval?,limit?,folds?,capitalIdr?,takeProfitPct?,stopLossPct?,walkForward?,source?:mainnet|testnet} -> metrik backtest candle historis (default mainnet read-only data-api.binance.vision tanpa key/order; gagal/kurang fallback testnet berlabel 'data testnet, bukan pasar asli'; interval default 1m (basis entry live) /5m/15m/1h/4h/1d timescale berbeda berlabel tidak sebanding + edge tidak bisa terbukti, strategi/fee/spread/slippage sama, TP/SL+entry threshold+grid band beku seluruh run (parameter eksplisit atau profil dasar, dikembalikan takeProfitPct/stopLossPct/tpSlSource/timescale), gap candle reset riwayat indikator, close-only, kurs konstan) + source/sourceLabel/range/edge + assumptions + entitlement; metrik expectancy/PF/DD/Sharpe/Sortino/eksposur/fee+slippage/buy&hold/Monte Carlo seed; Gratis limit<=500, walkForward:true 403; Premium limit<=2000 folds<=8; hanya ringkasan evaluasi edge disimpan (TTL 30 hari, maks 20/akun, hash parameter+rentang); candle/kurs tidak tersedia 502 jujur. Gerbang edge default min 30 trade OOS, Profit/Loss bersih>0, PF>=1.2, DD<=20%, segmen positif>=60%, MC p5>=-20% modal, vs buy&hold risiko-sesuaian/DD jauh lebih kecil (env EDGE_GATE_*); paper/testnet hanya banner, hook Live masa depan wajib terbukti, Live tetap terkunci
- GET /api/analytics?period=7d|1m|3m -> {period,entitlement,featureLock,totalProfitIdr,totalProfitPct,series,equitySeries,equity,benchmark,advanced,openPositions,winRate,totalTrades,maxDrawdownPct,profitFactor,profitByPair,allocation,forwardTests:[per bot forward vs backtest + flag menyimpang, hanya laporan]}. Gratis hanya 7d dasar: advanced/benchmark/equitySeries null + featureLock; 1m/3m Premium 403. Premium lengkap (benchmark BTC testnet cache 5 mnt, gagal=available:false)
- PATCH /api/profile {name} -> {name,username} (nama tampil 1-60 karakter; username login/paket tidak diubah)
- GET /api/profile -> {name,username,tier,tierInfo:{key:"gratis"|"premium",label,maxBots,usedBots,remainingBots,grantedAt,quotas,entitlement},entitlement,balanceIdr,exchangeConnected,exchangeCredentials,mode,settings,security,notifications}. Dashboard/bots/ekspor akun juga membawa entitlement yang sama
- Paket/trial (satu sumber accountEntitlement di src/server/entitlement.ts): katalog data-driven entitlement_packages (ikut snapshot, seed idempoten Gratis Testnet 5/Live 0; Trial Live 1 bot Live 3 hari sekali per akun dimulai saat aktivasi dipilih; Premium Live 20/Testnet 5) diedit owner di /ctrl (nama/deskripsi/kuota/durasi trial/harga-durasi Premium/fitur aman/aktif, audit ctrl.package_updated) dan mengalir ke entitlement/engine/gate/checkout; fitur pengaman tidak bisa dikunci, Gratis tidak bisa dinonaktifkan, menonaktifkan Premium/Trial menghentikan penjualan/aktivasi baru tanpa mencabut user existing; Premium manual tanpa expiry atau prabayar tier_expires_at (kedaluwarsa -> Gratis), trial tidak menambah Premium, env kuota membatasi per environment bila lebih kecil; Premium lama tanpa tier_granted_at dimigrasi Gratis. Entitlement={tier:{key,label,grantedAt,expiresAt,expired},quotas:{testnet:{max,used,remaining,overQuota},live:{...}},trial:{status:available|active|expired|not_applicable,startedAt,expiresAt,resetAt,resetCount,canActivate,packageActive,packageName,buttonAvailable,lockReason,requirements:[{key,label,status}]},live:{globalEnabled:false,globalLocked:true,canCreateLive:false,canExecute:false,reason},features:{worker24,backtestAdvanced,analyticsAdvanced,exportAdvanced,webPush:{allowed,reason}},packages:[katalog 3 paket]}. accountTier lama tetap key/label/grantedAt+maxBots (Gratis 5/Premium 20) + quotas/entitlement. Live global KONSTANTA terkunci (tanpa env toggle): eksekusi/key/host Live tetap terkunci.
- POST /api/entitlement/trial-live/activate (aktivasi final pengguna; tombol klien nonaktif selama canActivate false (Live terkunci/key belum terverifikasi/katalog nonaktif); endpoint langsung tetap 423) -> katalog Trial nonaktif 409, sekarang Live terkunci 423 {error,entitlement,trial} tanpa menulis/membakar trial; trial seeded aktif 200 idempoten tanpa perpanjang. Logika masa depan setelah global dibuka (perubahan kode): Premium tidak konsumsi, expired 409, key Live terverifikasi wajib, update atomik started NULL, expiry = aktivasi + durationDays katalog, audit trial.activated
- PATCH /api/ctrl/packages/:key (gratis|trial|premium, admin saja) -> {package,packages}; harga+durasi Premium katalog tersinkron menjadi satu opsi checkout payment_plans.package_key='premium' (tidak bisa diedit/dihapus terpisah), opsi manual lain = opsi durasi Premium tambahan
- GET /api/ctrl/overview (admin saja: role DB users.role='admin' di-seed dari TUYUL_ADMIN_USERNAMES hanya untuk akun sudah terdaftar, default legacy nobi, daftar username admin env diblokir, wajib 2FA aktif untuk endpoint data /api/ctrl/* + /api/ops/status; pengecualian gate GET /api/ctrl/totp/status + POST /api/ctrl/totp/setup {password} + POST /api/ctrl/totp/confirm {code} hanya owner/admin terautentikasi agar setup selesai langsung di /ctrl (kata sandi wajib untuk membuat QR, kegagalan kata sandi/kode memakai rate limit login yang sama + audit ctrl.totp_*; pengguna biasa 403, belum login 401)) -> {totals:{users,gratis,premium,trialAvailable,trialActive,trialExpired,bots,botsTestnet,botsLive,activeBots},users:[{username,isAdmin,createdAt,tier,tierKey,maxBots,botCount,trial,quotas,features,entitlement,testnetConnected,liveConnected}],ops:{worker,cron,...},system:{liveGlobalEnabled,liveLocked,checkedAt},totals.paymentsPending,packages,audit:[50 ctrl.*/trial.*/payment.* whitelist aktor/target/aksi/waktu/detail aman],note} tanpa saldo/hash/key/last4
- PATCH /api/ctrl/users/:username/tier {tier:"gratis"|"premium"} (admin saja) -> {username,tier,tierInfo,entitlement}; pemberian manual tercatat audit ctrl.tier dan membersihkan tier_expires_at (tanpa kedaluwarsa)
- POST /api/ctrl/users/:username/trial/activate (admin saja) -> cek kesiapan dari katalog Paket yang sama: katalog Trial nonaktif 409, Live global terkunci 423, syarat lain belum terpenuhi 409, semua syarat terpenuhi tetap 409 final_activation_required karena hitungan hanya dimulai aktivasi final pengguna; tidak membakar trial, audit ctrl.trial_activate_blocked; trial sudah aktif 200 idempoten
- POST /api/ctrl/users/:username/trial/reset (admin saja) -> {ok,username,trial,entitlement}; kosongkan started/expires, reset_at terisi, reset_count+1, audit ctrl.trial_reset; 409 bila belum pernah dipakai
- Pembayaran langganan manual (satu sumber src/server/payments.ts; provider='manual', siap gateway nanti tanpa integrasi sekarang): owner mengatur QRIS merchant/rekening/paket prabayar di /ctrl, klien checkout dari modal langganan. Harga/durasi TIDAK di-hardcode: belum dikonfigurasi -> checkout belum tersedia.
- GET /api/payments/config -> {available,note,plans aktif,methods:{qris:{enabled,configured},bank:{enabled,bankName,accountNumber,accountHolder}},pending,entitlement} tanpa gambar QRIS; GET /api/payments/qris-image -> gambar QRIS (auth, hanya bila aktif); GET /api/payments -> riwayat sendiri tanpa gambar bukti
- POST /api/payments {planId,method:'qris'|'bank'} -> 201 {payment} invoice TT-YYYYMMDD-XXXXXX, total=harga+kode unik 1-999 unik antar pending, kedaluwarsa 24 jam bila tanpa bukti; satu pending per user (409 {error,payment}); POST /api/payments/:id/proof {imageDataUrl} bukti PNG/JPEG/WebP maks 512KB dimensi 200-4096, metadata dibuang server, boleh ganti selama pending; POST /api/payments/:id/cancel batal pending sendiri. Bukti user lain 404/tidak terlihat
- GET /api/ctrl/payments (admin) -> {settings tanpa gambar,plans,payments+username,totals}; PATCH /api/ctrl/payments/settings {qrisEnabled,bankEnabled,qrisImageDataUrl|null,bankName,accountNumber,accountHolder}; POST|PATCH|DELETE /api/ctrl/payments/plans[/:id] (plan terpakai hanya dinonaktifkan); GET /api/ctrl/payments/qris-image; GET /api/ctrl/payments/:id/proof; POST /api/ctrl/payments/:id/review {decision,note} approve wajib bukti, idempoten (tidak dobel perpanjangan), perpanjangan dari expiry aktif, Premium manual tanpa expiry tidak diturunkan, audit payment.* tanpa gambar/rekening penuh
- GET /api/exchange-credentials -> CredentialStatus + {mode}
- POST /api/exchange-credentials {apiKey,secretKey} -> CredentialStatus + {mode} (simpan terenkripsi; environment selain 'testnet' ditolak 400)
- DELETE /api/exchange-credentials -> {ok,deleted} + CredentialStatus + {mode}
- POST /api/exchange-credentials/test -> {ok,message,environment:'testnet',source} (signed GET account, tanpa order; gagal = ok:false)
CredentialStatus = {configured:boolean,source:'settings'|'env'|null,environment:'testnet',apiKeyLast4:string|null} — secret/key penuh tidak pernah dikembalikan.
- PATCH /api/settings {notifications?,avatarDataUrl?} -> {settings} (avatar divalidasi/disanitasi validateAndSanitizeImageDataUrl PNG/JPEG/WebP 32-1024px maks 512KB, GIF/animasi/metadata ditolak/dibuang, disimpan di luar snapshot; field lain ditolak 400)
- POST /api/topup {amountIdr} -> {balanceIdr}
- POST /api/kill-switch {enabled:boolean} -> {killSwitch:boolean}
- GET /api/market/:symbol -> {symbol,price:number|null,source:"binance-testnet"|"unavailable",ts} (realtime saja, tanpa mock)
- GET /api/bots/:id/activity-chart[?live=1] -> {ts,bot,currentPrice:number|null,priceSource,candles:[{ts,open,high,low,close}],candlesSource,interval:"1m",windowMinutes:60,changePct:number|null,points,events} grafik pergerakan bot itu saja: klines 1m Binance Testnet 60 candle (cache server 15 dtk) + harga kini; ?live=1 polling ringan tanpa klines ulang (candles kosong). Bot akun lain 404. Web: grafik di tiap kartu bot polling harga 1 dtk saat tab terlihat & kartu di viewport, penanda beli/jual/tahan/pause/stop + aksi terakhir; tidak ada panel pantau terpisah.
- POST /api/auth/reset-password {username,recoveryCode,newPassword} -> {ok} (kode pemulihan sekali pakai, sesi dicabut, TOTP mati; rate limit login)
- POST /api/auth/consent {acceptTerms:true} -> {ok,consent} persetujuan Syarat/Privasi versi berlaku (daftar wajib centang; akun lama diminta saat login)
- GET /api/auth/security -> {consent,totp,recoveryCodesRemaining,sessions,loginHistory}; POST /api/auth/recovery-codes {password} -> kode baru sekali tampil; POST /api/auth/totp/setup {password} -> {secret,otpauthUri} sekali tampil, /confirm {code}, /disable {password,code}; login akun ber-TOTP butuh totpCode (atau kode pemulihan) — secret TOTP terenkripsi master key, replay counter ditolak. Passkey belum ada.
- GET /api/auth/sessions · DELETE /api/auth/sessions/:id16 · POST /api/auth/sessions/revoke-others · GET /api/auth/login-history (IP hanya hash)
- GET /api/account/export -> JSON data pribadi akun sesi (tanpa hash kata sandi/secret/token); POST /api/account/delete {password,confirmUsername} -> hapus permanen (409 bila posisi terbuka). Menghapus akun legacy nobi tidak menamai ulang pengguna lain dan tidak men-seed ulang nobi (penanda settings user_id=0); username nobi dicadangkan dari pendaftaran.
- GET /api/notifications?limit= (termasuk entitlement) · POST /api/notifications/:id/read · POST /api/notifications/read-all · GET|PATCH /api/notifications/preferences {enabled,take_profit,stop_loss,stop,error,security} · GET /api/notifications/push (status+feature, bebas) · POST .../push/subscribe (Premium 403 selain itu; VAPID env wajib; endpoint hanya allowlist fcm.googleapis.com/updates.push.services.mozilla.com/*.notify.windows.com/*.push.apple.com + PUSH_ALLOWED_HOSTS, DNS privat/loopback/link-local ditolak sebelum kirim, redirect ditolak, endpoint akun lain 409) |unsubscribe (bebas). Enqueue/process push hanya Premium kecuali kind security (downgrade = skipped); in-app/keamanan bebas. Outbox diproses akhir tick engine, maks 3 coba
- GET /api/ops/status + POST /api/backtest: lihat di atas (monitoring tahap 2). Benchmark analitik: cache hanya data pasar BTC; hypotheticalProfitIdr dihitung per akun tiap request.
- GET /api/bot-activity -> {ts,bots:[{id,pair,strategy,status,emergencyStopped,price:number|null,priceSource,lastAction,lastActionAt}],events} pantau aksi bot realtime akun sesi. Tanpa panel pantau terpisah di web (pantau per kartu bot). Polling angka realtime web (semua GET baca-saja, berhenti saat tab tersembunyi, tanpa flicker): Dashboard & Bot 1 dtk, Transaksi & Analitik 2 dtk, Profil & saldo Testnet 5 dtk, grafik per bot 1 dtk + interpolasi tampilan requestAnimationFrame (~16ms/frame, bukan data baru). Kartu bot padat: identitas -> status -> grid angka kunci -> grafik -> aksi terakhir -> tepat 3 tombol sejajar (Atur & Detail satu blok, Pause/Lanjut atau Aktifkan lagi, Stop Darurat); tanpa font bold.
Error: {error:string} + status 4xx. Validasi input wajib.

Bot = {id,environment:"testnet"|"live",pair,strategy,capitalIdr,risk,status:"aktif"|"jeda",emergencyStopped:boolean,takeProfitPct,stopLossPct,closeOnTarget:{takeProfitPct,stopLossPct}|null,pnlPct,pnlIdr,winRate,pnlRealtime,positionDirection:"long"|"short"|null,marketIndicators:{smaFast,smaSlow,rsi,momentumPct,volatilityPct,trend,intervalMs:60000,timescaleLabel,sampleCount,lastClosedAt}|null,riskState:{equityIdr,peakEquityIdr,drawdownPct,maxDrawdownPct,drawdownBlockedSince,exposureIdr,deployedCostIdr,priceStale}|null} (modal persis capitalIdr tersimpan di semua tampilan tanpa pembulatan ringkas; pnlIdr = terealisasi transaksi tertutup bot itu + belum terealisasi posisi terbuka pada harga testnet kini, pnlPct basis capitalIdr terkini; winRate dari transaksi tertutup bot itu; 0 bila belum ada)
Tx = {id,pair,side:"BUY"|"SELL"|"STOP_LOSS"|"SHORT"|"COVER"|"COVER_STOP_LOSS",amountIdr,priceIdr,createdAt} (SHORT buka short paper, COVER tutup short)
Activity = {id,text,detail,amountIdr|null,createdAt}

## DB
Lokal: SQLite file data/tuyul.db. Deploy Vercel: snapshot seluruh tabel
sebagai JSONB satu baris di Supabase public.tuyul_state(id=1) via REST
service-role (SUPABASE_URL+SUPABASE_SERVICE_ROLE_KEY server-only, RLS
aktif tanpa policy publik, migrasi supabase/migrations/0001_tuyul.sql);
tiap request hidrasi SQLite in-memory -> handler sama -> simpan snapshot
bila mutasi. Master key di deploy wajib env TUYUL_MASTER_KEY.
Tabel: users(username unik lower, password_hash scrypt, trial_live_started_at/expires_at/reset_at/reset_count), bots(user_id, environment TEXT NOT NULL DEFAULT 'testnet' CHECK testnet/live — bot lama testnet, emergency_stopped, take_profit_pct, stop_loss_pct — bot lama di-backfill dari TP/SL efektif strategi+risiko+volatilitas sebelumnya, manual tidak ditimpa migrasi),
positions, orders(idempotency_key UNIQUE, client_order_id, intent_json, applied_at — niat pending sebelum Binance, status pending/unknown direkonsiliasi via origClientOrderId), transactions(user_id),
settings(PK user_id+key), audit_log(user_id), exchange_credentials
(PK user_id+environment 'testnet'|'live', api_key_enc, secret_enc,
api_key_last4, last_verified_at — AES-256-GCM; hanya 'testnet' dipakai,
live belum diaktifkan; key baru mereset last_verified_at), auth_user(cermin legacy nobi), sessions(token_hash,user_id),
login_attempts(ip_hash), register_attempts(ip_hash), engine_state
(history_json, realized_pnl_idr), ops_heartbeats(source+instance_id),
ops_events(kind,severity,user_id,dedupe_key; retensi 30 hari/maks 500), recovery_codes(code_hash), login_history, notifications(user_id,kind,dedupe_key; retensi 200/akun), push_subscriptions(endpoint unik), push_outbox, edge_evaluations(ringkasan saja), trial_live_key_hashes(hash SHA-256 unik platform). Semua tabel ini ikut snapshot (SNAPSHOT_TABLES); GET ekspor + GET pertama snapshot lama yang termigrasi ikut menyimpan snapshot agar audit/migrasi menetap. Tidak ada seed dummy: akun awal
nobi & akun terdaftar sama-sama modal simulasi Rp10.000.000 tanpa
bot/transaksi, statistik 0. Migrasi bersih dummy satu kali
(penanda settings dummyCleanedV1) menghapus bot/transaksi/posisi/
order/engine_state lama nobi + reset modal, mempertahankan akun/
hash/sesi/settings/kill switch/kredensial testnet.

## Worker / tick
Worker persisten `npm run worker` (`--once`/`--check`, produksi
`node dist-server/worker/index.js`): mode sqlite lokal atau supabase
(snapshot yang sama dengan Vercel, simpan bersyarat versi, konflik =
tick dibuang tanpa ulang + alert), lease singleton + fencing token anti worker dobel
(klaim atomik SQLite/CAS snapshot sebelum tick, heartbeat berkala
memperpanjang lease selama tick panjang, standby tidak menulis
snapshot dan heartbeat standby tidak dihitung hidup, worker lama
yang diambil alih gagal fencing sebelum order), backoff eksponensial, shutdown rapi,
health `/healthz` opsional localhost. Siap jalan di VPS
(docs/WORKER-VPS.md + deploy/tuyul-worker.service) tetapi tidak
terpasang otomatis. Tanpa worker: tick cron/dashboard. Semuanya
menjalankan runEngineTick yang sama (src/server/engine.ts) dengan
source dashboard|cron|worker (+ nowMs untuk tes); TickSummary
menambah source/entryBlocked/exitOnlyBots. Gate entry per
entitlement: Live global terkunci/tanpa entitlement/over-kuota
(peringkat bot per environment)/trial habis -> intent open diblokir
(audit entry_blocked ter-dedupe 1 jam) dan dicek ulang sebelum
execute; close TP/SL/trailing/partial/reversal + tutup manual/
darurat tidak digate paket, tetapi exit otomatis tetap butuh tick berjalan + harga/kurs segar + Stop global tidak aktif (Pause tidak menghentikan exit; tutup manual/darurat per bot tetap bisa saat Stop global). Worker entry 24 jam hanya Premium (bot apa
pun dalam kuota) atau Trial aktif khusus bot Live; Gratis Testnet
di worker exit-only, dashboard/cron Testnet dalam kuota tetap entry.
Pause konsisten semua jalur: bot jeda berposisi selalu dipilih
exit-only (jeda entry, exit TP/SL/trailing dikawal; badge
"Jeda — exit dikawal"), sama seperti entry terblokir gate. Hanya
stop global (beku eksplisit) / Stop Darurat terkunci yang
menghentikan exit otomatis; Stop Darurat + tutup manual per bot
tetap bisa saat stop global, tutup manual tidak mengunci bot.
Grandfather over-kuota tidak dihapus/ditutup paksa.
Loop worker tiap WORKER_INTERVAL_MS (default 2000, VPS disarankan 15000):
cek kill switch di settings -> berhenti trading; bot emergency_stopped
dilewati; untuk tiap bot aktif ambil harga realtime Binance testnet
public (gagal = tick bot dilewati, tanpa harga mock), strategi murni di
src/shared/strategy.ts memutuskan buy/sell/hold, risk manager di
src/shared/risk.ts memvalidasi (modal per bot, max drawdown, stop-loss),
order dicatat idempotent berbasis identitas keputusan/state
(engine:bot:versi-state:siklus-posisi:intent:attempt; versi naik
tiap fill, attempt naik setelah failed terminal, klaim INSERT OR
IGNORE atomik untuk paper+testnet — bukan bucket wall-clock), transaksi +
audit log ditulis. Scalping/grid dua arah (long + short) dengan konfirmasi
tren SMA/RSI/momentum/volatilitas, profil per aset dari volatilitas terukur aset itu (ambang masuk/TP/SL diskalakan 0,6x–1,8x dengan lantai SL 0,25%/TP bersih min 2x lantai; TP scalping dasar bersih 0,6% vs SL kotor 0,3% = rasio bersih ~1,41, impas ~41%). Semantik exit tahap 3: TP/trailing trigger pada Profit/Loss bersih estimasi setelah fee taker 0,10% + spread/slippage keluar (asumsi sama paper/testnet, fill testnet nyata direkonsiliasi), SL trigger kotor protektif tepat pada jaraknya dari harga pokok (rugi bersih estimasi = SL + biaya keluar ±0,125% baseline); trailing aktif di ~40% TP bersih, tutup bila mundur ~20% TP bersih dari puncak bersih, kunci minimum arm-giveback > 0 (gap melewati kunci berlabel jujur batasi rugi); puncak kotor persisten di engine_state.peak_pnl_pct dan di-rebase ke Profit/Loss kini tiap averaging/partial. Sizing berbasis target kerugian bersih per trade/tranche (% modal: scalping/grid 0,12, DCA 0,40 pada risiko sedang; rendah 0,6x, tinggi 1,6x): size = target/(SL+biaya keluar), cap ukuran per strategi+risiko (sedang scalping 25/grid 20/DCA 10% modal), cap modal terpakai episode (grid sedang 60, DCA 40%), notional minimum paper Rp10rb / long testnet ~5 USDT (ditahan, tidak dibesarkan); cap portofolio akun 80% + korelasi pair+arah 40% + satu arah 60% ekuitas MARK-TO-MARKET (unrealized loss mengurangi ekuitas; eksposur long nilai kini/short buyback kini; rugi harian = terealisasi hari ini + unrealized loss; harga MTM basi memblokir entry; order melewati sisa cap di-clip ke sisa cap selama >= notional minimum, di bawahnya ditolak). Reservasi modal bot baru/kenaikan modal terhadap ekuitas MTM yang sama. Drawdown bot peak-to-trough ekuitas MTM: puncak persisten engine_state.equity_peak_idr, batas risiko rendah/sedang/tinggi 5/10/20%, entry terblokir saat tercapai (exit boleh), baseline puncak di-reset setelah 24 jam terblokir flat (engine_state.drawdown_blocked_since, audit bot.drawdown_reset). Timescale: entry/add hanya tick pertama sesudah candle 1m tertutup dari close ber-timestamp engine_state.history_json [{price,tsMs}] rentetan berurutan terakhir (gap/basi reset; legacy number[] hanya dimigrasi dengan anchor updated_at lalu aturan gap berlaku), exit TP/SL/trailing tiap tick; vol indikator per candle 1m, biaya eksekusi memakai konversi aproksimasi vol tick 2 dtk; entry threshold/grid band dibekukan per episode (frozen_*_pct). Grid: level berikutnya hanya deviasi kelipatan band berikutnya (level 2 = 2 band) + spacing ≥1 band dari harga pokok tranche terakhir, tranche nyata qty/harga persisten engine_state.tranches_json (level = jumlah tranche; tutup manual/partial proporsional anti-desync), exit band/TP menutup satu tranche terbaik hanya bila bersih tranche ≥0,05% (band tercapai tapi bersih kurang = tahan berlabel risiko). DCA: jadwal 5 mnt, maks 5 tranche/episode, filter downtrend terkonfirmasi (SMA5<SMA20 + momentum ≤-0,3% + RSI<35, riwayat ≥20) untuk averaging, RSI≥75 menunda beli pertama, tidak menambah setelah partial TP / dekat TP, ukuran dip 1,5x target dalam cap. Cooldown berbasis waktu persisten engine_state.cooldown_until_at: 60 dtk setelah buka, 5 mnt setelah TP/trailing/tutup lain, 15 mnt setelah SL; berlaku entry+averaging termasuk berposisi, exit tidak pernah diblokir. Backtest memakai semantik/sizing/tranche/cooldown yang sama (waktu candle). Tick dashboard ter-throttle default 2 detik; DCA tetap akumulasi long. Spot testnet tidak bisa short: short selalu
paper (source paper-short), signed order testnet hanya long bila key terisi, newClientOrderId deterministik <=36 dari idempotency key, niat pending disimpan (persist snapshot tengah-request di deploy; konflik = batal sebelum Binance), timeout/network/5xx = status unknown bukan failed/paper, tick berikut signed GET origClientOrderId (-2013/-2010 -> failed, terisi diterapkan tepat sekali via applied_at, tanpa order ulang) —
prioritas dari Pengaturan (exchange_credentials terenkripsi, dibaca ulang
tiap tick), fallback env BINANCE_TESTNET_API_KEY/SECRET; base URL dikunci
https://testnet.binance.vision, guard menolak host live. Tanpa key: paper penuh.
Secret tidak pernah dikirim ke frontend / endpoint mana pun.

## Env (server-only, lengkap di .env.example)
Lokal: PORT, DB_PATH, WORKER_INTERVAL_MS. Auth: TUYUL_LOGIN_PASSWORD.
Deploy: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TUYUL_MASTER_KEY (wajib),
TUYUL_CRON_SECRET + CRON_SECRET (nilai sama), TUYUL_TICK_MIN_INTERVAL_MS.
Binance: BINANCE_TESTNET_API_KEY, BINANCE_TESTNET_API_SECRET,
BINANCE_TESTNET_BASE_URL (default testnet, guard), USD_IDR_RATE,
MARKET_DATA_SOURCE=testnet|mainnet (default testnet; mainnet read-only
paper tanpa key, bot ber-key tetap testnet), EDGE_GATE_*,
FORWARD_DEVIATION_PCT=50, PUSH_ALLOWED_HOSTS.

Audit angka realtime: ekuitas paper (dashboard/profil) = modal disetor
(balance_idr awal+topup) + profit terealisasi + belum terealisasi posisi
terbuka harga testnet kini; persen profit/drawdown basis modal disetor
(drawdown basis ekuitas puncak); totalTrades = transaksi tertutup;
profitFactor null bila tanpa loss; alokasi modal persen 1 desimal total
tepat 100,0; bot aktif mengecualikan jeda/stop darurat; kurs USD/IDR
Frankfurter cache 15 mnt (USD_IDR_RATE hanya override eksplisit), gagal
= tick dilewati. TP/SL per bot (form Atur & Detail) dipakai engine bot
itu untuk exit bersih/kotor + trailing bersih (arm 40% TP bersih,
giveback 20% TP bersih) + freeze tutup saat target (TP bersih/SL
kotor); tidak ada lagi batas risiko/drawdown global Profil.
