import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  accountEntitlement, activateTrialLive, requestTrialActivationByCtrl,
  updateEntitlementPackage,
} from '../src/server/entitlement.js';
import { initDb } from '../src/server/index.js';
import { isKnownApiPath } from '../src/server/routes-known.js';

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
function user(db: DatabaseSync, name: string): number {
  const r = db.prepare(
    `INSERT INTO users (name, username, tier, balance_idr, created_at)
     VALUES (?, ?, 'Gratis', 10000000, ?)`,
  ).run(name, name, new Date().toISOString());
  return Number(r.lastInsertRowid);
}

describe('ctrl Pengguna akordeon + aliran katalog Trial', () => {
  it('katalog Trial aktif -> tombol tersedia; nonaktif -> tombol tidak tersedia', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const owner = user(db, 'owner_trial'); const target = user(db, 'target_trial');

    let ent = accountEntitlement(db, target);
    assert.equal(ent.packages.find((p) => p.key === 'trial')?.active, true);
    assert.equal(ent.trial.packageActive, true);
    assert.equal(ent.trial.buttonAvailable, true);
    assert.equal(ent.trial.requirements.find((r) => r.key === 'trial_package_active')?.status, 'met');

    updateEntitlementPackage(db, 'trial', { active: false }, owner);
    ent = accountEntitlement(db, target);
    assert.equal(ent.packages.find((p) => p.key === 'trial')?.active, false);
    assert.equal(ent.trial.packageActive, false);
    assert.equal(ent.trial.buttonAvailable, false);
    assert.equal(ent.trial.requirements.find((r) => r.key === 'trial_package_active')?.status, 'unmet');
    assert.match(ent.trial.lockReason ?? '', /dinonaktifkan/);

    const client = activateTrialLive(db, target);
    assert.equal(client.ok, false);
    if (!client.ok) assert.equal(client.status, 409, 'katalog nonaktif ditolak sebelum kunci Live');
  });

  it('tombol ctrl memeriksa kesiapan, audit, dan tidak membakar trial saat Live terkunci/nonaktif', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const owner = user(db, 'owner_ctrl'); const target = user(db, 'target_ctrl');

    let result = requestTrialActivationByCtrl(db, owner, target, 'target_ctrl');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 423);
      assert.match(result.error, /katalog.*Live global masih terkunci.*tidak terbakar/);
    }

    updateEntitlementPackage(db, 'trial', { active: false }, owner);
    result = requestTrialActivationByCtrl(db, owner, target, 'target_ctrl');
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.status, 409);

    const row = db.prepare(
      'SELECT trial_live_started_at, trial_live_expires_at FROM users WHERE id = ?',
    ).get(target) as { trial_live_started_at: string | null; trial_live_expires_at: string | null };
    assert.deepEqual([row.trial_live_started_at, row.trial_live_expires_at], [null, null]);
    const audits = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'ctrl.trial_activate_blocked' ORDER BY id",
    ).all() as { detail: string }[];
    assert.equal(audits.length, 2);
    assert.match(audits[0].detail, /live_global_locked/);
    assert.match(audits[1].detail, /trial_package_inactive/);
    assert.equal(isKnownApiPath('/api/ctrl/users/target_ctrl/trial/activate'), true);
  });

  it('kartu collapsed akordeon, chip fitur hilang, tombol trial dari overview.packages', () => {
    const control = read('src/web/pages/Control.tsx');
    assert.match(control, /expandedUsers/);
    assert.match(control, /aria-expanded=\{expanded\}/);
    assert.match(control, /aria-controls=\{detailId\}/);
    assert.match(control, /data\.packages\?\.find\(\(pkg\) => pkg\.key === "trial"\)/);
    assert.match(control, /trialButtonAvailable = trialPackageActive && u\.trial\?\.status === "available"/);
    assert.match(control, /Periksa kesiapan trial/);
    assert.match(control, /\/trial\/activate/);
    assert.doesNotMatch(control, /ctrl-feature-list|FEATURE_LABELS/);
    for (const chip of ['Worker 24 jam', 'Backtest lanjutan', 'Analitik lanjutan', 'Ekspor JSON', 'Web Push']) {
      const userSection = control.slice(control.indexOf('page === "pengguna"'), control.indexOf('page === "audit"'));
      assert.doesNotMatch(userSection, new RegExp(chip), chip);
    }
    const profile = read('src/web/pages/Profile.tsx');
    // Tahap 5: tombol klien nonaktif selama canActivate false (bukan klik lalu 423).
    assert.match(profile, /trial\?\.canActivate/);
    assert.match(profile, /\/api\/entitlement\/trial-live\/activate/);
    assert.match(profile, /Aktifkan paket trial/);
  });
});
