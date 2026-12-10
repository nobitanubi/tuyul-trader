import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), 'utf8');

describe('dashboard platform /ctrl', () => {
  it('path /ctrl merender dashboard kontrol terpisah', () => {
    const main = read('src/web/main.tsx');
    assert.match(main, /pathname\.replace/);
    assert.match(main, /"\/ctrl"/);
    assert.match(main, /<Control \/>/);
    const control = read('src/web/pages/Control.tsx');
    assert.match(control, /Dashboard Platform/);
    assert.match(control, /\/api\/ctrl\/overview/);
    assert.match(control, /Status Sistem/);
    assert.match(control, /Akses ditolak/);
    assert.doesNotMatch(control, />Aplikasi pengguna</);
  });

  it('klien pengguna tidak menampilkan panel admin/status sistem', () => {
    for (const path of [
      'src/web/App.tsx',
      'src/web/pages/Profile.tsx',
      'src/web/pages/Analytics.tsx',
      'src/web/pages/Dashboard.tsx',
      'src/web/pages/Bots.tsx',
      'src/web/pages/Transactions.tsx',
    ]) {
      const source = read(path);
      assert.doesNotMatch(source, /Panel Admin|Status Sistem|\/api\/admin\/|\/api\/ctrl\/|\/api\/ops\/status/, path);
    }
  });

  it('endpoint kontrol dan status sistem diotorisasi server-side', () => {
    const server = read('src/server/index.ts');
    assert.match(server, /path === '\/api\/ctrl\/overview'/);
    assert.match(server, /Dashboard platform hanya untuk pemilik\/admin/);
    assert.match(server, /requireCtrlAdmin\(account\.id\)/);
    assert.match(server, /Dashboard kontrol wajib 2FA/);
    assert.match(server, /\/api\/ctrl\/totp\/setup/);
    assert.doesNotMatch(server, /Aktifkan 2FA dulu di Profil/);
    assert.doesNotMatch(server, /\/api\/admin\//);
  });
});
