// Daftar path API yang dikenal — dipakai untuk membedakan 405 (path
// dikenal, method salah) dari 404. Satu-satunya sumber daftar ini;
// handler domain tetap di index.ts (pecah route penuh ditunda agar
// perilaku tidak berubah).
export const KNOWN_API_PATHS = [
  '/api/health', '/api/dashboard', '/api/transactions', '/api/bots',
  '/api/analytics', '/api/profile', '/api/settings', '/api/topup', '/api/kill-switch',
  '/api/exchange-credentials', '/api/exchange-credentials/test',
  '/api/auth/me', '/api/auth/login', '/api/auth/register', '/api/auth/logout',
  '/api/auth/change-password', '/api/auth/reset-password', '/api/auth/consent',
  '/api/auth/recovery-codes', '/api/auth/security', '/api/auth/totp/setup',
  '/api/auth/totp/confirm', '/api/auth/totp/disable', '/api/auth/sessions',
  '/api/auth/sessions/revoke-others', '/api/auth/login-history',
  '/api/account/export', '/api/account/delete', '/api/notifications',
  '/api/notifications/read-all', '/api/notifications/preferences',
  '/api/notifications/push', '/api/notifications/push/subscribe',
  '/api/notifications/push/unsubscribe',
  '/api/cron/tick', '/api/engine/tick',
  '/api/testnet-balance', '/api/bot-activity', '/api/bots/:id/activity-chart',
  '/api/strategy-recommendation', '/api/ops/status', '/api/backtest',
  '/api/transactions/export', '/api/ctrl/overview',
  '/api/ctrl/totp/status', '/api/ctrl/totp/setup', '/api/ctrl/totp/confirm',
  '/api/entitlement/trial-live/activate', '/api/payments', '/api/payments/config',
  '/api/payments/qris-image', '/api/ctrl/payments', '/api/ctrl/payments/settings',
  '/api/ctrl/payments/plans', '/api/ctrl/payments/qris-image',
] as const;

const KNOWN_API_PATTERNS = [
  /^\/api\/bots\/\d+\/activity-chart$/,
  /^\/api\/bots\/\d+\/pending-orders\/\d+\/resolve$/,
  /^\/api\/ctrl\/users\/[^/]+\/(tier|trial\/(reset|activate))$/,
  /^\/api\/ctrl\/packages\/(gratis|trial|premium)$/,
  /^\/api\/payments\/\d+\/(proof|cancel)$/,
  /^\/api\/ctrl\/payments\/(plans\/\d+|\d+\/(proof|review))$/,
  /^\/api\/notifications\/\d+\/read$/,
  /^\/api\/auth\/sessions\/[0-9a-f]{16}$/,
];

export function isKnownApiPath(path: string): boolean {
  return (KNOWN_API_PATHS as readonly string[]).includes(path)
    || KNOWN_API_PATTERNS.some((pattern) => pattern.test(path));
}
