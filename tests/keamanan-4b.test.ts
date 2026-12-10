import assert from "node:assert/strict";
import { createECDH, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  clearFailedLogins, ensureAuthTables, loginLockSeconds, recordFailedLogin,
} from "../src/server/auth.js";
import { claimTrialLiveApiKey, liveGlobalEnabled } from "../src/server/entitlement.js";
import {
  assertPushEndpointSafe, encryptPushPayload, processPushOutbox,
  pushSubscriptionError, savePushSubscription, vapidAuthorization,
} from "../src/server/notifications.js";

test("brute force: sukses akun lain tidak membuka kunci korban; sah se-IP tidak ikut terkunci", () => {
  const db = new DatabaseSync(":memory:"); ensureAuthTables(db);
  const ip = "iphash-attacker";
  for (let i = 0; i < 5; i++) {
    recordFailedLogin(db, ip, "korban");
    clearFailedLogins(db, ip, "akun-penyerang"); // login sukses akun lain
  }
  assert.ok(loginLockSeconds(db, ip, "korban") > 0);
  assert.equal(loginLockSeconds(db, ip, "pengguna-sah"), 0);
  // Backoff bertahap: kegagalan berikutnya setelah kunci pertama
  // memperpanjang ke kisaran 1 jam, lalu 24 jam.
  for (let i = 0; i < 5; i++) recordFailedLogin(db, ip, "korban");
  assert.ok(loginLockSeconds(db, ip, "korban") > 15 * 60);
  for (let i = 0; i < 5; i++) recordFailedLogin(db, ip, "korban");
  assert.ok(loginLockSeconds(db, ip, "korban") > 60 * 60);
  db.close();
});

const keys = () => {
  const ecdh = createECDH("prime256v1");
  return { p256dh: ecdh.generateKeys().toString("base64url"), auth: Buffer.from("0123456789abcdef").toString("base64url") };
};

test("push SSRF: allowlist, DNS privat, endpoint akun lain ditolak", async () => {
  assert.match(pushSubscriptionError({ endpoint: "https://evil.example.com/x", keys: keys() }) ?? "", /allowlist/);
  assert.equal(pushSubscriptionError({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: keys() }), null);
  assert.equal(pushSubscriptionError({ endpoint: "https://abc.notify.windows.com/x", keys: keys() }), null);
  await assert.rejects(
    assertPushEndpointSafe("https://fcm.googleapis.com/x", async () => [{ address: "127.0.0.1" }]),
    /privat/,
  );
  await assert.rejects(
    assertPushEndpointSafe("https://fcm.googleapis.com/x", async () => [{ address: "fe80::1" }]),
    /privat/,
  );
  const db = new DatabaseSync(":memory:");
  const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/sama", keys: keys() };
  assert.equal(savePushSubscription(db, 1, sub).ok, true);
  const stolen = savePushSubscription(db, 2, sub);
  assert.equal(stolen.ok, false);
  db.close();
});

test("push redirect ditolak fetch (redirect:error) dan tidak terkirim", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, tier TEXT, tier_granted_at TEXT, tier_expires_at TEXT, trial_live_started_at TEXT, trial_live_expires_at TEXT, trial_live_reset_at TEXT, trial_live_reset_count INTEGER DEFAULT 0);
    INSERT INTO users(id,username,tier) VALUES(1,'u','Premium');
    CREATE TABLE bots(id INTEGER PRIMARY KEY,user_id INTEGER,environment TEXT);
    CREATE TABLE settings(user_id INTEGER,key TEXT,value TEXT,PRIMARY KEY(user_id,key));`);
  const { createNotification } = await import("../src/server/notifications.js");
  const ecdh = createECDH("prime256v1"); const pub = ecdh.generateKeys();
  process.env.VAPID_PUBLIC_KEY = pub.toString("base64url");
  process.env.VAPID_PRIVATE_KEY = ecdh.getPrivateKey().toString("base64url");
  process.env.VAPID_SUBJECT = "mailto:admin@example.com";
  try {
    savePushSubscription(db, 1, { endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: keys() });
    createNotification(db, { userId: 1, kind: "security", title: "uji" });
    let redirectMode: string | undefined;
    const out = await processPushOutbox(db, {
      resolver: async () => [{ address: "142.250.1.1" }],
      fetchFn: (async (_url: string, init: RequestInit) => {
        redirectMode = init.redirect;
        throw new TypeError("redirect");
      }) as typeof fetch,
    });
    assert.equal(redirectMode, "error");
    assert.equal(out.sent, 0); assert.equal(out.failed, 1);
  } finally {
    delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY; delete process.env.VAPID_SUBJECT;
    db.close();
  }
});

test("RFC 8291 test vector aes128gcm byte-exact", () => {
  const body = encryptPushPayload(
    "When I grow up, I want to be a watermelon",
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    "BTBZMqHH6r4Tts7J_aSIgg",
    { ephemeralPrivateKey: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", salt: "DGv6ra1nlYgDCS1FRnbzlw" },
  );
  assert.equal(body.toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("RFC 8292 VAPID: klaim aud/exp/sub + tanda tangan ES256 valid", () => {
  const priv = "nCScek-QpEjmOOlT-rQ38nZzvdPlqa00Zy0i6m2OJvY";
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(priv, "base64url"));
  const pub = ecdh.getPublicKey();
  const cfg = { publicKey: pub.toString("base64url"), privateKey: priv, subject: "mailto:push@example.com" };
  const header = vapidAuthorization("https://push.example.net/push/x", cfg, 1453523768 - 12 * 3600);
  const jwt = /vapid t=([^,]+), k=(.+)/.exec(header)!;
  const [h, claimsB64, sig] = jwt[1].split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { typ: "JWT", alg: "ES256" });
  assert.deepEqual(JSON.parse(Buffer.from(claimsB64, "base64url").toString()),
    { aud: "https://push.example.net", exp: 1453523768, sub: "mailto:push@example.com" });
  const key = createPublicKey({ key: { kty: "EC", crv: "P-256",
    x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33, 65).toString("base64url") }, format: "jwk" });
  assert.equal(cryptoVerify("sha256", Buffer.from(`${h}.${claimsB64}`),
    { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")), true);
});

test("trial Live hook hash API key unik platform, Live tetap terkunci", () => {
  const db = new DatabaseSync(":memory:");
  assert.equal(claimTrialLiveApiKey(db, 1, "KEY-RAHASIA-UJI").ok, true);
  assert.equal(claimTrialLiveApiKey(db, 1, "KEY-RAHASIA-UJI").ok, true);
  assert.equal(claimTrialLiveApiKey(db, 2, "KEY-RAHASIA-UJI").ok, false);
  const rows = db.prepare("SELECT api_key_hash FROM trial_live_key_hashes").all() as { api_key_hash: string }[];
  assert.equal(rows.length, 1);
  assert.match(rows[0].api_key_hash, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(rows[0].api_key_hash, /KEY/);
  assert.equal(liveGlobalEnabled(), false);
  db.close();
});

test("avatar lewat sanitasi gambar + simpan luar snapshot", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/server/index.ts", import.meta.url), "utf8");
  assert.match(src, /validateAndSanitizeImageDataUrl\(v, \{[^}]*label: 'Foto profil'[^}]*maxDimension: 1024/s);
  assert.match(src, /kind: 'avatar'.*dataUrl: image\.dataUrl/s);
});
