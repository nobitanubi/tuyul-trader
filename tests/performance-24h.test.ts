/**
 * Tes deret Performa 1 Hari (24 jam) beranda: profit terealisasi per
 * jam, 24 jam terakhir bergulir Asia/Jakarta. Bucket terakhir = jam
 * berjalan; hanya SELL/STOP_LOSS yang dihitung.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance24hByBot, performance24hSeries } from '../src/server/index.js';

describe('performance24hSeries', () => {
  // 10 Des 2026 00:10:36 WIB = 9 Des 2026 17:10:36 UTC.
  const now = new Date('2026-12-09T17:10:36.000Z');

  it('24 bucket jam Jakarta, terakhir jam berjalan 00.00', () => {
    const series = performance24hSeries([], now);
    assert.equal(series.length, 24);
    assert.equal(series[23].label, '00.00');
    assert.equal(series[0].label, '01.00', 'bucket pertama 23 jam sebelumnya');
    for (const pt of series) {
      assert.match(pt.label, /^\d{2}\.00$/);
      assert.equal(pt.valueIdr, 0);
    }
    for (let i = 1; i < series.length; i++) {
      const gap =
        new Date(series[i].startAt).getTime() -
        new Date(series[i - 1].startAt).getTime();
      assert.equal(gap, 3_600_000, 'bucket berurutan per 1 jam');
    }
  });

  it('hanya profit terealisasi dalam 24 jam terakhir yang masuk bucket jamnya', () => {
    const txs = [
      // 9 Des 23:30 WIB -> bucket 23.00 (indeks 22).
      { side: 'SELL', amount_idr: 500_000, created_at: '2026-12-09T16:30:00.000Z' },
      // 10 Des 00:05 WIB -> bucket jam berjalan 00.00 (indeks 23).
      { side: 'STOP_LOSS', amount_idr: -200_000, created_at: '2026-12-09T17:05:00.000Z' },
      // Tepat awal bucket pertama (9 Des 01:00 WIB) -> termasuk.
      { side: 'SELL', amount_idr: 100_000, created_at: '2026-12-08T18:00:00.000Z' },
      // BUY bukan profit/rugi -> diabaikan.
      { side: 'BUY', amount_idr: -9_000_000, created_at: '2026-12-09T17:00:00.000Z' },
      // Lebih dari 24 jam lalu -> di luar jendela.
      { side: 'SELL', amount_idr: 777_000, created_at: '2026-12-08T17:59:59.000Z' },
      // Di masa depan -> tidak dihitung.
      { side: 'SELL', amount_idr: 888_000, created_at: '2026-12-09T17:30:00.000Z' },
    ];
    const series = performance24hSeries(txs, now);
    assert.equal(series[0].valueIdr, 100_000);
    assert.equal(series[22].label, '23.00');
    assert.equal(series[22].valueIdr, 500_000);
    assert.equal(series[23].valueIdr, -200_000);
    assert.equal(
      series.reduce((sum, pt) => sum + pt.valueIdr, 0),
      400_000,
      'total 24 jam hanya dari transaksi tertutup dalam jendela',
    );
  });
});

describe('performance24hByBot', () => {
  const now = new Date('2026-12-09T17:10:36.000Z'); // 00:10 WIB
  const bots = [
    { id: 1, pair: 'BTC/USDT', strategy: 'scalping' },
    { id: 2, pair: 'ETH/USDT', strategy: 'dca' },
    { id: 3, pair: 'SOL/USDT', strategy: 'grid' },
  ];
  const txs = [
    { bot_id: 1, side: 'SELL', amount_idr: 500_000, created_at: '2026-12-09T16:30:00.000Z' },
    { bot_id: 1, side: 'BUY', amount_idr: -9_000_000, created_at: '2026-12-09T16:40:00.000Z' },
    { bot_id: 2, side: 'STOP_LOSS', amount_idr: -200_000, created_at: '2026-12-09T17:05:00.000Z' },
    // Bot sudah dihapus -> "Lainnya".
    { bot_id: null, side: 'SELL', amount_idr: 100_000, created_at: '2026-12-09T15:15:00.000Z' },
  ];

  it('satu deret 24 nilai per bot; bot tanpa transaksi garis nol', () => {
    const lines = performance24hByBot(txs, bots, now);
    assert.equal(lines.length, 4, '3 bot + Lainnya');
    for (const line of lines) assert.equal(line.valuesIdr.length, 24);
    const [btc, eth, sol, lainnya] = lines;
    assert.equal(btc.valuesIdr[22], 500_000);
    assert.equal(btc.totalIdr, 500_000);
    assert.equal(eth.valuesIdr[23], -200_000, 'minus bot sendiri di bucket jam berjalan');
    assert.equal(eth.totalIdr, -200_000);
    assert.ok(sol.valuesIdr.every((v) => v === 0), 'bot tanpa transaksi = garis nol');
    assert.equal(sol.totalIdr, 0);
    assert.equal(lainnya.botId, null);
    assert.equal(lainnya.totalIdr, 100_000);
    // Jumlah semua garis per bucket = deret total akun.
    const aggregate = performance24hSeries(txs, now);
    for (let i = 0; i < 24; i++) {
      assert.equal(
        lines.reduce((sum, l) => sum + l.valuesIdr[i], 0),
        aggregate[i].valueIdr,
        `bucket ${i} jumlah garis bot harus sama dengan total`,
      );
    }
  });

  it('tanpa transaksi yatim tidak ada garis Lainnya', () => {
    const lines = performance24hByBot(txs.filter((t) => t.bot_id !== null), bots, now);
    assert.equal(lines.length, 3);
    assert.ok(lines.every((l) => l.botId !== null));
  });
});
