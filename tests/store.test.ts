/**
 * Tes lapisan deploy: snapshot state <-> SQLite in-memory dan
 * baca/tulis Supabase REST (fetch di-mock, tidak ada jaringan asli).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initDb } from '../src/server/index.js';
import {
  loadSnapshot,
  saveSnapshot,
  serializeDb,
} from '../src/server/store.js';

const cfg = { url: 'https://contoh.supabase.co', serviceRoleKey: 'service-role-palsu' };
const realFetch = globalThis.fetch;

before(() => {
  process.env.TUYUL_LOGIN_PASSWORD = 'kata-sandi-tes-store';
});
after(() => {
  globalThis.fetch = realFetch;
  delete process.env.TUYUL_LOGIN_PASSWORD;
});

describe('snapshot state deploy', () => {
  it('serialize -> hydrate mempertahankan user, bot, settings, hash kata sandi', () => {
    const source = new DatabaseSync(':memory:');
    initDb(source);
    source
      .prepare("UPDATE users SET balance_idr = 12345678 WHERE id = 1")
      .run();
    const snapshot = serializeDb(source);
    source.close();

    const target = new DatabaseSync(':memory:');
    initDb(target, snapshot);
    const user = target
      .prepare('SELECT name, balance_idr FROM users WHERE id = 1')
      .get() as { name: string; balance_idr: number };
    assert.equal(user.name, 'nobi');
    assert.equal(user.balance_idr, 12345678);
    const bots = target.prepare('SELECT COUNT(*) AS c FROM bots').get() as { c: number };
    assert.equal(bots.c, 0, 'tidak ada bot dummy');
    const auth = target
      .prepare('SELECT password_hash FROM auth_user WHERE id = 1')
      .get() as { password_hash: string };
    assert.ok(auth.password_hash.startsWith('scrypt$'), 'kata sandi harus hash scrypt');
    assert.ok(!auth.password_hash.includes('kata-sandi-tes-store'));
    target.close();
  });

  it('hydrate snapshot kosong tidak mengarang bot dummy', () => {
    const db = new DatabaseSync(':memory:');
    initDb(db, { users: [], bots: [], transactions: [] });
    const bots = db.prepare('SELECT COUNT(*) AS c FROM bots').get() as { c: number };
    assert.equal(bots.c, 0, 'akun awal bersih tanpa bot contoh');
    db.close();
  });

  it('loadSnapshot: baris belum ada -> null; ada -> data', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([]), { status: 200 })) as typeof fetch;
    assert.equal(await loadSnapshot(cfg), null);

    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      assert.ok(String(url).includes('/rest/v1/tuyul_state?id=eq.1'));
      const headers = init?.headers as Record<string, string>;
      assert.equal(headers.apikey, cfg.serviceRoleKey);
      assert.equal(headers.Authorization, `Bearer ${cfg.serviceRoleKey}`);
      return new Response(
        JSON.stringify([{ data: { users: [{ id: 1, name: 'nobi' }] } }]),
        { status: 200 },
      );
    }) as typeof fetch;
    const loaded = await loadSnapshot(cfg);
    assert.equal(loaded?.users?.[0]?.name, 'nobi');
  });

  it('saveSnapshot: upsert id=1 dengan merge-duplicates', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen.url = String(url); seen.init = init;
      return new Response(null, { status: 201 });
    }) as typeof fetch;
    await saveSnapshot(cfg, { users: [{ id: 1 }] });
    assert.equal(seen.init?.method, 'POST');
    const headers = seen.init?.headers as Record<string, string>;
    assert.ok(headers.Prefer.includes('resolution=merge-duplicates'));
    const body = JSON.parse(String(seen.init?.body)) as { id: number; data: unknown };
    assert.equal(body.id, 1);
    assert.deepEqual(body.data, { users: [{ id: 1 }] });
  });

  it('loadSnapshot gagal HTTP -> error jelas soal migrasi', async () => {
    globalThis.fetch = (async () =>
      new Response('not found', { status: 404 })) as typeof fetch;
    await assert.rejects(() => loadSnapshot(cfg), /0001_tuyul\.sql/);
  });
});
