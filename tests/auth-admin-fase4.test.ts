import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  clientIpHash, isAdminAccount, loginLockSeconds, recordFailedLogin,
  registerAccount, seedAdminRoles,
} from '../src/server/auth.js';
import { initDb } from '../src/server/index.js';

describe('fase4 auth/admin', () => {
  it('XFF hanya dipercaya di Vercel/trust proxy, selain itu socket', () => {
    const oldVercel = process.env.VERCEL;
    const oldTrust = process.env.TUYUL_TRUST_PROXY;
    delete process.env.VERCEL; delete process.env.TUYUL_TRUST_PROXY;
    try {
      const spoofed = clientIpHash({ 'x-forwarded-for': '1.2.3.4' }, '9.9.9.9');
      assert.equal(spoofed, clientIpHash({}, '9.9.9.9'));
      process.env.TUYUL_TRUST_PROXY = '1';
      assert.notEqual(clientIpHash({ 'x-forwarded-for': '1.2.3.4' }, '9.9.9.9'), spoofed);
    } finally {
      if (oldVercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = oldVercel;
      if (oldTrust === undefined) delete process.env.TUYUL_TRUST_PROXY; else process.env.TUYUL_TRUST_PROXY = oldTrust;
    }
  });

  it('rate limit per username+IP: user lain di IP sama tidak ikut terkunci', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const ip = clientIpHash({}, '9.9.9.9');
    for (let i = 0; i < 5; i++) recordFailedLogin(db, ip, 'korban');
    assert.ok(loginLockSeconds(db, ip, 'korban') > 0);
    assert.equal(loginLockSeconds(db, ip, 'oranglain'), 0);
  });

  it('daftar username admin env belum terdaftar diblokir; seed role hanya akun terdaftar', () => {
    const old = process.env.TUYUL_ADMIN_USERNAMES;
    process.env.TUYUL_ADMIN_USERNAMES = 'bosbesar';
    try {
      const db = new DatabaseSync(':memory:'); initDb(db);
      const blocked = registerAccount(db, 'bosbesar', 'kata-sandi-123', 'kata-sandi-123', true);
      assert.equal(blocked.ok, false);
      seedAdminRoles(db);
      const row = db.prepare("SELECT COUNT(*) AS c FROM users WHERE username='bosbesar'").get() as { c: number };
      assert.equal(row.c, 0, 'seed tidak membuat akun');
      // Akun yang sudah terdaftar sebelum env dipasang mendapat role.
      const reg = registerAccount(db, 'calonadmin', 'kata-sandi-123', 'kata-sandi-123', true);
      assert.equal(reg.ok, true);
      if (reg.ok) {
        process.env.TUYUL_ADMIN_USERNAMES = 'calonadmin';
        seedAdminRoles(db);
        assert.equal(isAdminAccount(db, reg.account.id), true);
      }
    } finally {
      if (old === undefined) delete process.env.TUYUL_ADMIN_USERNAMES;
      else process.env.TUYUL_ADMIN_USERNAMES = old;
    }
  });
});
