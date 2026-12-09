/**
 * Regresi lemot pasca-deploy komprehensif: snapshot membengkak oleh
 * audit bot.decision tiap tick, health memuat snapshot penuh, dan
 * simpan snapshot mengunduh balik seluruh data.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  MAX_DECISION_AUDIT_ROWS,
  pruneSnapshotAudit,
  saveSnapshotConditional,
  type Snapshot,
} from '../src/server/store.js';
import { handleRequest } from '../src/server/index.js';

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe('performa snapshot', () => {
  it('prune audit keputusan lama, baris penting (topup/auth) tetap', () => {
    const rows: Record<string, unknown>[] = [
      { id: 1, action: 'topup', detail: '{"amountIdr":1000}' },
      { id: 2, action: 'auth.login', detail: '{}' },
    ];
    for (let i = 0; i < MAX_DECISION_AUDIT_ROWS + 500; i++) {
      rows.push({ id: 100 + i, action: 'bot.decision', detail: '{"action":"hold"}' });
    }
    const pruned = pruneSnapshotAudit({ audit_log: rows } as Snapshot);
    assert.equal(pruned.audit_log.length, MAX_DECISION_AUDIT_ROWS + 2);
    assert.equal(pruned.audit_log[0].action, 'topup');
    assert.equal(pruned.audit_log[1].action, 'auth.login');
    // Yang dipertahankan adalah keputusan TERBARU.
    assert.equal(pruned.audit_log.at(-1)?.id, 100 + MAX_DECISION_AUDIT_ROWS + 499);
  });

  it('simpan bersyarat hanya meminta updated_at, bukan snapshot balik', async () => {
    let seenUrl = '';
    globalThis.fetch = (async (url: string) => {
      seenUrl = String(url);
      return new Response(JSON.stringify([{ updated_at: '2026-12-10T00:00:01.000Z' }]), { status: 200 });
    }) as typeof fetch;
    const ok = await saveSnapshotConditional(
      { url: 'https://contoh.supabase.co', serviceRoleKey: 'palsu' },
      { users: [] },
      '2026-12-10T00:00:00.000Z',
    );
    assert.equal(ok, true);
    assert.ok(seenUrl.includes('select=updated_at'), seenUrl);
  });

  it('health tanpa sesi tidak menyentuh Supabase sama sekali', async () => {
    process.env.SUPABASE_URL = 'https://contoh.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'palsu';
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('[]', { status: 200 });
    }) as typeof fetch;
    const req = Readable.from([]) as unknown as IncomingMessage;
    req.method = 'GET';
    req.url = '/api/health';
    req.headers = {};
    let status = 0;
    let body = '';
    const fakeRes = {
      headersSent: false,
      setHeader() {},
      writeHead(code: number) { status = code; fakeRes.headersSent = true; return fakeRes; },
      end(chunk?: string) { body += chunk ?? ''; fakeRes.headersSent = true; },
    };
    const res = fakeRes as unknown as ServerResponse;
    await handleRequest(req, res);
    assert.equal(status, 200);
    assert.equal(JSON.parse(body).ok, true);
    assert.equal(fetchCalls, 0, 'health publik harus jalur cepat tanpa snapshot');
  });
});
