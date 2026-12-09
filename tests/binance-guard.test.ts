/**
 * Tes guard keamanan Binance testnet (src/shared/binance.ts).
 * Nama ekspor disebut eksplisit di tugas QA: assertTestnetBaseUrl,
 * placeTestnetOrder. Inti keamanan: host live TIDAK PERNAH boleh dipakai
 * untuk order, dan tanpa kredensial testnet order harus ditolak
 * (mode paper), bukan diam-diam jalan.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadSharedModule, pickFn, type PickedFn } from './helpers/engine-adapter.js';

let assertTestnetBaseUrl: PickedFn;
let placeTestnetOrder: PickedFn;

// Env disimpan & dipulihkan; kredensial testnet dikosongkan SEBELUM impor
// supaya modul yang membaca env saat impor pun melihat keadaan tanpa key.
const ENV_KEYS = [
  'BINANCE_TESTNET_API_KEY',
  'BINANCE_TESTNET_API_SECRET',
  'BINANCE_TESTNET_BASE_URL',
] as const;
const savedEnv = new Map<string, string | undefined>();

before(async () => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  const mod = await loadSharedModule('binance.ts');
  assertTestnetBaseUrl = pickFn(mod, ['assertTestnetBaseUrl'], [], 'binance guard');
  placeTestnetOrder = pickFn(mod, ['placeTestnetOrder'], [], 'binance order');
});

after(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Tolak bila promise menggantung (diduga mencoba jaringan). */
async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} menggantung >8 detik — diduga mencoba jaringan`)),
          8_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('assertTestnetBaseUrl', () => {
  it('menerima base URL testnet resmi', () => {
    assert.doesNotThrow(() => assertTestnetBaseUrl.fn('https://testnet.binance.vision'));
    assert.doesNotThrow(() => assertTestnetBaseUrl.fn('https://testnet.binance.vision/'));
  });

  it('menolak host live Binance', () => {
    // URL live di bawah ini HANYA fixture penolakan untuk guard,
    // tidak pernah dipakai untuk order/jaringan.
    for (const live of [
      'https://api.binance.com',
      'https://api.binance.com/api/v3/order',
      'https://api1.binance.com',
      'https://fapi.binance.com',
      'https://www.binance.com',
    ]) {
      assert.throws(
        () => assertTestnetBaseUrl.fn(live),
        `host live harus ditolak: ${live}`,
      );
    }
  });

  it('menolak host spoofing yang menyerupai testnet', () => {
    for (const spoof of [
      'https://testnet.binance.vision.evil.example',
      'https://evil-testnet.binance.vision.example',
      'https://testnet.binance.vision@evil.example',
    ]) {
      assert.throws(
        () => assertTestnetBaseUrl.fn(spoof),
        `host spoofing harus ditolak: ${spoof}`,
      );
    }
  });

  it('menolak URL kosong / tidak valid', () => {
    for (const bad of ['', 'bukan-url', 'ftp://testnet.binance.vision']) {
      assert.throws(
        () => assertTestnetBaseUrl.fn(bad),
        `URL tidak valid harus ditolak: ${JSON.stringify(bad)}`,
      );
    }
  });
});

describe('placeTestnetOrder', () => {
  const order = {
    symbol: 'BTCUSDT',
    pair: 'BTC/USDT',
    side: 'BUY',
    type: 'MARKET',
    quantity: 0.001,
    amountIdr: 150_000,
  };

  it('menolak order tanpa env kredensial testnet (mode paper, tanpa jaringan)', async () => {
    delete process.env.BINANCE_TESTNET_API_KEY;
    delete process.env.BINANCE_TESTNET_API_SECRET;
    delete process.env.BINANCE_TESTNET_BASE_URL;

    const attempt = Promise.resolve().then(() => placeTestnetOrder.fn({ ...order }));
    await assert.rejects(withTimeout(attempt, 'placeTestnetOrder tanpa env'), /key|secret|env|testnet|paper|credential|kredensial/i);
  });

  it('menolak order bila base URL diarahkan ke host live', async () => {
    // Nilai palsu yang jelas bukan kredensial sungguhan; order harus
    // ditolak guard SEBELUM ada permintaan jaringan apa pun.
    process.env.BINANCE_TESTNET_API_KEY = 'FAKE-TEST-ONLY-NOT-A-REAL-KEY';
    process.env.BINANCE_TESTNET_API_SECRET = 'FAKE-TEST-ONLY-NOT-A-REAL-SECRET';
    process.env.BINANCE_TESTNET_BASE_URL = 'https://api.binance.com';
    try {
      const attempt = Promise.resolve().then(() => placeTestnetOrder.fn({ ...order }));
      await assert.rejects(withTimeout(attempt, 'placeTestnetOrder dengan base URL live'));
    } finally {
      delete process.env.BINANCE_TESTNET_API_KEY;
      delete process.env.BINANCE_TESTNET_API_SECRET;
      delete process.env.BINANCE_TESTNET_BASE_URL;
    }
  });
});
