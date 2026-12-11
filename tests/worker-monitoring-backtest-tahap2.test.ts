/**
 * Tahap 2: worker 24 jam siap jalan (konfigurasi, lease, --check/
 * --once), monitoring/alert operasional, klasifikasi error Binance,
 * backtest + walk-forward. Live tetap dikunci.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import {
  classifyBinanceError,
  classifyBinanceHttpError,
  getHistoricalKlines,
  getPrice,
} from '../src/shared/binance.js';
import { runBacktest, runWalkForward, type BacktestCandle } from '../src/shared/backtest.js';
import {
  ensureOpsTables,
  getOpsStatus,
  liveWorkerInstance,
  recordHeartbeat,
  recordOpsEvent,
} from '../src/server/monitoring.js';
import { nextDelayMs, parseWorkerConfig } from '../src/worker/config.js';

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

describe('klasifikasi error Binance untuk alert', () => {
  it('429/418 rate-limit, 451 geo-block, lain HTTP/network', () => {
    assert.equal(classifyBinanceHttpError(429).kind, 'rate_limit');
    assert.equal(classifyBinanceHttpError(418).kind, 'rate_limit');
    assert.equal(classifyBinanceHttpError(451).kind, 'geo_block');
    assert.equal(classifyBinanceHttpError(403, 'Service unavailable from a restricted location').kind, 'geo_block');
    assert.equal(classifyBinanceHttpError(500).kind, 'http');
    assert.equal(classifyBinanceError(new Error('fetch failed')).kind, 'network');
    assert.equal(classifyBinanceError(new Error('Order testnet gagal HTTP 429: too many')).kind, 'rate_limit');
  });

  it('getPrice gagal membawa error terklasifikasi, harga tidak dikarang', async () => {
    globalThis.fetch = (async () =>
      new Response('{"code":-1003,"msg":"Too many requests"}', { status: 429 })) as typeof fetch;
    try {
      const result = await getPrice('ZZZ/USDT');
      assert.equal(result.price, null);
      assert.equal(result.source, 'unavailable');
      assert.equal(result.error?.kind, 'rate_limit');
      assert.equal(result.error?.status, 429);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('klines historis paginasi mundur melewati batas 1000/panggilan', async () => {
    const calls: string[] = [];
    const base = Date.UTC(2026, 0, 1);
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      calls.push(url.search);
      const limit = Number(url.searchParams.get('limit'));
      const endTime = Number(url.searchParams.get('endTime') ?? base + 2000 * 60_000);
      const rows = Array.from({ length: limit }, (_, i) => {
        const openTime = endTime - (limit - i) * 60_000;
        return [openTime, '100', '101', '99', '100.5', '1'];
      });
      return new Response(JSON.stringify(rows), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await getHistoricalKlines('BTC/USDT', '1m', 1500);
      assert.equal(result.candles.length, 1500);
      assert.equal(calls.length, 2);
      assert.match(calls[1], /endTime=/);
      const ts = result.candles.map((c) => c.ts);
      assert.deepEqual(ts, [...ts].sort());
      assert.equal(new Set(ts).size, 1500);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('konfigurasi worker', () => {
  it('auto memilih sqlite tanpa Supabase, supabase bila terisi berpasangan', () => {
    assert.equal(parseWorkerConfig({}).mode, 'sqlite');
    assert.equal(
      parseWorkerConfig({ SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' }).mode,
      'supabase',
    );
    assert.equal(parseWorkerConfig({ TUYUL_WORKER_MODE: 'sqlite', SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' }).mode, 'sqlite');
  });

  it('konfigurasi tidak valid ditolak jelas, host live ditolak', () => {
    assert.throws(() => parseWorkerConfig({ TUYUL_WORKER_MODE: 'supabase' }), /SUPABASE_URL/);
    assert.throws(() => parseWorkerConfig({ SUPABASE_URL: 'https://x.supabase.co' }), /berpasangan/);
    assert.throws(() => parseWorkerConfig({ TUYUL_WORKER_MODE: 'ngawur' }), /TUYUL_WORKER_MODE/);
    assert.throws(() => parseWorkerConfig({ WORKER_INTERVAL_MS: '10' }), /WORKER_INTERVAL_MS/);
    assert.throws(
      () => parseWorkerConfig({ BINANCE_TESTNET_BASE_URL: 'https://api.binance.com' }),
      /ditolak|testnet/i,
    );
  });

  it('backoff eksponensial dibatasi maksimum', () => {
    const cfg = { intervalMs: 15_000, maxBackoffMs: 300_000 };
    assert.equal(nextDelayMs(cfg, 0), 15_000);
    assert.ok(nextDelayMs(cfg, 1, () => 0.5) >= 24_000);
    assert.ok(nextDelayMs(cfg, 99, () => 1) <= 360_000);
  });
});

function opsDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE bots (id INTEGER PRIMARY KEY, user_id INTEGER, pair TEXT, status TEXT,
      emergency_stopped INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE engine_state (bot_id INTEGER PRIMARY KEY, updated_at TEXT);
  `);
  ensureOpsTables(db);
  return db;
}

describe('monitoring & alert operasional', () => {
  const now = Date.parse('2026-12-10T00:00:00.000Z');
  const thresholds = { workerStaleMs: 120_000, cronStaleMs: 3_600_000, botStaleMs: 900_000 };

  it('worker belum jalan + bot lama tidak tick = alert', () => {
    const db = opsDb();
    db.prepare("INSERT INTO bots VALUES (1, 7, 'BTC/USDT', 'aktif', 0, ?)").run(new Date(now - 3_600_000).toISOString());
    const status = getOpsStatus(db, 7, { nowMs: now, thresholds });
    assert.equal(status.worker.state, 'never');
    assert.ok(status.alerts.some((a) => a.kind === 'worker_never'));
    assert.ok(status.alerts.some((a) => a.kind === 'bot_stale' && a.botId === 1));
    db.close();
  });

  it('worker basi critical, event Binance/konflik/cron muncul, dedupe bekerja', () => {
    const db = opsDb();
    recordHeartbeat(db, { source: 'worker', instanceId: 'vps-1', ticked: true, tickOk: true, nowMs: now - 600_000 });
    const first = recordOpsEvent(db, {
      kind: 'binance_rate_limit', severity: 'critical', source: 'BTC/USDT', userId: 7,
      message: 'Harga BTC/USDT: rate limit', dedupeKey: 'rl:btc:7', nowMs: now - 60_000,
    });
    const dup = recordOpsEvent(db, {
      kind: 'binance_rate_limit', severity: 'critical', source: 'BTC/USDT', userId: 7,
      message: 'Harga BTC/USDT: rate limit', dedupeKey: 'rl:btc:7', nowMs: now - 30_000,
    });
    assert.equal(first, true);
    assert.equal(dup, false);
    recordOpsEvent(db, { kind: 'snapshot_conflict', source: '/api/engine/tick', message: 'konflik', dedupeKey: 'sc', nowMs: now - 60_000 });
    recordOpsEvent(db, { kind: 'cron_failed', severity: 'critical', source: 'cron', message: 'cron gagal', dedupeKey: 'cf', nowMs: now - 60_000 });
    // Event akun lain tidak bocor.
    recordOpsEvent(db, { kind: 'binance_geo_block', userId: 99, message: 'geo akun lain', dedupeKey: 'geo99', nowMs: now - 60_000 });
    const status = getOpsStatus(db, 7, { nowMs: now, thresholds });
    assert.equal(status.ok, false);
    for (const kind of ['worker_down', 'binance_rate_limit', 'cron_failed']) {
      assert.ok(status.alerts.some((a) => a.kind === kind), kind);
    }
    // Konflik snapshot tunggal = pengaman bekerja, bukan alert;
    // tetap tercatat di recentEvents.
    assert.ok(!status.alerts.some((a) => a.kind === 'snapshot_conflict'));
    assert.ok(status.recentEvents.some((e) => e.kind === 'snapshot_conflict'));
    assert.ok(!status.alerts.some((a) => a.kind === 'binance_geo_block'));
    db.close();
  });

  it('konflik snapshot beruntun tetap jadi alert', () => {
    const db = opsDb();
    for (let i = 0; i < 10; i++) {
      recordOpsEvent(db, {
        kind: 'snapshot_conflict', source: '/api/engine/tick', message: 'konflik',
        dedupeKey: `burst-${i}`, nowMs: now - i * 60_000,
      });
    }
    const status = getOpsStatus(db, 7, { nowMs: now, thresholds });
    assert.ok(status.alerts.some((a) => a.kind === 'snapshot_conflict'));
    db.close();
  });

  it('lease: worker hidup terdeteksi, standby tidak menutupi leader', () => {
    const db = opsDb();
    recordHeartbeat(db, { source: 'worker', instanceId: 'leader', ticked: true, tickOk: true, nowMs: now - 10_000 });
    recordHeartbeat(db, { source: 'worker', instanceId: 'cadangan', status: 'standby', nowMs: now - 1_000 });
    assert.equal(liveWorkerInstance(db, 'cadangan', 60_000, now)?.instanceId, 'leader');
    assert.equal(liveWorkerInstance(db, 'leader', 60_000, now + 3_600_000), null);
    const status = getOpsStatus(db, 7, { nowMs: now, thresholds });
    assert.equal(status.worker.state, 'alive');
    assert.equal(status.worker.instanceId, 'leader');
    db.close();
  });
});

function candlesFromCloses(closes: number[], startMs = Date.UTC(2026, 0, 1), stepMs = 900_000): BacktestCandle[] {
  return closes.map((close, i) => ({
    ts: new Date(startMs + i * stepMs).toISOString(),
    open: close, high: close * 1.001, low: close * 0.999, close,
  }));
}

describe('backtest + walk-forward', () => {
  // Ayunan naik-turun berulang: grid/scalping punya peluang trade.
  const closes = Array.from({ length: 400 }, (_, i) =>
    100 + Math.sin(i / 9) * 2.5 + Math.sin(i / 3.7) * 0.6 + i * 0.004);
  const config = { strategy: 'grid' as const, risk: 'sedang', capitalIdr: 10_000_000, usdIdrRate: 16_000 };

  it('deterministik, fee/biaya eksekusi terhitung, metrik masuk akal', () => {
    const a = runBacktest(candlesFromCloses(closes), config);
    const b = runBacktest(candlesFromCloses(closes), config);
    assert.deepEqual(a, b);
    assert.equal(a.candleCount, 400);
    assert.ok(a.trades.length > 0, 'ada trade dari ayunan');
    assert.ok(a.totalFeesIdr > 0);
    assert.ok(a.totalExecutionCostIdr > 0);
    assert.ok(a.maxDrawdownPct >= 0);
    assert.ok(a.equityCurve.length <= 121);
    assert.equal(a.finalEquityIdr, a.capitalIdr + a.realizedPnlIdr + a.unrealizedPnlIdr);
  });

  it('DCA membeli berkala sesuai jadwal waktu candle', () => {
    const flat = candlesFromCloses(Array.from({ length: 120 }, () => 100));
    const result = runBacktest(flat, { ...config, strategy: 'dca' });
    const opens = result.trades.filter((t) => t.intent === 'open');
    assert.ok(opens.length >= 2, `DCA membuka berkala, dapat ${opens.length}`);
    assert.ok(opens.every((t) => t.direction === 'long'));
  });

  it('walk-forward segmen berurutan konfigurasi tetap + ringkasan konsistensi', () => {
    const wf = runWalkForward(candlesFromCloses(closes), config, 4);
    assert.equal(wf.folds.length, 4);
    assert.ok(wf.folds.every((f) => f.candleCount === 100));
    assert.ok(wf.profitableFoldPct >= 0 && wf.profitableFoldPct <= 100);
    assert.match(wf.note, /tanpa optimasi parameter/);
    assert.equal(runWalkForward(candlesFromCloses(closes.slice(0, 20)), config, 4).folds.length, 0);
  });

  it('candle kosong tidak mengarang hasil', () => {
    const result = runBacktest([], config);
    assert.equal(result.candleCount, 0);
    assert.equal(result.finalEquityIdr, config.capitalIdr);
    assert.equal(result.closedTrades, 0);
  });
});

describe('API ops/status + backtest (snapshot mode)', () => {
  const cfg = { url: 'https://contoh.supabase.co', serviceRoleKey: 'kunci-palsu' };
  let snapshot: Record<string, Record<string, unknown>[]>;
  let snapshotVersion = '2026-12-10T00:00:00.000Z';
  let saves = 0;

  before(async () => {
    process.env.TUYUL_LOGIN_PASSWORD = 'kata-sandi-tes-palsu';
    process.env.SUPABASE_URL = cfg.url;
    process.env.SUPABASE_SERVICE_ROLE_KEY = cfg.serviceRoleKey;
    process.env.USD_IDR_RATE = '16000';
    process.env.TUYUL_MASTER_KEY = 'ab'.repeat(32);
    const { initDb } = await import('../src/server/index.js');
    const { base32Decode, confirmTotp, setupTotp, totpCodeAt } = await import('../src/server/auth.js');
    const { serializeDb } = await import('../src/server/store.js');
    const source = new DatabaseSync(':memory:');
    initDb(source);
    const now = new Date().toISOString();
    source.prepare(
      `INSERT INTO bots (id, user_id, pair, strategy, capital_idr, risk, status, created_at, updated_at)
       VALUES (1, 1, 'BTC/USDT', 'grid', 1000000, 'sedang', 'aktif', ?, ?)`,
    ).run(now, now);
    const tokenHash = createHash('sha256').update('token-sesi-ops').digest('hex');
    source.prepare(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, 1, ?, ?)',
    ).run(tokenHash, now, new Date(Date.now() + 3_600_000).toISOString());
    const totpSetup = setupTotp(source, { id: 1, username: 'nobi', name: 'nobi' });
    confirmTotp(source, 1, totpCodeAt(base32Decode(totpSetup.secret), Math.floor(Date.now() / 30_000)));
    snapshot = serializeDb(source);
    source.close();
  });

  after(() => {
    delete process.env.TUYUL_LOGIN_PASSWORD;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.USD_IDR_RATE;
    delete process.env.TUYUL_MASTER_KEY;
  });

  async function callApi(method: string, path: string, body?: unknown) {
    saves = 0;
    const base = Date.UTC(2026, 0, 1);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const href = String(input);
      if (href.startsWith(cfg.url)) {
        if ((init?.method ?? 'GET') === 'GET') {
          return new Response(JSON.stringify([{ data: snapshot, updated_at: snapshotVersion }]), { status: 200 });
        }
        saves++;
        return new Response(JSON.stringify([{ id: 1 }]), { status: 200 });
      }
      if (href.includes('/api/v3/klines')) {
        const url = new URL(href);
        const limit = Number(url.searchParams.get('limit'));
        // Hormati endTime paginasi historis: batch berikutnya candle lebih lama.
        const endTime = Number(url.searchParams.get('endTime')) || base + (limit - 1) * 900_000;
        const start = endTime - (limit - 1) * 900_000;
        const rows = Array.from({ length: limit }, (_, i) => {
          const close = 100 + Math.sin(i / 9) * 2.5;
          return [start + i * 900_000, String(close), String(close), String(close), String(close), '1'];
        });
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      return new Response(JSON.stringify({ price: '100' }), { status: 200 });
    }) as typeof fetch;
    const { handleRequest } = await import('../src/server/index.js');
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as never as Record<string, unknown>;
    req.method = method;
    req.url = path;
    req.headers = { 'content-type': 'application/json', cookie: 'tuyul_session=token-sesi-ops' };
    let status = 0;
    let payload = '';
    const res = {
      headersSent: false,
      setHeader() {},
      writeHead(code: number) { status = code; this.headersSent = true; },
      end(chunk?: string) { if (chunk) payload += chunk; },
    };
    try {
      await handleRequest(req as never, res as never);
    } finally {
      globalThis.fetch = realFetch;
    }
    return { status, body: JSON.parse(payload || '{}') };
  }

  it('GET /api/ops/status melaporkan worker belum jalan', async () => {
    const { status, body } = await callApi('GET', '/api/ops/status');
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.worker.state, 'never');
    assert.ok(body.alerts.some((a: { kind: string }) => a.kind === 'worker_never'));
  });

  it('POST /api/backtest Gratis: hasil dasar, walk-forward terkunci, simpan ringkasan edge', async () => {
    const { status, body } = await callApi('POST', '/api/backtest', {
      pair: 'BTC/USDT', strategy: 'grid', risk: 'sedang',
      interval: '15m', limit: 400, folds: 4, capitalIdr: 10_000_000,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.source, 'binance-mainnet');
    assert.match(body.sourceLabel, /pasar asli/);
    assert.equal(body.candleCount, 400);
    assert.equal(body.walkForward, null, 'walk-forward fitur Premium');
    assert.equal(body.walkForwardLocked, true);
    assert.ok(Array.isArray(body.assumptions) && body.assumptions.length >= 3);
    assert.ok(saves >= 1, 'backtest menyimpan ringkasan edge saja');
  });

  it('POST /api/backtest Premium: walk-forward + limit 2000 + folds maks 8', async () => {
    const user = snapshot.users[0] as Record<string, unknown>;
    const original = { tier: user.tier, tier_granted_at: user.tier_granted_at };
    user.tier = 'Premium';
    user.tier_granted_at = new Date().toISOString();
    snapshotVersion = '2026-12-10T00:01:00.000Z'; // bust cache snapshot instance
    try {
      const { status, body } = await callApi('POST', '/api/backtest', {
        pair: 'BTC/USDT', strategy: 'grid', risk: 'sedang',
        interval: '15m', limit: 9999, folds: 99, capitalIdr: 10_000_000,
        walkForward: true,
      });
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.candleCount, 2000, 'limit Premium dibatasi 2000');
      assert.equal(body.walkForward.folds.length, 8, 'folds dibatasi 8');
      assert.equal(body.walkForwardLocked, false);
      assert.ok(saves >= 1, 'backtest menyimpan ringkasan edge saja');
    } finally {
      user.tier = original.tier;
      user.tier_granted_at = original.tier_granted_at;
      snapshotVersion = '2026-12-10T00:02:00.000Z';
    }
  });

  it('POST /api/backtest validasi input', async () => {
    const badPair = await callApi('POST', '/api/backtest', { pair: 'BTC', strategy: 'grid' });
    assert.equal(badPair.status, 400);
    const badStrategy = await callApi('POST', '/api/backtest', { pair: 'BTC/USDT', strategy: 'ngawur' });
    assert.equal(badStrategy.status, 400);
  });
});

describe('proses worker --check/--once (sqlite temp)', () => {
  it('--check valid, --once tick + heartbeat tercatat, config supabase kurang ditolak', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tuyul-worker-'));
    const dbPath = join(dir, 'tuyul.db');
    const env = {
      ...process.env,
      TUYUL_WORKER_MODE: 'sqlite',
      TUYUL_WORKER_ID: 'tes-worker',
      WORKER_INTERVAL_MS: '1000',
      DB_PATH: dbPath,
      SUPABASE_URL: '',
      SUPABASE_SERVICE_ROLE_KEY: '',
      BINANCE_TESTNET_API_KEY: '',
      BINANCE_TESTNET_API_SECRET: '',
    };
    try {
      const check = spawnSync('node', ['--import', 'tsx', 'src/worker/index.ts', '--check'], {
        cwd: process.cwd(), env, encoding: 'utf8', timeout: 60_000,
      });
      assert.equal(check.status, 0, check.stderr);
      const report = JSON.parse(check.stdout);
      assert.equal(report.mode, 'sqlite');
      assert.match(report.liveTrading, /locked/);

      const once = spawnSync('node', ['--import', 'tsx', 'src/worker/index.ts', '--once'], {
        cwd: process.cwd(), env, encoding: 'utf8', timeout: 60_000,
      });
      assert.equal(once.status, 0, once.stderr + once.stdout);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const heartbeat = db.prepare(
        "SELECT status, tick_count FROM ops_heartbeats WHERE source = 'worker' AND instance_id = 'tes-worker'",
      ).get() as { status: string; tick_count: number } | undefined;
      db.close();
      assert.equal(heartbeat?.status, 'ok');
      assert.equal(heartbeat?.tick_count, 1);

      const bad = spawnSync('node', ['--import', 'tsx', 'src/worker/index.ts', '--check'], {
        cwd: process.cwd(),
        env: { ...env, TUYUL_WORKER_MODE: 'supabase' },
        encoding: 'utf8', timeout: 60_000,
      });
      assert.equal(bad.status, 2);
      assert.match(bad.stderr, /SUPABASE_URL/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('proses worker mode supabase (mock PostgREST)', () => {
  it('--once: muat snapshot, tick, simpan bersyarat + heartbeat ikut tersimpan', async () => {
    // Snapshot produksi: akun legacy sudah berkata sandi, jadi worker
    // tidak butuh TUYUL_LOGIN_PASSWORD di VPS.
    let savedData: Record<string, Record<string, unknown>[]> | null = {
      users: [{
        id: 1, name: 'nobi', username: 'nobi', password_hash: 'hash-palsu',
        tier: 'Premium', balance_idr: 10_000_000, created_at: '2026-12-01T00:00:00.000Z',
      }],
      settings: [{ user_id: 1, key: 'dummyCleanedV1', value: 'true' }],
    };
    let patches = 0;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET') {
          res.end(JSON.stringify([{ data: savedData ?? {}, updated_at: '2026-12-10T00:00:00.000Z' }]));
          return;
        }
        patches++;
        savedData = JSON.parse(Buffer.concat(chunks).toString()).data;
        res.end(JSON.stringify([{ id: 1 }]));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const result = await new Promise<{ status: number | null; out: string }>((resolvePromise) => {
        const child = spawn('node', ['--import', 'tsx', 'src/worker/index.ts', '--once'], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            TUYUL_WORKER_MODE: 'supabase',
            TUYUL_WORKER_ID: 'tes-vps',
            WORKER_INTERVAL_MS: '15000',
            SUPABASE_URL: `http://127.0.0.1:${port}`,
            SUPABASE_SERVICE_ROLE_KEY: 'kunci-palsu',
            TUYUL_MASTER_KEY: 'a'.repeat(64),
            BINANCE_TESTNET_API_KEY: '',
            BINANCE_TESTNET_API_SECRET: '',
          },
        });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        child.on('close', (status) => resolvePromise({ status, out }));
      });
      assert.equal(result.status, 0, result.out);
      // Tahap 2: klaim lease CAS sebelum tick + simpan akhir tick.
      assert.equal(patches, 2, 'klaim lease CAS + simpan akhir bersyarat');
      const heartbeats = savedData?.ops_heartbeats ?? [];
      assert.ok(
        heartbeats.some((h) => h.instance_id === 'tes-vps' && h.status === 'ok'),
        'heartbeat worker ikut snapshot',
      );
    } finally {
      server.close();
    }
  });
});
