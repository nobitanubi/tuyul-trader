// Konfigurasi worker Tuyul Trader (murni, tanpa efek samping).
//
// Mode state:
// - "sqlite":   file SQLite lokal (API juga harus memakai file yang
//               sama, mis. API+worker satu VPS). Cocok lokal/VPS
//               mandiri.
// - "supabase": snapshot Supabase yang sama dengan deploy Vercel
//               (load -> tick -> simpan bersyarat versi). Ini mode
//               untuk worker VPS 24 jam mendampingi aplikasi Vercel.
// - "auto":     supabase bila SUPABASE_URL+SERVICE_ROLE terisi,
//               selain itu sqlite.
//
// Live tetap dikunci: base URL Binance selain testnet ditolak di
// sini saat startup (guard yang sama dengan shared/binance.ts).

import { hostname } from "node:os";
import { assertTestnetBaseUrl, TESTNET_BASE_URL } from "../shared/binance.js";

export type WorkerMode = "sqlite" | "supabase";

export interface WorkerConfig {
  mode: WorkerMode;
  instanceId: string;
  intervalMs: number;
  heartbeatMs: number;
  leaseStaleMs: number;
  maxBackoffMs: number;
  tickTimeoutMs: number;
  shutdownTimeoutMs: number;
  dbPath: string;
  healthHost: string;
  healthPort: number;
  supabaseConfigured: boolean;
}

function intEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} tidak valid: "${raw}" (harus bilangan ${min}..${max}).`);
  }
  return value;
}

export function parseWorkerConfig(
  env: NodeJS.ProcessEnv = process.env,
): WorkerConfig {
  const supabaseUrl = env.SUPABASE_URL?.trim();
  const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (Boolean(supabaseUrl) !== Boolean(supabaseKey)) {
    throw new Error(
      "SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY harus diisi berpasangan (server-only).",
    );
  }
  const supabaseConfigured = Boolean(supabaseUrl && supabaseKey);
  const modeRaw = (env.TUYUL_WORKER_MODE?.trim().toLowerCase() || "auto");
  if (!["auto", "sqlite", "supabase"].includes(modeRaw)) {
    throw new Error(`TUYUL_WORKER_MODE tidak valid: "${modeRaw}" (auto|sqlite|supabase).`);
  }
  const mode: WorkerMode =
    modeRaw === "auto" ? (supabaseConfigured ? "supabase" : "sqlite") : (modeRaw as WorkerMode);
  if (mode === "supabase" && !supabaseConfigured) {
    throw new Error(
      "TUYUL_WORKER_MODE=supabase butuh SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY di env worker (jangan taruh di frontend/chat).",
    );
  }
  // Guard live: hanya host testnet yang boleh, divalidasi saat startup.
  assertTestnetBaseUrl(env.BINANCE_TESTNET_BASE_URL?.trim() || TESTNET_BASE_URL);

  const intervalMs = intEnv(env, "WORKER_INTERVAL_MS", 2_000, 1_000, 3_600_000);
  const instanceId =
    env.TUYUL_WORKER_ID?.trim() ||
    `${hostname()}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    mode,
    instanceId,
    intervalMs,
    heartbeatMs: intEnv(env, "TUYUL_WORKER_HEARTBEAT_MS", 30_000, 5_000, 600_000),
    leaseStaleMs: intEnv(
      env, "TUYUL_WORKER_LEASE_STALE_MS",
      Math.min(180_000, Math.max(30_000, intervalMs * 4)),
      10_000, 3_600_000,
    ),
    maxBackoffMs: intEnv(env, "TUYUL_WORKER_MAX_BACKOFF_MS", 300_000, 1_000, 3_600_000),
    tickTimeoutMs: intEnv(env, "TUYUL_WORKER_TICK_TIMEOUT_MS", 120_000, 5_000, 3_600_000),
    shutdownTimeoutMs: intEnv(env, "TUYUL_WORKER_SHUTDOWN_TIMEOUT_MS", 30_000, 1_000, 600_000),
    dbPath: env.DB_PATH?.trim() || "data/tuyul.db",
    healthHost: env.TUYUL_WORKER_HEALTH_HOST?.trim() || "127.0.0.1",
    healthPort: intEnv(env, "TUYUL_WORKER_HEALTH_PORT", 0, 0, 65_535),
    supabaseConfigured,
  };
}

/** Jeda siklus berikutnya: interval normal, backoff eksponensial+jitter saat gagal beruntun. */
export function nextDelayMs(
  config: Pick<WorkerConfig, "intervalMs" | "maxBackoffMs">,
  consecutiveFailures: number,
  random: () => number = Math.random,
  elapsedMs = 0,
): number {
  // Interval dihitung dari AWAL siklus: siklus panjang tidak
  // menambah jeda interval penuh lagi setelahnya.
  if (consecutiveFailures <= 0) return Math.max(0, config.intervalMs - elapsedMs);
  const backoff = Math.min(
    config.maxBackoffMs,
    config.intervalMs * 2 ** Math.min(consecutiveFailures, 10),
  );
  return Math.round(backoff * (0.8 + random() * 0.4));
}
