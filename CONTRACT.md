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
Auth satu pengguna: kata sandi awal env TUYUL_LOGIN_PASSWORD (hash scrypt
di auth_user, env diabaikan setelah seed), sesi cookie httpOnly+Secure+
SameSite=Lax (hash token di sessions), rate-limit login gagal per IP.
Semua endpoint wajib sesi bila auth aktif, kecuali health, auth/me,
auth/login, auth/logout, dan cron/tick (secret). Auth aktif bila mode
deploy / env kata sandi terisi / auth_user sudah ada; lokal tanpa env
boleh tanpa login. Mode deploy tanpa kata sandi awal = server menolak.
- GET /api/auth/me -> {authenticated,authRequired}
- POST /api/auth/login {password} -> {ok,authenticated,authRequired} + Set-Cookie; salah 401, terkunci 429
- POST /api/auth/logout -> {ok,authenticated:false} + cookie dihapus
- POST /api/auth/change-password {currentPassword,newPassword} -> {ok} (sesi lain dicabut)
- GET|POST /api/cron/tick (Authorization Bearer TUYUL_CRON_SECRET/CRON_SECRET atau x-cron-secret) -> TickSummary
- POST /api/engine/tick {} (sesi, throttle TUYUL_TICK_MIN_INTERVAL_MS default 60 dtk) -> TickSummary+{skipped} | {ok,skipped:true,reason:"throttle",nextInMs}
- GET /api/testnet-balance -> {configured,ok,source,balances:[{asset,free,locked,total}],message,ts} saldo testnet asli, terpisah dari paper; gagal = ok:false balances:[]
- GET /api/health -> {ok:true, app:"Tuyul Trader", mode:"paper"|"testnet", killSwitch:boolean}
- GET /api/dashboard -> {user:{name,balanceIdr}, profitTodayIdr, profitTodayPct, totalProfitIdr, totalProfitPct, winRate, totalTrades, activeBots, performance:[{label,valueIdr}], bots:[Bot], activity:[Activity]}
- GET /api/transactions?filter=all|buy|sell|profit|loss -> {summary:{profitTodayIdr,count,profitCount,lossCount}, items:[Tx]}
- GET /api/bots -> {bots:[Bot], summary:{total,active,totalPnlIdr}}
- POST /api/bots {pair,strategy:"scalping"|"dca"|"grid",capitalIdr,risk:"rendah"|"sedang"|"tinggi"} -> 201 {bot}
- PATCH /api/bots/:id {capitalIdr?,risk?,strategy?} -> {bot}
- POST /api/bots/:id/toggle -> {bot}
- DELETE /api/bots/:id -> {ok:true}
- GET /api/analytics?period=7d|1m|3m -> {period,totalProfitIdr,totalProfitPct,series:[{label,valueIdr}],winRate,totalTrades,maxDrawdownPct,profitFactor,profitByPair:[{pair,profitIdr}],allocation:[{pair,pct}]}
- GET /api/profile -> {name,tier,balanceIdr,exchangeConnected:boolean,exchangeCredentials:CredentialStatus,mode,settings:{notifications:boolean,maxRiskPct,maxDrawdownPct}}
- GET /api/exchange-credentials -> CredentialStatus + {mode}
- POST /api/exchange-credentials {apiKey,secretKey} -> CredentialStatus + {mode} (simpan terenkripsi; environment selain 'testnet' ditolak 400)
- DELETE /api/exchange-credentials -> {ok,deleted} + CredentialStatus + {mode}
- POST /api/exchange-credentials/test -> {ok,message,environment:'testnet',source} (signed GET account, tanpa order; gagal = ok:false)
CredentialStatus = {configured:boolean,source:'settings'|'env'|null,environment:'testnet',apiKeyLast4:string|null} — secret/key penuh tidak pernah dikembalikan.
- PATCH /api/settings {notifications?,maxRiskPct?,maxDrawdownPct?} -> {settings}
- POST /api/topup {amountIdr} -> {balanceIdr}
- POST /api/kill-switch {enabled:boolean} -> {killSwitch:boolean}
- GET /api/market/:symbol -> {symbol,price,source:"binance-testnet"|"mock",ts}
Error: {error:string} + status 4xx. Validasi input wajib.

Bot = {id,pair,strategy,capitalIdr,risk,status:"aktif"|"jeda",pnlPct,pnlIdr,winRate}
Tx = {id,pair,side:"BUY"|"SELL"|"STOP_LOSS",amountIdr,priceIdr,createdAt}
Activity = {id,text,detail,amountIdr|null,createdAt}

## DB
Lokal: SQLite file data/tuyul.db. Deploy Vercel: snapshot seluruh tabel
sebagai JSONB satu baris di Supabase public.tuyul_state(id=1) via REST
service-role (SUPABASE_URL+SUPABASE_SERVICE_ROLE_KEY server-only, RLS
aktif tanpa policy publik, migrasi supabase/migrations/0001_tuyul.sql);
tiap request hidrasi SQLite in-memory -> handler sama -> simpan snapshot
bila mutasi. Master key di deploy wajib env TUYUL_MASTER_KEY.
Tabel: users, bots, positions, orders(idempotency_key UNIQUE), transactions,
settings, audit_log, exchange_credentials(environment PK 'testnet'|'live',
api_key_enc, secret_enc, api_key_last4 — AES-256-GCM; hanya baris 'testnet'
yang dipakai, live belum diaktifkan), auth_user(password_hash scrypt),
sessions(token_hash), login_attempts(ip_hash), engine_state(history_json,
realized_pnl_idr). Seed demo/paper jelas: user nobi, saldo Rp25.420.000,
3 bot (BTC/USDT scalping aktif, ETH/USDT dca aktif, SOL/USDT grid jeda),
transaksi contoh. Seed hanya bila DB kosong.

## Worker / tick
Lokal proses terpisah `npm run worker`; deploy endpoint tick cron/dashboard.
Keduanya menjalankan runEngineTick yang sama (src/server/engine.ts).
Loop lokal tiap WORKER_INTERVAL_MS (default 15000):
cek kill switch di settings -> berhenti trading; untuk tiap bot aktif ambil harga
(Binance testnet public, fallback mock berlabel), strategi murni di
src/shared/strategy.ts memutuskan buy/sell/hold, risk manager di
src/shared/risk.ts memvalidasi (modal per bot, max drawdown, stop-loss),
order paper dicatat idempotent (key unik per bot+interval+side), transaksi +
audit log ditulis. Signed order testnet HANYA bila key testnet terisi —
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
