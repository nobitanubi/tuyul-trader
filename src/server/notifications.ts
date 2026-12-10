// Pusat notifikasi in-app + Web Push Tuyul Trader (server-only).
//
// In-app selalu nyata: baris `notifications` per akun (isolasi user_id),
// dibuat dari event engine/akun (TP/SL/stop/error/keamanan) sesuai
// preferensi jenis di settings. Web Push (RFC 8030/8291/8292) hanya
// aktif bila operator mengisi VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY +
// VAPID_SUBJECT di env server — tanpa itu status dilaporkan jujur
// "belum dikonfigurasi" dan tidak ada push yang diklaim terkirim.
// Pengiriman push lewat outbox persisten yang diproses di akhir tick
// engine/worker/cron, jadi request pengguna tidak menunggu push service
// dan kegagalan bisa dicoba lagi (maks 3x); subscription mati
// (404/410 dari push service) dihapus.

import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { lookup } from "node:dns/promises";
import { accountEntitlement, isPremium } from "./entitlement.js";

export const NOTIFICATION_KINDS = [
  "take_profit",
  "stop_loss",
  "stop",
  "error",
  "security",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

const PREF_KEYS: Record<NotificationKind, string> = {
  take_profit: "notif_take_profit",
  stop_loss: "notif_stop_loss",
  stop: "notif_stop",
  error: "notif_error",
  security: "notif_security",
};

export const MAX_NOTIFICATIONS_PER_USER = 200;
export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 5;

export function ensureNotificationTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL,
      kind       TEXT NOT NULL,
      title      TEXT NOT NULL,
      body       TEXT NOT NULL DEFAULT '',
      bot_id     INTEGER,
      pair       TEXT,
      dedupe_key TEXT,
      read_at    TEXT,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_dedupe
      ON notifications (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_notifications_user
      ON notifications (user_id, id DESC);
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL,
      endpoint   TEXT NOT NULL UNIQUE,
      p256dh     TEXT NOT NULL,
      auth       TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS push_outbox (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      notification_id INTEGER NOT NULL,
      subscription_id INTEGER NOT NULL,
      status          TEXT NOT NULL DEFAULT 'pending',
      attempts        INTEGER NOT NULL DEFAULT 0,
      last_error      TEXT,
      created_at      TEXT NOT NULL,
      sent_at         TEXT
    );
  `);
}

function settingValue(db: DatabaseSync, userId: number, key: string): string | null {
  try {
    const row = db
      .prepare("SELECT value FROM settings WHERE user_id = ? AND key = ?")
      .get(userId, key) as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

export type NotificationPreferences = Record<NotificationKind, boolean> & {
  /** Saklar utama lama (settings.notifications). */
  enabled: boolean;
};

export function notificationPreferences(
  db: DatabaseSync,
  userId: number,
): NotificationPreferences {
  const prefs = {
    enabled: settingValue(db, userId, "notifications") !== "false",
  } as NotificationPreferences;
  for (const kind of NOTIFICATION_KINDS) {
    prefs[kind] = settingValue(db, userId, PREF_KEYS[kind]) !== "false";
  }
  return prefs;
}

export function setNotificationPreferences(
  db: DatabaseSync,
  userId: number,
  patch: Partial<NotificationPreferences>,
): NotificationPreferences {
  const write = (key: string, value: boolean) =>
    db
      .prepare(
        `INSERT INTO settings (user_id, key, value) VALUES (?, ?, ?)
         ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value`,
      )
      .run(userId, key, String(value));
  if (typeof patch.enabled === "boolean") write("notifications", patch.enabled);
  for (const kind of NOTIFICATION_KINDS) {
    if (typeof patch[kind] === "boolean") write(PREF_KEYS[kind], patch[kind]);
  }
  return notificationPreferences(db, userId);
}

export interface AppNotification {
  id: number;
  kind: NotificationKind;
  title: string;
  body: string;
  botId: number | null;
  pair: string | null;
  readAt: string | null;
  createdAt: string;
}

interface NotificationRow {
  id: number;
  kind: string;
  title: string;
  body: string;
  bot_id: number | null;
  pair: string | null;
  read_at: string | null;
  created_at: string;
}

const toNotification = (row: NotificationRow): AppNotification => ({
  id: row.id,
  kind: row.kind as NotificationKind,
  title: row.title,
  body: row.body,
  botId: row.bot_id,
  pair: row.pair,
  readAt: row.read_at,
  createdAt: row.created_at,
});

/**
 * Buat notifikasi in-app (+ antrean push bila VAPID terkonfigurasi)
 * bila saklar utama & preferensi jenisnya aktif. dedupeKey mencegah
 * event yang sama (mis. error berulang) membanjiri pusat notifikasi.
 * Mengembalikan null bila dimatikan preferensi / duplikat. Tidak
 * pernah melempar: notifikasi tidak boleh menjatuhkan tick/request.
 */
export function createNotification(
  db: DatabaseSync,
  input: {
    userId: number;
    kind: NotificationKind;
    title: string;
    body?: string;
    botId?: number | null;
    pair?: string | null;
    dedupeKey?: string | null;
  },
): AppNotification | null {
  try {
    ensureNotificationTables(db);
    const prefs = notificationPreferences(db, input.userId);
    if (!prefs.enabled || !prefs[input.kind]) return null;
    const now = new Date().toISOString();
    const inserted = db
      .prepare(
        `INSERT OR IGNORE INTO notifications
           (user_id, kind, title, body, bot_id, pair, dedupe_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.userId,
        input.kind,
        input.title.slice(0, 160),
        (input.body ?? "").slice(0, 500),
        input.botId ?? null,
        input.pair ?? null,
        input.dedupeKey ?? null,
        now,
      );
    if (Number(inserted.changes) === 0) return null;
    const id = Number(inserted.lastInsertRowid);
    // Retensi: simpan 200 terbaru per akun; antrean push notifikasi
    // yang terbuang ikut dibersihkan agar tidak yatim di snapshot.
    db.prepare(
      `DELETE FROM push_outbox WHERE notification_id IN
         (SELECT id FROM notifications WHERE user_id = ? AND id NOT IN
           (SELECT id FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?))`,
    ).run(input.userId, input.userId, MAX_NOTIFICATIONS_PER_USER);
    db.prepare(
      `DELETE FROM notifications WHERE user_id = ? AND id NOT IN
         (SELECT id FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?)`,
    ).run(input.userId, input.userId, MAX_NOTIFICATIONS_PER_USER);
    // Web Push = fitur Premium; notifikasi keamanan (kind security)
    // selalu bebas. In-app tidak pernah digate.
    const pushAllowed =
      input.kind === "security" ||
      isPremium(accountEntitlement(db, input.userId));
    if (vapidConfig() && pushAllowed) {
      const subs = db
        .prepare("SELECT id FROM push_subscriptions WHERE user_id = ?")
        .all(input.userId) as { id: number }[];
      for (const sub of subs) {
        db.prepare(
          `INSERT INTO push_outbox (notification_id, subscription_id, created_at)
           VALUES (?, ?, ?)`,
        ).run(id, sub.id, now);
      }
    }
    const row = db
      .prepare("SELECT * FROM notifications WHERE id = ?")
      .get(id) as unknown as NotificationRow;
    return toNotification(row);
  } catch {
    return null;
  }
}

export function listNotifications(
  db: DatabaseSync,
  userId: number,
  limit = 50,
): { items: AppNotification[]; unread: number } {
  ensureNotificationTables(db);
  const capped = Math.min(100, Math.max(1, Math.floor(limit) || 50));
  const rows = db
    .prepare(
      "SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?",
    )
    .all(userId, capped) as unknown as NotificationRow[];
  const unread = (
    db
      .prepare(
        "SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL",
      )
      .get(userId) as { c: number }
  ).c;
  return { items: rows.map(toNotification), unread };
}

export function markNotificationRead(
  db: DatabaseSync,
  userId: number,
  id: number,
): boolean {
  ensureNotificationTables(db);
  const result = db
    .prepare(
      "UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL",
    )
    .run(new Date().toISOString(), id, userId);
  // Sudah terbaca sebelumnya tetap dianggap ada (idempoten).
  if (Number(result.changes) > 0) return true;
  const exists = db
    .prepare("SELECT id FROM notifications WHERE id = ? AND user_id = ?")
    .get(id, userId);
  return Boolean(exists);
}

export function markAllNotificationsRead(db: DatabaseSync, userId: number): number {
  ensureNotificationTables(db);
  const result = db
    .prepare(
      "UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL",
    )
    .run(new Date().toISOString(), userId);
  return Number(result.changes);
}

// ------------------------------------------------------------- Web Push

export interface VapidConfig {
  publicKey: string; // base64url, titik EC P-256 tak terkompresi (65 byte)
  privateKey: string; // base64url, skalar 32 byte
  subject: string; // mailto:… atau https://…
}

/** Konfigurasi VAPID dari env; null bila belum/tidak lengkap (jujur). */
export function vapidConfig(): VapidConfig | null {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim() ?? "";
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim() ?? "";
  const subject = process.env.VAPID_SUBJECT?.trim() ?? "";
  if (!publicKey || !privateKey || !subject) return null;
  try {
    const pub = Buffer.from(publicKey, "base64url");
    const priv = Buffer.from(privateKey, "base64url");
    if (pub.length !== 65 || pub[0] !== 0x04 || priv.length !== 32) return null;
    if (!/^(mailto:[^@\s]+@[^@\s]+|https:\/\/\S+)$/.test(subject)) return null;
    return { publicKey, privateKey, subject };
  } catch {
    return null;
  }
}

export function pushStatus(db: DatabaseSync, userId: number): {
  configured: boolean;
  publicKey: string | null;
  subscriptions: number;
  message: string;
  feature: { allowed: boolean; reason: string | null };
} {
  ensureNotificationTables(db);
  const cfg = vapidConfig();
  const subscriptions = (
    db
      .prepare("SELECT COUNT(*) AS c FROM push_subscriptions WHERE user_id = ?")
      .get(userId) as { c: number }
  ).c;
  return {
    configured: Boolean(cfg),
    publicKey: cfg?.publicKey ?? null,
    subscriptions,
    message: cfg
      ? "Web Push terkonfigurasi di server."
      : "Web Push belum dikonfigurasi di server (VAPID env kosong). Notifikasi in-app tetap berjalan.",
    // Status/unsubscribe bebas dibaca; subscribe + kirim push Premium
    // (kecuali kind security).
    feature: accountEntitlement(db, userId).features.webPush,
  };
}

export function isPrivateIp(address: string): boolean {
  const host = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host.includes(":") && !/^[0-9.]+$/.test(host)) return false; // hostname, bukan IP
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224;
  }
  return host === "::1" || host === "::" || host.startsWith("fe8") || host.startsWith("fe9")
    || host.startsWith("fea") || host.startsWith("feb") || host.startsWith("fc") || host.startsWith("fd")
    || host.startsWith("::ffff:127.") || host.startsWith("::ffff:10.") || host.startsWith("::ffff:192.168.");
}
const PUSH_HOST_ALLOWLIST = ["fcm.googleapis.com", "updates.push.services.mozilla.com"];
const PUSH_SUFFIX_ALLOWLIST = [".notify.windows.com", ".push.apple.com"];
export function pushHostAllowed(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (PUSH_HOST_ALLOWLIST.includes(host)) return true;
  if (PUSH_SUFFIX_ALLOWLIST.some((suffix) => host.endsWith(suffix) && host.length > suffix.length)) return true;
  return (process.env.PUSH_ALLOWED_HOSTS ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean)
    .some((entry) => entry.startsWith("*.") ? host.endsWith(entry.slice(1)) : host === entry);
}
export type PushResolver = (hostname: string) => Promise<{ address: string }[]>;
export async function assertPushEndpointSafe(
  endpoint: string,
  resolver: PushResolver = async (hostname) => lookup(hostname, { all: true }),
): Promise<void> {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || !pushHostAllowed(url.hostname)) {
    throw new Error("Endpoint push tidak ada di allowlist push service resmi.");
  }
  const addresses = await resolver(url.hostname);
  if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
    throw new Error("Endpoint push resolve ke alamat privat/loopback/link-local; ditolak.");
  }
}
function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 || a === 127 || a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  return isPrivateIp(host);
}

/** Validasi subscription dari browser; pesan error Indonesia atau null. */
export function pushSubscriptionError(sub: {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown };
}): string | null {
  if (typeof sub?.endpoint !== "string" || sub.endpoint.length > 2048) {
    return "Endpoint push tidak valid.";
  }
  let url: URL;
  try {
    url = new URL(sub.endpoint);
  } catch {
    return "Endpoint push tidak valid.";
  }
  if (url.protocol !== "https:" || isPrivateHost(url.hostname) || !pushHostAllowed(url.hostname)) {
    return "Endpoint push harus https dari push service resmi (allowlist).";
  }
  const p256dh = sub.keys?.p256dh;
  const auth = sub.keys?.auth;
  if (typeof p256dh !== "string" || typeof auth !== "string") {
    return "Kunci subscription push tidak lengkap.";
  }
  try {
    const pub = Buffer.from(p256dh, "base64url");
    const secret = Buffer.from(auth, "base64url");
    if (pub.length !== 65 || pub[0] !== 0x04 || secret.length < 16) {
      return "Kunci subscription push tidak valid.";
    }
  } catch {
    return "Kunci subscription push tidak valid.";
  }
  return null;
}

export function savePushSubscription(
  db: DatabaseSync,
  userId: number,
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
): { ok: true; subscriptions: number } | { ok: false; status: number; error: string } {
  ensureNotificationTables(db);
  const existing = db
    .prepare("SELECT id, user_id FROM push_subscriptions WHERE endpoint = ?")
    .get(sub.endpoint) as { id: number; user_id: number } | undefined;
  const now = new Date().toISOString();
  if (existing && existing.user_id !== userId) {
    return { ok: false, status: 409, error: "Endpoint push sudah terdaftar untuk akun lain." };
  }
  if (existing) {
    db.prepare(
      "UPDATE push_subscriptions SET p256dh = ?, auth = ?, last_seen_at = ? WHERE id = ?",
    ).run(sub.keys.p256dh, sub.keys.auth, now, existing.id);
  } else {
    const count = (
      db
        .prepare("SELECT COUNT(*) AS c FROM push_subscriptions WHERE user_id = ?")
        .get(userId) as { c: number }
    ).c;
    if (count >= MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
      return {
        ok: false,
        status: 409,
        error: `Maksimal ${MAX_PUSH_SUBSCRIPTIONS_PER_USER} perangkat push per akun. Matikan push di perangkat lama dulu.`,
      };
    }
    db.prepare(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, now, now);
  }
  const subscriptions = (
    db
      .prepare("SELECT COUNT(*) AS c FROM push_subscriptions WHERE user_id = ?")
      .get(userId) as { c: number }
  ).c;
  return { ok: true, subscriptions };
}

export function deletePushSubscription(
  db: DatabaseSync,
  userId: number,
  endpoint: unknown,
): boolean {
  ensureNotificationTables(db);
  if (typeof endpoint !== "string") return false;
  const result = db
    .prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?")
    .run(endpoint, userId);
  return Number(result.changes) > 0;
}

const b64url = (buf: Buffer): string => buf.toString("base64url");

/** JWT VAPID (ES256) untuk audience push service endpoint tujuan. */
export function vapidAuthorization(endpoint: string, cfg: VapidConfig, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const audience = new URL(endpoint).origin;
  const header = b64url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(
    Buffer.from(
      JSON.stringify({
        aud: audience,
        exp: nowSeconds + 12 * 60 * 60,
        sub: cfg.subject,
      }),
    ),
  );
  const pub = Buffer.from(cfg.publicKey, "base64url");
  const key = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: cfg.privateKey,
      x: b64url(pub.subarray(1, 33)),
      y: b64url(pub.subarray(33, 65)),
    },
    format: "jwk",
  });
  const signature = cryptoSign("sha256", Buffer.from(`${header}.${claims}`), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${cfg.publicKey}`;
}

/**
 * Enkripsi payload Web Push aes128gcm (RFC 8291): ECDH P-256 +
 * HKDF dengan auth secret subscription. Hasil = header salt/rs/keyid
 * + ciphertext, siap jadi body POST ke endpoint push service.
 */
export function encryptPushPayload(
  payload: string,
  p256dh: string,
  auth: string,
  deterministic?: { ephemeralPrivateKey: string; salt: string },
): Buffer {
  const uaPublic = Buffer.from(p256dh, "base64url");
  const authSecret = Buffer.from(auth, "base64url");
  const ecdh = createECDH("prime256v1");
  const asPublic = deterministic
    ? (ecdh.setPrivateKey(Buffer.from(deterministic.ephemeralPrivateKey, "base64url")), ecdh.getPublicKey())
    : ecdh.generateKeys();
  const sharedSecret = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(
    hkdfSync("sha256", sharedSecret, authSecret, keyInfo, 32),
  );
  const salt = deterministic ? Buffer.from(deterministic.salt, "base64url") : randomBytes(16);
  const cek = Buffer.from(
    hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
  );
  const nonce = Buffer.from(
    hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
  );
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  // Plaintext record terakhir diakhiri delimiter 0x02 (RFC 8188).
  const plaintext = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([2])]);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, ciphertext]);
}

type FetchFn = typeof fetch;

/**
 * Kirim antrean push yang tertunda (dipanggil di akhir tick engine).
 * Tanpa VAPID: tidak melakukan apa-apa. Subscription mati dihapus,
 * kegagalan lain dicoba lagi sampai 3x lalu ditandai failed.
 */
export async function processPushOutbox(
  db: DatabaseSync,
  options: { fetchFn?: FetchFn; limit?: number; resolver?: PushResolver } = {},
): Promise<{ sent: number; failed: number; skipped: number }> {
  const result = { sent: 0, failed: 0, skipped: 0 };
  const cfg = vapidConfig();
  if (!cfg) return result;
  try {
    ensureNotificationTables(db);
  } catch {
    return result;
  }
  // Bersihkan antrean yatim (notifikasi/subscription sudah terhapus
  // retensi/hapus akun) agar tidak menumpuk selamanya di snapshot.
  try {
    db.prepare(
      `DELETE FROM push_outbox
       WHERE notification_id NOT IN (SELECT id FROM notifications)
          OR subscription_id NOT IN (SELECT id FROM push_subscriptions)`,
    ).run();
  } catch { /* tabel lama */ }
  const fetchFn = options.fetchFn ?? fetch;
  const rows = db
    .prepare(
      `SELECT o.id AS outbox_id, o.attempts, n.title, n.body, n.kind, n.user_id,
              s.id AS subscription_id, s.endpoint, s.p256dh, s.auth
       FROM push_outbox o
       JOIN notifications n ON n.id = o.notification_id
       JOIN push_subscriptions s ON s.id = o.subscription_id
       WHERE o.status = 'pending' AND o.attempts < 3
       ORDER BY o.id LIMIT ?`,
    )
    .all(Math.min(50, Math.max(1, options.limit ?? 20))) as unknown as {
    outbox_id: number;
    attempts: number;
    title: string;
    body: string;
    kind: string;
    user_id: number;
    subscription_id: number;
    endpoint: string;
    p256dh: string;
    auth: string;
  }[];
  // Gate saat kirim juga (akun bisa downgrade setelah antre): push
  // non-security hanya Premium; sisanya ditandai skipped (terminal,
  // tidak dikirim basi bila nanti upgrade lagi). Security bebas.
  const premiumByUser = new Map<number, boolean>();
  const deliverable = rows.filter((row) => {
    if (row.kind === "security") return true;
    if (!premiumByUser.has(row.user_id)) {
      premiumByUser.set(
        row.user_id,
        isPremium(accountEntitlement(db, row.user_id)),
      );
    }
    if (premiumByUser.get(row.user_id)) return true;
    db.prepare(
      "UPDATE push_outbox SET status = 'skipped', last_error = ? WHERE id = ?",
    ).run("Web Push hanya untuk Premium (selain notifikasi keamanan).", row.outbox_id);
    result.skipped += 1;
    return false;
  });
  await Promise.all(deliverable.map(async (row) => {
    try {
      await assertPushEndpointSafe(row.endpoint, options.resolver);
      const payload = JSON.stringify({
        title: row.title,
        body: row.body,
        kind: row.kind,
        url: "/",
      });
      const res = await fetchFn(row.endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
        headers: {
          Authorization: vapidAuthorization(row.endpoint, cfg),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: "86400",
          Urgency: row.kind === "error" || row.kind === "stop_loss" ? "high" : "normal",
        },
        body: new Uint8Array(encryptPushPayload(payload, row.p256dh, row.auth)),
      });
      if (res.status === 404 || res.status === 410) {
        db.prepare("DELETE FROM push_outbox WHERE subscription_id = ?").run(row.subscription_id);
        db.prepare("DELETE FROM push_subscriptions WHERE id = ?").run(row.subscription_id);
        result.failed += 1;
        return;
      }
      if (!res.ok) throw new Error(`push service HTTP ${res.status}`);
      db.prepare(
        "UPDATE push_outbox SET status = 'sent', attempts = attempts + 1, sent_at = ? WHERE id = ?",
      ).run(new Date().toISOString(), row.outbox_id);
      result.sent += 1;
    } catch (err) {
      const attempts = row.attempts + 1;
      db.prepare(
        "UPDATE push_outbox SET attempts = ?, status = ?, last_error = ? WHERE id = ?",
      ).run(
        attempts,
        attempts >= 3 ? "failed" : "pending",
        (err instanceof Error ? err.message : "error").slice(0, 200),
        row.outbox_id,
      );
      result.failed += 1;
    }
  }));
  return result;
}
