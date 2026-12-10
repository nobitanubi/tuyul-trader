import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');

describe('fase6 operasional', () => {
  it('hanya api/index.js, rewrite /api tetap ada', () => {
    assert.deepEqual(readdirSync(join(process.cwd(), 'api')), ['index.js']);
    const vercel = JSON.parse(read('vercel.json')) as { rewrites: { source: string; destination: string }[]; regions: string[] };
    assert.ok(vercel.rewrites.some((r) => r.source === '/api/:path*' && r.destination.includes('/api/index.js')));
    assert.deepEqual(vercel.regions, ['fra1'], 'region tidak diubah');
  });
  it('health tanpa sesi hanya {ok:true}', () => {
    const server = read('src/server/index.ts');
    assert.match(server, /if \(!account\) return sendJson\(res, 200, \{ ok: true \}\)/);
    assert.match(server, /pathname === '\/api\/health'\) \{\s*return sendJson\(res, 200, \{ ok: true \}\)/);
  });
  it('UI /ctrl memperingatkan worker tidak terbaru + SL tidak dijaga 24 jam', () => {
    const ctrl = read('src/web/pages/Control.tsx');
    assert.match(ctrl, /Worker 24 jam tidak berdenyut terbaru/);
    assert.match(ctrl, /stop-loss \(SL\) tidak dijaga 24 jam/);
    assert.match(ctrl, /dashboard dibuka atau cron harian/);
  });
  it('CI Node 24 lengkap + pretest generator ikon', () => {
    const ci = read('.github/workflows/ci.yml');
    for (const step of ['node-version: 24', 'npm ci', 'tsconfig.json', 'tsconfig.server.json', 'build:deploy', 'npm test', 'npm audit --audit-level=high']) {
      assert.ok(ci.includes(step), step);
    }
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    assert.equal(pkg.scripts.pretest, 'node scripts/generate-pwa-icons.mjs');
    assert.ok(existsSync(join(process.cwd(), 'public/icon-192.png')));
  });
  it('README rekomendasi region sewilayah tanpa mengubah vercel.json', () => {
    assert.match(read('README.md'), /sin1[\s\S]*sewilayah|sewilayah[\s\S]*sin1/);
  });
});
