/**
 * Regresi: login terlihat gagal setelah logout karena race snapshot.
 * Respons login dulu dikirim sebelum snapshot (sesi) tersimpan, dan
 * request bersamaan (tick engine) bisa menimpa snapshot baru dengan
 * yang basi. Sekarang: simpan bersyarat versi + respons sesudah simpan
 * + endpoint auth diulang saat konflik.
 * Plus toast: id unik per kemunculan + stack anti-tumpang-tindih.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { handleRequest, initDb } from '../src/server/index.js';
import {
  loadSnapshotVersioned,
  saveSnapshotConditional,
  serializeDb,
} from '../src/server/store.js';

const cfg = { url: 'https://contoh.supabase.co', serviceRoleKey: 'kunci-palsu' };
const realFetch = globalThis.fetch;

before(() => {
  process.env.TUYUL_LOGIN_PASSWORD = 'kata-sandi-awal-123';
  process.env.SUPABASE_URL = cfg.url;
  process.env.SUPABASE_SERVICE_ROLE_KEY = cfg.serviceRoleKey;
});
after(() => {
  globalThis.fetch = realFetch;
  delete process.env.TUYUL_LOGIN_PASSWORD;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe('snapshot bersyarat versi', () => {
  it('loadSnapshotVersioned mengembalikan data + updated_at', async () => {
    globalThis.fetch = (async (url: string) => {
      assert.ok(String(url).includes('select=data,updated_at'));
      return new Response(
        JSON.stringify([
          { data: { users: [{ id: 1 }] }, updated_at: '2026-12-10T00:00:00.000Z' },
        ]),
        { status: 200 },
      );
    }) as typeof fetch;
    const loaded = await loadSnapshotVersioned(cfg);
    assert.equal(loaded.version, '2026-12-10T00:00:00.000Z');
    assert.equal(loaded.data?.users?.[0]?.id, 1);
  });

  it('saveSnapshotConditional: konflik versi -> false, cocok -> true', async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen.push(String(url));
      assert.equal(init?.method, 'PATCH');
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;
    assert.equal(
      await saveSnapshotConditional(cfg, { users: [] }, '2026-12-10T00:00:00.000Z'),
      false,
    );
    assert.ok(seen[0].includes('updated_at=eq.2026-12-10T00%3A00%3A00.000Z'));

    globalThis.fetch = (async () =>
      new Response(JSON.stringify([{ id: 1 }]), { status: 200 })) as typeof fetch;
    assert.equal(
      await saveSnapshotConditional(cfg, { users: [] }, '2026-12-10T00:00:00.000Z'),
      true,
    );
  });
});

describe('login deploy tahan race snapshot', () => {
  it('konflik simpan pertama diulang; respons login sesudah simpan sukses', async () => {
    const source = new DatabaseSync(':memory:');
    initDb(source);
    const snapshot = serializeDb(source);
    source.close();

    const events: string[] = [];
    let loads = 0;
    let saves = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        loads++;
        return new Response(
          JSON.stringify([
            {
              data: snapshot,
              updated_at: `2026-12-10T00:00:0${loads}.000Z`,
            },
          ]),
          { status: 200 },
        );
      }
      saves++;
      events.push(`save-${saves}`);
      // Simpan pertama kalah race (request lain duluan), kedua menang.
      return new Response(JSON.stringify(saves === 1 ? [] : [{ id: 1 }]), {
        status: 200,
      });
    }) as typeof fetch;

    const body = JSON.stringify({
      username: 'nobi',
      password: 'kata-sandi-awal-123',
    });
    const req = Readable.from([Buffer.from(body)]) as never as Record<
      string,
      unknown
    >;
    req.method = 'POST';
    req.url = '/api/auth/login';
    req.headers = { 'content-type': 'application/json' };

    let status = 0;
    let payload = '';
    let setCookie = '';
    const res = {
      headersSent: false,
      setHeader() {},
      writeHead(code: number, headers?: Record<string, string>) {
        status = code;
        setCookie = headers?.['Set-Cookie'] ?? '';
        this.headersSent = true;
        events.push('response');
      },
      end(chunk?: string) {
        if (chunk) payload += chunk;
      },
    };
    await handleRequest(req as never, res as never);

    assert.equal(status, 200);
    assert.equal(JSON.parse(payload).authenticated, true);
    assert.ok(setCookie.startsWith('tuyul_session='));
    assert.equal(saves, 2, 'login diulang sekali setelah konflik');
    assert.deepEqual(events, ['save-1', 'save-2', 'response'],
      'respons hanya dikirim setelah snapshot tersimpan');
  });
});

describe('toast tidak nyangkut / tidak tumpang tindih', () => {
  const ui = readFileSync('src/web/components/ui.tsx', 'utf8');
  const css = readFileSync('src/web/styles.css', 'utf8');
  const app = readFileSync('src/web/App.tsx', 'utf8');

  it('useToast memberi id unik agar pesan sama bisa muncul lagi', () => {
    assert.ok(ui.includes('export function useToast'));
    assert.ok(ui.includes('id: ++toastSeq'));
    assert.ok(ui.includes('[messageId, tone]'));
  });

  it('toast sukses+error bertumpuk dalam stack, bukan posisi sama', () => {
    assert.ok(css.includes('.toast-stack'));
    for (const page of ['Bots', 'Dashboard', 'Profile']) {
      const src = readFileSync(`src/web/pages/${page}.tsx`, 'utf8');
      assert.ok(src.includes('className="toast-stack"'), page);
      assert.ok(src.includes('useToast()'), page);
    }
  });

  it('interval tick engine dibersihkan saat logout', () => {
    assert.ok(app.includes('tickIntervalRef'));
    assert.ok(app.includes('window.clearInterval(tickIntervalRef.current)'));
  });
});
