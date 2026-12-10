import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  accountEntitlement, activateTrialLive, entryGateBlock,
  ensureEntitlementSchema, listEntitlementPackages, updateEntitlementPackage,
} from '../src/server/entitlement.js';
import { initDb } from '../src/server/index.js';
import { listPaymentPlans, publicPaymentConfig, syncPremiumCatalogPlan } from '../src/server/payments.js';
import { hydrateDb, serializeDb } from '../src/server/store.js';

const nowIso = () => new Date().toISOString();
function user(db: DatabaseSync, name: string, premium = false, trial = false): number {
  const r = db.prepare(
    `INSERT INTO users (name, username, tier, tier_granted_at, balance_idr,
       trial_live_started_at, trial_live_expires_at, created_at)
     VALUES (?, ?, ?, ?, 10000000, ?, ?, ?)`,
  ).run(name, name, premium ? 'Premium' : 'Gratis', premium ? nowIso() : null,
    trial ? nowIso() : null,
    trial ? new Date(Date.now() + 86400000).toISOString() : null, nowIso());
  return Number(r.lastInsertRowid);
}

describe('katalog paket entitlement', () => {
  it('seed idempoten Gratis/Trial/Premium dari definisi nyata', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    ensureEntitlementSchema(db); ensureEntitlementSchema(db);
    const pkgs = listEntitlementPackages(db);
    assert.deepEqual(pkgs.map((p) => [p.key, p.testnetQuota, p.liveQuota, p.durationDays]),
      [['gratis', 5, 0, null], ['trial', 5, 1, 3], ['premium', 5, 20, null]]);
  });

  it('edit owner mengalir ke entitlement, fitur, nama, dan audit', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const owner = user(db, 'owner1'); const gratis = user(db, 'gratisx');
    updateEntitlementPackage(db, 'gratis', {
      name: 'Pemula', testnetQuota: 2,
      features: { analyticsAdvanced: true },
    }, owner);
    const ent = accountEntitlement(db, gratis);
    assert.equal(ent.tier.label, 'Pemula');
    assert.equal(ent.quotas.testnet.max, 2);
    assert.equal(ent.features.analyticsAdvanced.allowed, true);
    assert.equal(ent.packages.find((p) => p.key === 'gratis')?.name, 'Pemula');
    const audit = db.prepare(
      "SELECT detail FROM audit_log WHERE action='ctrl.package_updated'",
    ).get() as { detail: string };
    assert.match(audit.detail, /Pemula/);
  });

  it('snapshot round-trip mempertahankan edit katalog', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const owner = user(db, 'owner2');
    updateEntitlementPackage(db, 'premium', { liveQuota: 7 }, owner);
    const snap = serializeDb(db);
    assert.equal(snap.entitlement_packages.length, 3);
    const db2 = new DatabaseSync(':memory:'); initDb(db2); hydrateDb(db2, snap);
    assert.equal(listEntitlementPackages(db2).find((p) => p.key === 'premium')?.liveQuota, 7);
  });

  it('harga/durasi Premium katalog menjadi opsi checkout; nonaktif menghentikan penjualan', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const owner = user(db, 'owner3');
    updateEntitlementPackage(db, 'premium', { priceIdr: 99000, durationDays: 30 }, owner);
    syncPremiumCatalogPlan(db);
    const plans = listPaymentPlans(db, { activeOnly: true });
    assert.equal(plans.length, 1);
    assert.equal(plans[0].packageKey, 'premium');
    assert.equal(plans[0].priceIdr, 99000);
    updateEntitlementPackage(db, 'premium', { active: false }, owner);
    assert.equal(listPaymentPlans(db, { activeOnly: true }).length, 0);
    assert.equal(publicPaymentConfig(db).plans.length, 0);
  });

  it('user Premium/trial existing tidak rusak saat paket dinonaktifkan', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const owner = user(db, 'owner4');
    const premium = user(db, 'prem1', true);
    const trial = user(db, 'trial1', false, true);
    updateEntitlementPackage(db, 'premium', { active: false }, owner);
    updateEntitlementPackage(db, 'trial', { active: false }, owner);
    assert.equal(accountEntitlement(db, premium).quotas.live.max, 20);
    const trialEnt = accountEntitlement(db, trial);
    assert.equal(trialEnt.trial.status, 'active');
    assert.equal(trialEnt.quotas.live.max, 1);
  });

  it('invariant: Gratis tidak bisa nonaktif, fitur pengaman tidak bisa dikunci, batas valid', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const owner = user(db, 'owner5');
    assert.throws(() => updateEntitlementPackage(db, 'gratis', { active: false }, owner), /tidak bisa dinonaktifkan/);
    assert.throws(() => updateEntitlementPackage(db, 'gratis',
      { features: { stopDarurat: false } as never }, owner), /pengaman/);
    assert.throws(() => updateEntitlementPackage(db, 'gratis', { testnetQuota: 101 }, owner), /0-100/);
    assert.throws(() => updateEntitlementPackage(db, 'trial', { durationDays: 0 }, owner), /1-365/);
    assert.throws(() => updateEntitlementPackage(db, 'premium', { priceIdr: 500 }, owner), /Rp1\.000/);
  });

  it('trial tidak terbakar saat Live terkunci walau durasi diedit; gate Live tetap terkunci', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const owner = user(db, 'owner6'); const gratis = user(db, 'gratisy');
    updateEntitlementPackage(db, 'trial', { durationDays: 7, liveQuota: 2 }, owner);
    const result = activateTrialLive(db, gratis);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.status, 423);
    const row = db.prepare('SELECT trial_live_started_at FROM users WHERE id=?').get(gratis) as { trial_live_started_at: string | null };
    assert.equal(row.trial_live_started_at, null);
    const ent = accountEntitlement(db, gratis);
    assert.equal(ent.trial.durationDays, 7);
    assert.equal(entryGateBlock({ entitlement: ent, environment: 'live', source: 'dashboard', botRankInEnvironment: 1 })?.code,
      'live_global_locked');
  });

  it('UI /ctrl menampilkan katalog tiga paket dan klien membaca packages', () => {
    const ctrl = readFileSync(join(process.cwd(), 'src/web/components/ControlPackages.tsx'), 'utf8');
    const profile = readFileSync(join(process.cwd(), 'src/web/pages/Profile.tsx'), 'utf8');
    assert.match(ctrl, /Katalog Paket/);
    assert.match(ctrl, /\/api\/ctrl\/packages\//);
    assert.match(ctrl, /Fitur pengaman/);
    assert.match(profile, /entitlement\?\.packages/);
  });
});
