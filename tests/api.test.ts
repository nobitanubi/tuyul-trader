/**
 * Tes integrasi API Tuyul Trader sesuai CONTRACT.md.
 *
 * Server asli (src/server/index.ts) di-spawn sebagai proses terpisah di
 * port bebas dengan DB SQLite sementara di folder temp; setelah selesai
 * server dimatikan dan DB sementara dihapus. Kredensial Binance testnet
 * sengaja dikosongkan -> server harus jalan mode paper.
 *
 * Asumsi yang dicatat untuk koordinator:
 * - Server membaca PORT dan DB_PATH dari env (sesuai kontrak env).
 * - Simbol market memakai format Binance tanpa garis miring: BTCUSDT.
 * - Input tidak valid dijawab 400 {error:string} (tugas QA menyebut 400;
 *   kontrak menyebut 4xx).
 * - amountIdr transaksi bertanda: positif = profit, negatif = loss
 *   (satu-satunya cara filter profit/loss terbaca dari bentuk Tx kontrak).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let baseUrl = '';
let server: ChildProcess | null = null;
let serverOutput = '';
let tempDir = '';
let dbPath = '';
let createdBotId: string | number | null = null;
let seedBotId: string | number | null = null;
let originalSettings: Record<string, any> | null = null;
// Kata sandi login tes PALSU; server di-spawn dengan auth aktif.
const TEST_PASSWORD = 'kata-sandi-tes-palsu-123';
let sessionCookie = '';

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

interface ApiResponse {
  status: number;
  body: any;
  headers: Headers;
}

async function api(path: string, init: RequestInit = {}): Promise<ApiResponse> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(sessionCookie ? { cookie: sessionCookie } : {}),
      ...(init.headers ?? {}),
    },
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) sessionCookie = setCookie.split(';')[0];
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, headers: res.headers };
}

const post = (path: string, data: unknown) =>
  api(path, { method: 'POST', body: JSON.stringify(data) });
const patch = (path: string, data: unknown) =>
  api(path, { method: 'PATCH', body: JSON.stringify(data) });

function assertNumber(value: unknown, label: string): void {
  assert.equal(typeof value, 'number', `${label} harus number, dapat: ${JSON.stringify(value)}`);
  assert.ok(Number.isFinite(value as number), `${label} harus finite`);
}

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-trader-api-test-'));
  dbPath = join(tempDir, 'tuyul-test.db');

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    DB_PATH: dbPath,
    WORKER_INTERVAL_MS: '60000',
    TUYUL_LOGIN_PASSWORD: TEST_PASSWORD,
  };
  // Mode paper penuh: tanpa kredensial testnet apa pun.
  delete env.BINANCE_TESTNET_API_KEY;
  delete env.BINANCE_TESTNET_API_SECRET;
  delete env.BINANCE_TESTNET_BASE_URL;
  // Mode lokal: bukan deploy Supabase/Vercel.
  delete env.SUPABASE_URL;
  delete env.SUPABASE_SERVICE_ROLE_KEY;
  delete env.VERCEL;
  delete env.CRON_SECRET;

  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: projectRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout?.on('data', (chunk) => { serverOutput += chunk; });
  server.stderr?.on('data', (chunk) => { serverOutput += chunk; });

  const deadline = Date.now() + 20_000;
  let lastError = '';
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(
        `Server berhenti sebelum siap (exit ${server.exitCode}). Output:\n${serverOutput}`,
      );
    }
    try {
      const { status, body } = await api('/api/health');
      if (status === 200 && body?.ok === true) {
        // Auth aktif: login dulu, cookie sesi dipakai semua request berikut.
        const login = await post('/api/auth/login', { username: 'nobi', password: TEST_PASSWORD });
        if (login.status !== 200 || !sessionCookie) {
          throw new Error(
            `Login tes gagal (${login.status} ${JSON.stringify(login.body)}). Output:\n${serverOutput}`,
          );
        }
        return;
      }
      lastError = `health -> ${status} ${JSON.stringify(body)}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server tidak siap dalam 20 detik (${lastError}). Output:\n${serverOutput}`);
});

after(async () => {
  // Pulihkan keadaan sebelum mematikan server (DB memang sementara,
  // tapi kill switch tidak boleh tertinggal aktif bila server gagal mati).
  try {
    if (server && server.exitCode === null) {
      await post('/api/kill-switch', { enabled: false }).catch(() => undefined);
      if (originalSettings) {
        await patch('/api/settings', originalSettings).catch(() => undefined);
      }
    }
  } finally {
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      const exited = await Promise.race([
        new Promise<boolean>((r) => server!.once('exit', () => r(true))),
        new Promise<boolean>((r) => setTimeout(() => r(false), 5_000)),
      ]);
      if (!exited) server.kill('SIGKILL');
    }
    server = null;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
});

describe('API Tuyul Trader', () => {
  it('GET /api/health -> ok, nama aplikasi, mode paper, killSwitch boolean', async () => {
    const { status, body } = await api('/api/health');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.app, 'Tuyul Trader');
    assert.equal(body.mode, 'paper', 'tanpa kredensial testnet mode harus paper');
    assert.equal(typeof body.killSwitch, 'boolean');
  });

  it('GET /api/dashboard -> bentuk kontrak lengkap', async () => {
    const { status, body } = await api('/api/dashboard');
    assert.equal(status, 200);
    assert.equal(typeof body.user?.name, 'string');
    assertNumber(body.user?.balanceIdr, 'user.balanceIdr');
    for (const field of ['profitTodayIdr', 'profitTodayPct', 'totalProfitIdr', 'totalProfitPct', 'winRate', 'totalTrades', 'activeBots']) {
      assertNumber(body[field], `dashboard.${field}`);
    }
    assert.ok(Array.isArray(body.performance), 'performance harus array');
    // Performa 1 Hari: 24 bucket per jam, label jam Jakarta "HH.00".
    assert.equal(body.performance.length, 24, 'performance harus 24 bucket jam');
    for (const point of body.performance) {
      assert.match(point.label, /^\d{2}\.00$/, 'label harus jam HH.00');
      assertNumber(point.valueIdr, 'performance[].valueIdr');
      assert.ok(!Number.isNaN(Date.parse(point.startAt)), 'startAt harus ISO valid');
    }
    for (let i = 1; i < body.performance.length; i++) {
      assert.equal(
        Date.parse(body.performance[i].startAt) - Date.parse(body.performance[i - 1].startAt),
        3_600_000,
        'bucket performance berurutan per 1 jam',
      );
    }
    // Ringkasan 24 jam konsisten dengan deretnya.
    const perfTotal = body.performance.reduce((sum: number, pt: any) => sum + pt.valueIdr, 0);
    assert.equal(body.performance24h.totalIdr, perfTotal);
    assertNumber(body.performance24h.totalPct, 'performance24h.totalPct');
    assert.equal(
      body.performance24h.best.valueIdr,
      Math.max(...body.performance.map((pt: any) => pt.valueIdr)),
    );
    assert.equal(
      body.performance24h.worst.valueIdr,
      Math.min(...body.performance.map((pt: any) => pt.valueIdr)),
    );
    assert.equal(
      body.performance24h.currentHourLabel,
      body.performance[body.performance.length - 1].label,
    );
    // Garis per bot: akun bersih belum punya bot -> daftar kosong.
    assert.deepEqual(body.performance24h.bots, []);
    assert.ok(Array.isArray(body.bots), 'bots harus array');
    // Tanpa dummy: akun awal bersih, statistik nol, grafik nol.
    assert.equal(body.user.balanceIdr, 10_000_000);
    assert.deepEqual(body.bots, []);
    assert.equal(body.totalProfitIdr, 0);
    assert.equal(body.winRate, 0);
    assert.equal(body.totalTrades, 0);
    assert.ok(body.performance.every((pt: any) => pt.valueIdr === 0));
    assert.ok(Array.isArray(body.activity), 'activity harus array');
    for (const item of body.activity) {
      assert.ok('id' in item && typeof item.text === 'string', 'activity[] butuh id + text');
    }
  });

  it('GET /api/transactions filter all|buy|sell|stop_loss|profit|loss', async () => {
    const all = await api('/api/transactions?filter=all');
    assert.equal(all.status, 200);
    assertNumber(all.body.summary?.profitTodayIdr, 'summary.profitTodayIdr');
    assertNumber(all.body.summary?.count, 'summary.count');
    assertNumber(all.body.summary?.profitCount, 'summary.profitCount');
    assertNumber(all.body.summary?.lossCount, 'summary.lossCount');
    assertNumber(all.body.summary?.buyCount, 'summary.buyCount');
    assertNumber(all.body.summary?.sellCount, 'summary.sellCount');
    assertNumber(all.body.summary?.stopLossCount, 'summary.stopLossCount');
    assertNumber(all.body.summary?.openCount, 'summary.openCount');
    assert.equal(
      all.body.summary.buyCount + all.body.summary.sellCount + all.body.summary.stopLossCount,
      all.body.summary.count,
      'buy+sell+stopLoss harus sama dengan total transaksi',
    );
    assert.ok(Array.isArray(all.body.items));
    assert.equal(all.body.summary.count, all.body.items.length);
    for (const tx of all.body.items) {
      assert.ok('id' in tx && typeof tx.pair === 'string');
      assert.ok(['BUY', 'SELL', 'STOP_LOSS'].includes(tx.side), `side tidak dikenal: ${tx.side}`);
      assertNumber(tx.amountIdr, 'tx.amountIdr');
      assertNumber(tx.priceIdr, 'tx.priceIdr');
      assert.ok(tx.createdAt, 'tx.createdAt wajib ada');
    }

    const buy = await api('/api/transactions?filter=buy');
    assert.equal(buy.status, 200);
    assert.ok(buy.body.items.every((tx: any) => tx.side === 'BUY'), 'filter buy hanya boleh berisi BUY');

    const sell = await api('/api/transactions?filter=sell');
    assert.equal(sell.status, 200);
    assert.ok(
      sell.body.items.every((tx: any) => tx.side === 'SELL' || tx.side === 'STOP_LOSS'),
      'filter sell hanya boleh berisi SELL/STOP_LOSS',
    );

    const stopLoss = await api('/api/transactions?filter=stop_loss');
    assert.equal(stopLoss.status, 200);
    assert.ok(stopLoss.body.items.every((tx: any) => tx.side === 'STOP_LOSS'), 'filter stop_loss hanya boleh berisi STOP_LOSS');

    const profit = await api('/api/transactions?filter=profit');
    assert.equal(profit.status, 200);
    assert.ok(profit.body.items.every((tx: any) => tx.amountIdr > 0), 'filter profit hanya amountIdr > 0');

    assert.ok(Array.isArray(all.body.assets), 'assets harus array aset nyata');
    assert.deepEqual(all.body.assets, [...new Set(all.body.items.map((tx: any) => tx.pair))].sort());
    if (all.body.assets.length) {
      const asset = all.body.assets[0];
      const byAsset = await api(`/api/transactions?filter=all&asset=${encodeURIComponent(asset)}`);
      assert.equal(byAsset.status, 200);
      assert.ok(byAsset.body.items.every((tx: any) => tx.pair === asset), 'filter aset hanya pair terpilih');
      assert.deepEqual(byAsset.body.assets, all.body.assets, 'daftar aset tetap dari semua transaksi');
    }
    const loss = await api('/api/transactions?filter=loss');
    assert.equal(loss.status, 200);
    assert.ok(loss.body.items.every((tx: any) => tx.amountIdr < 0), 'filter loss hanya amountIdr < 0');
  });

  it('transaksi baru langsung terbaca GET berikutnya + ringkasan ikut naik', async () => {
    const beforeTx = await api('/api/transactions?filter=all');
    assert.equal(beforeTx.status, 200);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      const user = db.prepare("SELECT id FROM users ORDER BY id LIMIT 1").get() as { id: number };
      db.prepare(
        `INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at)
         VALUES (?, NULL, 'BTC/USDT', 'SELL', 12345, 1500000000, ?)`,
      ).run(user.id, new Date().toISOString());
    } finally {
      db.close();
    }
    const afterTx = await api('/api/transactions?filter=all');
    assert.equal(afterTx.status, 200);
    assert.equal(afterTx.body.summary.count, beforeTx.body.summary.count + 1);
    assert.equal(afterTx.body.items[0].pair, 'BTC/USDT');
    assert.equal(afterTx.body.items[0].amountIdr, 12345);
    assert.equal(afterTx.headers.get('cache-control'), 'no-store');
  });

  it('GET /api/bots -> daftar + ringkasan', async () => {
    const { status, body } = await api('/api/bots');
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.bots));
    assertNumber(body.summary?.total, 'summary.total');
    assertNumber(body.summary?.active, 'summary.active');
    assertNumber(body.summary?.totalPnlIdr, 'summary.totalPnlIdr');
    assert.equal(body.summary.total, body.bots.length);
    for (const bot of body.bots) {
      assert.ok('id' in bot && typeof bot.pair === 'string');
      assert.ok(['scalping', 'dca', 'grid'].includes(bot.strategy));
      assert.ok(['rendah', 'sedang', 'tinggi'].includes(bot.risk));
      assert.ok(['aktif', 'jeda'].includes(bot.status));
      assertNumber(bot.capitalIdr, 'bot.capitalIdr');
      assertNumber(bot.pnlPct, 'bot.pnlPct');
      assertNumber(bot.pnlIdr, 'bot.pnlIdr');
      assert.equal(bot.balanceRealtimeIdr, bot.capitalIdr + bot.pnlIdr, 'saldo realtime = modal + Profit/Loss berjalan');
      assertNumber(bot.winRate, 'bot.winRate');
    }
    seedBotId = body.bots[0]?.id ?? null;
  });

  it('POST /api/bots -> 201 bot baru; PATCH mengubah modal/risk; toggle membalik status; DELETE menghapus', async () => {
    const created = await post('/api/bots', {
      pair: 'DOGE/USDT', strategy: 'grid', capitalIdr: 1_500_000, risk: 'rendah',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const bot = created.body.bot;
    assert.ok(bot?.id !== undefined && bot?.id !== null, 'bot baru harus punya id');
    assert.equal(bot.pair, 'DOGE/USDT');
    assert.equal(bot.strategy, 'grid');
    assert.equal(bot.capitalIdr, 1_500_000);
    assert.equal(bot.risk, 'rendah');
    assert.ok(['aktif', 'jeda'].includes(bot.status));
    createdBotId = bot.id;

    const patched = await patch(`/api/bots/${createdBotId}`, { capitalIdr: 2_000_000, risk: 'sedang' });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.bot.capitalIdr, 2_000_000);
    assert.equal(patched.body.bot.risk, 'sedang');

    const statusBefore = patched.body.bot.status;
    const toggled = await post(`/api/bots/${createdBotId}/toggle`, {});
    assert.equal(toggled.status, 200, JSON.stringify(toggled.body));
    assert.notEqual(toggled.body.bot.status, statusBefore, 'toggle harus membalik status');
    const toggledBack = await post(`/api/bots/${createdBotId}/toggle`, {});
    assert.equal(toggledBack.body.bot.status, statusBefore, 'toggle kedua harus kembali ke status awal');

    // Pause -> Lanjut (resume) dari kartu yang sama.
    const paused = await post(`/api/bots/${createdBotId}/pause`, {});
    assert.equal(paused.status, 200, JSON.stringify(paused.body));
    assert.equal(paused.body.bot.status, 'jeda');
    assert.equal(paused.body.bot.emergencyStopped, false);
    const resumed = await post(`/api/bots/${createdBotId}/resume`, {});
    assert.equal(resumed.body.bot.status, 'aktif');

    // Stop darurat mengunci: toggle/pause/resume ditolak 409.
    const stopped = await post(`/api/bots/${createdBotId}/emergency-stop`, {});
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(stopped.body.bot.emergencyStopped, true);
    assert.equal(stopped.body.bot.status, 'jeda');
    for (const action of ['toggle', 'pause', 'resume']) {
      const rejected = await post(`/api/bots/${createdBotId}/${action}`, {});
      assert.equal(rejected.status, 409, `${action} saat stop darurat harus 409`);
    }
    const stillStopped = await api('/api/bots');
    const lockedBot = stillStopped.body.bots.find((b: any) => b.id === createdBotId);
    assert.equal(lockedBot.emergencyStopped, true);
    assert.equal(lockedBot.status, 'jeda');

    // Hanya Aktifkan lagi yang membuka kunci.
    const reactivated = await post(`/api/bots/${createdBotId}/reactivate`, {});
    assert.equal(reactivated.status, 200, JSON.stringify(reactivated.body));
    assert.equal(reactivated.body.bot.emergencyStopped, false);
    assert.equal(reactivated.body.bot.status, 'aktif');

    const deleted = await api(`/api/bots/${createdBotId}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(deleted.body.ok, true);

    const list = await api('/api/bots');
    assert.ok(
      !list.body.bots.some((b: any) => String(b.id) === String(createdBotId)),
      'bot yang dihapus tidak boleh muncul lagi di daftar',
    );

    const deletedAgain = await api(`/api/bots/${createdBotId}`, { method: 'DELETE' });
    assert.ok(
      deletedAgain.status >= 400 && deletedAgain.status < 500,
      `hapus bot yang sudah tidak ada harus 4xx, dapat ${deletedAgain.status}`,
    );
    createdBotId = null;
  });

  it('GET /api/analytics Gratis: 7d dasar, 1m/3m Premium 403', async () => {
    for (const period of ['1m', '3m']) {
      const locked = await api(`/api/analytics?period=${period}`);
      assert.equal(locked.status, 403, `period ${period} Gratis harus terkunci`);
      assert.equal(locked.body.featureLock.feature, 'analyticsAdvanced');
    }
    for (const period of ['7d']) {
      const { status, body } = await api(`/api/analytics?period=${period}`);
      assert.equal(status, 200, `period ${period}: ${JSON.stringify(body)}`);
      assert.equal(body.advanced, null);
      assert.equal(body.benchmark, null);
      assert.equal(body.equitySeries, null);
      assert.equal(body.featureLock.allowed, false);
      assert.equal(body.period, period);
      for (const field of ['totalProfitIdr', 'totalProfitPct', 'winRate', 'totalTrades', 'maxDrawdownPct']) {
        assertNumber(body[field], `analytics.${field}`);
      }
      assert.ok(body.profitFactor === null || typeof body.profitFactor === 'number', 'profitFactor number|null');
      assert.ok(Array.isArray(body.series), 'series harus array');
      for (const point of body.series) {
        assert.equal(typeof point.label, 'string');
        assertNumber(point.valueIdr, 'series[].valueIdr');
      }
      assert.ok(Array.isArray(body.profitByPair));
      for (const row of body.profitByPair) {
        assert.equal(typeof row.pair, 'string');
        assertNumber(row.profitIdr, 'profitByPair[].profitIdr');
      }
      assert.ok(Array.isArray(body.allocation));
      if (body.allocation.length > 0) {
        const totalPct = body.allocation.reduce((sum: number, row: any) => sum + row.pct, 0);
        assert.ok(Math.abs(totalPct - 100) <= 1, `alokasi harus berjumlah ~100%, dapat ${totalPct}`);
      }
    }
  });

  it('GET /api/profile + PATCH /api/settings tersimpan', async () => {
    const profile = await api('/api/profile');
    assert.equal(profile.status, 200);
    assert.equal(typeof profile.body.name, 'string');
    assert.ok('tier' in profile.body);
    assertNumber(profile.body.balanceIdr, 'profile.balanceIdr');
    assert.equal(typeof profile.body.exchangeConnected, 'boolean');
    assert.ok(['paper', 'testnet'].includes(profile.body.mode));
    assert.equal(typeof profile.body.settings?.notifications, 'boolean');
    assert.equal('maxRiskPct' in profile.body.settings, false, 'pengaturan risiko global Profil dihapus');
    assert.equal('maxDrawdownPct' in profile.body.settings, false, 'pengaturan drawdown global Profil dihapus');
    const orig: Record<string, any> = { ...profile.body.settings };
    originalSettings = orig;

    const next = { notifications: !orig.notifications };
    const originalName = profile.body.name;
    try {
      const renamed = await patch('/api/profile', { name: '  Nama Uji  Profil  ' });
      assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
      assert.equal(renamed.body.name, 'Nama Uji Profil');
      assert.equal((await api('/api/profile')).body.name, 'Nama Uji Profil');
      assert.equal((await patch('/api/profile', { name: '   ' })).status, 400);
      assert.equal((await patch('/api/profile', { username: 'lain' })).status, 400);
      const patched = await patch('/api/settings', next);
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      assert.deepEqual(patched.body.settings, { ...next, avatarDataUrl: orig.avatarDataUrl ?? null });
      const afterPatch = await api('/api/profile');
      assert.equal(afterPatch.body.settings.notifications, next.notifications);
    } finally {
      await patch('/api/profile', { name: originalName });
      await patch('/api/settings', originalSettings);
    }
  });

  it('POST /api/topup menambah saldo tepat sebesar amountIdr', async () => {
    const beforeTopup = await api('/api/profile');
    const balanceBefore = beforeTopup.body.balanceIdr;
    const { status, body } = await post('/api/topup', { amountIdr: 100_000 });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.balanceIdr, balanceBefore + 100_000);
    const afterTopup = await api('/api/profile');
    assert.equal(afterTopup.body.balanceIdr, balanceBefore + 100_000);
  });

  it('POST /api/kill-switch mengaktifkan lalu menonaktifkan (terlihat di health)', async () => {
    try {
      const on = await post('/api/kill-switch', { enabled: true });
      assert.equal(on.status, 200, JSON.stringify(on.body));
      assert.equal(on.body.killSwitch, true);
      const healthOn = await api('/api/health');
      assert.equal(healthOn.body.killSwitch, true);
    } finally {
      const off = await post('/api/kill-switch', { enabled: false });
      assert.equal(off.status, 200, JSON.stringify(off.body));
      assert.equal(off.body.killSwitch, false);
    }
    const healthOff = await api('/api/health');
    assert.equal(healthOff.body.killSwitch, false);
  });

  it('GET /api/market/BTCUSDT -> harga + sumber berlabel', async () => {
    const { status, body } = await api('/api/market/BTCUSDT');
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(typeof body.symbol, 'string');
    // Realtime saja, tanpa mock: harga testnet asli atau tidak tersedia.
    assert.ok(
      ['binance-testnet', 'unavailable'].includes(body.source),
      `source harus realtime/unavailable, dapat: ${body.source}`,
    );
    if (body.source === 'binance-testnet') {
      assertNumber(body.price, 'market.price');
      assert.ok(body.price > 0, 'harga harus positif');
    } else {
      assert.equal(body.price, null, 'harga tidak tersedia harus null, bukan karangan');
    }
    assert.ok(body.ts, 'market.ts wajib ada');
  });

  it('validasi input tidak valid -> 400 {error:string}', async () => {
    const cases: Array<[string, () => Promise<ApiResponse>]> = [
      ['POST /api/bots body kosong', () => post('/api/bots', {})],
      ['POST /api/bots strategi tidak dikenal', () =>
        post('/api/bots', { pair: 'BTC/USDT', strategy: 'yolo', capitalIdr: 1_000_000, risk: 'rendah' })],
      ['POST /api/bots modal negatif', () =>
        post('/api/bots', { pair: 'BTC/USDT', strategy: 'dca', capitalIdr: -1_000_000, risk: 'rendah' })],
      ['POST /api/bots modal nol', () =>
        post('/api/bots', { pair: 'BTC/USDT', strategy: 'dca', capitalIdr: 0, risk: 'rendah' })],
      ['POST /api/bots risk tidak dikenal', () =>
        post('/api/bots', { pair: 'BTC/USDT', strategy: 'dca', capitalIdr: 1_000_000, risk: 'ekstrem' })],
      ['POST /api/topup nol', () => post('/api/topup', { amountIdr: 0 })],
      ['POST /api/topup negatif', () => post('/api/topup', { amountIdr: -50_000 })],
      ['POST /api/topup tanpa amountIdr', () => post('/api/topup', {})],
      ['POST /api/topup amountIdr string', () => post('/api/topup', { amountIdr: '100000' })],
      ['PATCH /api/settings maxRiskPct di luar rentang', () => patch('/api/settings', { maxRiskPct: 999 })],
      ['PATCH /api/settings maxDrawdownPct negatif', () => patch('/api/settings', { maxDrawdownPct: -5 })],
      ['PATCH /api/settings notifications bukan boolean', () => patch('/api/settings', { notifications: 'ya' })],
      ['POST /api/kill-switch enabled bukan boolean', () => post('/api/kill-switch', { enabled: 'true' })],
      ['POST /api/kill-switch tanpa enabled', () => post('/api/kill-switch', {})],
      ['GET /api/transactions filter tidak dikenal', () => api('/api/transactions?filter=semua')],
      ['GET /api/analytics period tidak dikenal', () => api('/api/analytics?period=1y')],
      ['POST /api/bots JSON rusak', () =>
        api('/api/bots', { method: 'POST', body: '{bukan json' })],
    ];
    if (seedBotId !== null) {
      cases.push(['PATCH /api/bots/:id modal negatif', () =>
        patch(`/api/bots/${seedBotId}`, { capitalIdr: -1 })]);
    }

    for (const [label, run] of cases) {
      const { status, body } = await run();
      assert.equal(status, 400, `${label}: diharapkan 400, dapat ${status} ${JSON.stringify(body)}`);
      assert.equal(typeof body?.error, 'string', `${label}: body harus {error:string}`);
      assert.ok(body.error.length > 0, `${label}: pesan error tidak boleh kosong`);
    }

    // Validasi yang gagal tidak boleh mengubah keadaan: kill switch tetap mati.
    const health = await api('/api/health');
    assert.equal(health.body.killSwitch, false);
  });
});
