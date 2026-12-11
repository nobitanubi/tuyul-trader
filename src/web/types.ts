export type Strategy = "scalping" | "dca" | "grid";
export type Risk = "rendah" | "sedang" | "tinggi";
export type BotStatus = "aktif" | "jeda";
export type Mode = "paper" | "testnet";
export type BotEnvironment = "testnet" | "live";
export type TierKey = "gratis" | "premium";
export type TrialStatus = "available" | "active" | "expired" | "not_applicable";

export interface EntitlementQuota {
  max: number;
  used: number;
  remaining: number;
  overQuota: boolean;
}

export interface FeatureAccess {
  allowed: boolean;
  reason: string | null;
}

export interface EntitlementFeatures {
  worker24: FeatureAccess;
  backtestAdvanced: FeatureAccess;
  analyticsAdvanced: FeatureAccess;
  exportAdvanced: FeatureAccess;
  webPush: FeatureAccess;
}

export interface TrialRequirement {
  key: string;
  label: string;
  /** Nilai status dari backend (mis. met/unmet/pending); boolean juga diterima defensif. */
  status: string | boolean;
}

export type PackageKey = "gratis" | "trial" | "premium";
export type PackageFeatureKey =
  | "worker24" | "backtestAdvanced" | "analyticsAdvanced"
  | "exportAdvanced" | "webPush";
export interface EntitlementPackage {
  key: PackageKey;
  name: string;
  description: string;
  testnetQuota: number;
  liveQuota: number;
  durationDays: number | null;
  priceIdr: number | null;
  active: boolean;
  features: Record<PackageFeatureKey, boolean>;
  sortOrder: number;
  updatedAt: string | null;
}

export interface TrialEntitlement {
  status: TrialStatus;
  startedAt: string | null;
  expiresAt: string | null;
  resetAt: string | null;
  resetCount: number;
  canActivate: boolean;
  packageActive?: boolean;
  packageName?: string;
  buttonAvailable?: boolean;
  durationDays?: number;
  liveQuota?: number;
  lockReason: string | null;
  requirements: TrialRequirement[];
}

export interface Entitlement {
  tier: { key: TierKey; label: string; grantedAt: string | null; expiresAt?: string | null; expired?: boolean };
  quotas: { testnet: EntitlementQuota; live: EntitlementQuota };
  trial: TrialEntitlement;
  live: {
    globalEnabled: boolean;
    globalLocked: boolean;
    canCreateLive: boolean;
    canExecute: boolean;
    reason: string | null;
  };
  features: EntitlementFeatures;
  packages?: EntitlementPackage[];
}

export interface PendingOrder {
  id: number; botId: number; pair: string; side: string; status: string;
  clientOrderId: string | null; requestedQuantity: number | null;
  appliedExecutedQuantity: number; createdAt: string; ageMs: number;
  failureReason: string | null;
}
export interface MarketDataInfo {
  usdIdrRate: number | null; fxSource: string | null; fxDate: string | null;
  fxTs: string | null; fxAgeMs: number | null; fxReferenceAgeMs: number | null;
}
export interface Bot {
  id: number | string;
  environment?: BotEnvironment;
  pair: string;
  strategy: Strategy;
  capitalIdr: number;
  /** Modal + Profit/Loss berjalan (termasuk posisi terbuka harga kini). */
  balanceRealtimeIdr?: number;
  risk: Risk;
  status: BotStatus;
  emergencyStopped: boolean;
  /** Sisa posisi Stop Darurat partial-fill dikawal exit-only. */
  emergencyExitOnly?: boolean;
  takeProfitPct: number;
  stopLossPct: number;
  closeOnTarget?: { takeProfitPct: number; stopLossPct: number } | null;
  pendingOrders?: PendingOrder[];
  exitOnlyReason?: string | null;
  pnlPct: number;
  pnlIdr: number;
  winRate: number;
  pnlRealtime?: boolean;
  positionDirection?: "long" | "short" | null;
  /** Status realtime transaksi berjalan (modal stop darurat). */
  openPosition?: {
    direction: "long" | "short";
    quantity: number;
    entryPriceIdr: number;
    currentPriceIdr: number | null;
    unrealizedPnlIdr: number | null;
    unrealizedPnlPct: number | null;
  } | null;
  marketIndicators?: {
    smaFast: number;
    smaSlow: number;
    rsi: number;
    momentumPct: number;
    volatilityPct: number;
    trend: "naik" | "turun" | "sideways";
    intervalMs?: number;
    timescaleLabel?: string;
    sampleCount?: number;
    lastClosedAt?: string | null;
  } | null;
  riskState?: {
    equityIdr: number;
    peakEquityIdr: number;
    drawdownPct: number;
    maxDrawdownPct: number;
    drawdownBlockedSince: string | null;
    exposureIdr: number | null;
    deployedCostIdr: number;
    priceStale: boolean;
  } | null;
  edge?: { status: string; reasons: string[]; evaluatedAt: string } | null;
  assetProfile?: {
    label: "belum terukur" | "tenang" | "normal" | "volatil" | "sangat volatil";
    volatilityPct: number | null;
    entryThresholdPct: number;
    takeProfitPct: number;
    stopLossPct: number;
    trailingArmPct: number;
    trailingGivebackPct: number;
    gridBandPct: number;
    intervalMs?: number;
    volatilityPerMinutePct?: number | null;
  } | null;
  trailing?: { active: boolean; peakPnlPct: number; lockPct: number | null } | null;
}

export interface Activity {
  id: number | string;
  text: string;
  detail: string;
  amountIdr: number | null;
  createdAt: string;
}

export interface Tx {
  id: number | string;
  pair: string;
  side: "BUY" | "SELL" | "STOP_LOSS" | "SHORT" | "COVER" | "COVER_STOP_LOSS";
  amountIdr: number;
  priceIdr: number;
  createdAt: string;
  quantity?: number | null;
  feeIdr?: number | null;
  notionalIdr?: number | null;
  referencePriceIdr?: number | null;
  executionCostIdr?: number | null;
  source?: string | null;
  orderStatus?: string | null;
  botId?: number | null;
  strategy?: string | null;
}

export interface ConsentInfo {
  termsVersion: string;
  acceptedVersion: string | null;
  acceptedAt: string | null;
  needsConsent: boolean;
}

export interface AuthMe {
  authenticated: boolean;
  authRequired: boolean;
  username: string | null;
  consent?: ConsentInfo | null;
}

export type NotificationKind = "take_profit" | "stop_loss" | "stop" | "error" | "security";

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

export type NotificationPreferences = Record<NotificationKind, boolean> & { enabled: boolean };

export interface PushStatus {
  configured: boolean;
  publicKey: string | null;
  subscriptions: number;
  message: string;
  /** Info fitur Web Push bila backend menyertakannya di payload notifikasi. */
  feature?: FeatureAccess;
  webPush?: FeatureAccess;
  entitlement?: Entitlement;
}

export interface NotificationsData {
  items: AppNotification[];
  unread: number;
  preferences: NotificationPreferences;
  push: PushStatus;
  entitlement?: Entitlement;
}

export interface Health {
  ok: boolean;
  app: string;
  mode: Mode;
  killSwitch: boolean;
}

export interface DashboardData {
  user: { name: string; username?: string; balanceIdr: number };
  contributedIdr: number;
  unrealizedIdr: number;
  pnlRealtime: boolean;
  profitTodayIdr: number;
  profitTodayPct: number;
  totalProfitIdr: number;
  totalProfitPct: number;
  winRate: number;
  totalTrades: number;
  activeBots: number;
  killSwitch?: boolean;
  marketData?: MarketDataInfo;
  /** Profit terealisasi per jam, 24 jam terakhir (label "HH.00" Jakarta). */
  performance: { label: string; valueIdr: number; startAt?: string }[];
  performance24h: {
    totalIdr: number;
    totalPct: number;
    best: { label: string; valueIdr: number };
    worst: { label: string; valueIdr: number };
    currentHourLabel: string;
    /** Satu garis per bot: valuesIdr[24] sejajar bucket performance. */
    bots: {
      botId: number | null;
      pair: string;
      strategy: string | null;
      totalIdr: number;
      valuesIdr: number[];
    }[];
  };
  bots: Bot[];
  activity: Activity[];
  entitlement?: Entitlement;
}

export type TxFilter = "all" | "buy" | "sell" | "stop_loss" | "profit" | "loss";

export interface TierInfo { key: "gratis" | "premium"; label: string; maxBots: number; usedBots: number; remainingBots: number; grantedAt: string | null; expiresAt?: string | null }
export interface TransactionsData {
  summary: {
    profitTodayIdr: number;
    count: number;
    profitCount: number;
    lossCount: number;
    buyCount: number;
    sellCount: number;
    stopLossCount: number;
    openCount: number;
  };
  assets: string[];
  range?: { from: string | null; to: string | null };
  items: Tx[];
}

export interface BotsData {
  bots: Bot[];
  entitlement?: Entitlement;
  marketData?: MarketDataInfo;
  summary: {
    total: number; active: number; totalPnlIdr: number;
    reservedCapitalIdr?: number; availableCapitalIdr?: number; accountEquityIdr?: number; tier?: TierInfo;
    unrealizedPnlIdr?: number; equityPnlRealtime?: boolean;
    exposureIdr?: number; exposurePctOfEquity?: number | null; maxExposurePct?: number;
    entitlement?: Entitlement;
  };
}

/** Rekomendasi cerdas berbasis indikator dari data testnet nyata. */
export interface StrategyRecommendationData {
  available: boolean;
  pair: string;
  message?: string;
  price?: number | null;
  changePct?: number | null;
  candleCount?: number;
  indicators?: {
    smaFast: number;
    smaSlow: number;
    rsi: number;
    momentumPct: number;
    volatilityPct: number;
    trend: "naik" | "turun" | "sideways";
  };
  recommendation?: {
    strategy: Strategy;
    risk: Risk;
    capitalIdr: number;
    capitalPct: number;
    profileLabel: string;
    reasons: string[];
  };
}

export type Period = "7d" | "1m" | "3m";

export interface AnalyticsData {
  period: Period;
  totalProfitIdr: number;
  totalProfitPct: number;
  series: { label: string; valueIdr: number }[];
  equitySeries?: { label: string; equityIdr: number; contributedIdr: number; realizedCumulativeIdr: number; topupIdr: number; unrealizedIdr: number }[] | null;
  equity?: { contributedIdr: number; realizedIdr: number; unrealizedIdr: number; balanceIdr: number; realtime: boolean; topupCount: number; note: string } | null;
  benchmark?: { available: boolean; pair: string; source: string; from?: string; to?: string; returnPct?: number; hypotheticalProfitIdr?: number; note: string } | null;
  advanced?: {
    expectancyIdr: number | null; averageWinIdr: number | null; averageLossIdr: number | null;
    medianClosedIdr: number | null; bestClosedIdr: number | null; worstClosedIdr: number | null;
    holding: { matchedCloses: number; unmatchedCloses: number; averageMinutes: number | null; medianMinutes: number | null; maxMinutes: number | null };
    byStrategy: { key: string; label: string; closedTrades: number; profitIdr: number; winRate: number; expectancyIdr: number }[];
    byBot: { key: string; label: string; closedTrades: number; profitIdr: number; winRate: number; expectancyIdr: number }[];
    distribution: { label: string; count: number }[];
  } | null;
  entitlement?: Entitlement;
  openPositions?: { botId: number | string; pair: string; strategy: string; direction: string; entryPriceIdr: number; currentPriceIdr: number | null; unrealizedProfitLossIdr: number | null; unrealizedProfitLossPct: number | null }[];
  winRate: number;
  totalTrades: number;
  maxDrawdownPct: number;
  profitFactor: number | null;
  profitByPair: { pair: string; profitIdr: number }[];
  allocation: { pair: string; pct: number }[];
  forwardTests?: {
    botId: number; pair: string; strategy: string; marketDataSource: string;
    edgeStatus: string | null;
    forward: { closedTrades: number; pnlIdr: number; maxDrawdownPct: number };
    backtest: { closedTrades: number; netPnlIdr: number; maxDrawdownPct: number } | null;
    comparison: { status: string; expectedPnlIdr: number | null; message: string };
  }[];
}

export interface OpsSourceStatus {
  state: "alive" | "stale" | "never" | "stopped" | "standby";
  instanceId: string | null;
  lastSeenAt: string | null;
  ageMs: number | null;
  lastTickOkAt: string | null;
  lastError: string | null;
  tickCount: number;
}

export interface OpsStatus {
  snapshot?: { bytes: number; thresholdBytes: number; overThreshold: boolean };
  ok: boolean;
  checkedAt: string;
  worker: OpsSourceStatus;
  cron: OpsSourceStatus;
  alerts: {
    kind: string;
    severity: "info" | "warning" | "critical";
    title: string;
    message: string;
    at: string | null;
    botId?: number;
  }[];
}

export interface BacktestResult {
  pair: string;
  strategy: Strategy;
  risk: Risk;
  interval: string;
  source: string;
  candleCount: number;
  from: string | null;
  to: string | null;
  capitalIdr: number;
  finalEquityIdr: number;
  totalReturnPct: number;
  realizedPnlIdr: number;
  unrealizedPnlIdr: number;
  closedTrades: number;
  winRatePct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  totalFeesIdr: number;
  totalExecutionCostIdr: number;
  exposurePct: number;
  buyHoldReturnPct: number;
  expectancyIdr?: number | null; expectancyPct?: number | null;
  sharpeRatio?: number | null; sortinoRatio?: number | null;
  totalFeeSlippageIdr?: number; buyHoldMaxDrawdownPct?: number;
  monteCarlo?: { iterations: number; seed: number; p5FinalEquityIdr: number; p95MaxDrawdownPct: number; note: string };
  dataSource?: string; sourceLabel?: string; fallbackReason?: string | null;
  range?: { from: string | null; to: string | null };
  edge?: { status: string; reasons: string[] };
  walkForward: {
    folds: {
      fold: number;
      candleCount: number;
      totalReturnPct: number;
      closedTrades: number;
      winRatePct: number;
      maxDrawdownPct: number;
    }[];
    profitableFoldPct: number;
    outOfSample?: { closedTrades: number; netPnlIdr: number; profitFactor: number | null; maxDrawdownPct: number; monteCarlo: { p5FinalEquityIdr: number; p95MaxDrawdownPct: number } };
    worstFoldReturnPct: number | null;
    meanFoldReturnPct: number | null;
  } | null;
  walkForwardLocked?: boolean | { locked?: boolean; reason?: string | null };
  takeProfitPct?: number; stopLossPct?: number;
  tpSlSource?: string; entryThresholdPct?: number; gridBandPct?: number;
  timescale?: { interval: string; intervalMs: number; comparableToLive: boolean; label: string };
  entitlement?: Entitlement;
  assumptions: string[];
}

export interface ExchangeCredentialStatus {
  configured: boolean;
  source: "settings" | "env" | null;
  environment: "testnet";
  apiKeyLast4: string | null;
  mode?: Mode;
}

export interface TestnetBalance {
  configured: boolean;
  ok: boolean;
  source: "settings" | "env" | null;
  balances: {
    asset: string;
    free: number;
    locked: number;
    total: number;
    /** Harga pair/USDT testnet; null bila tidak tersedia. */
    priceUsdt?: number | null;
    /** total x harga USDT; null bila harga tidak tersedia. */
    valueUsd?: number | null;
    /** valueUsd x kurs USD/IDR; null bila harga/kurs tidak tersedia. */
    valueIdr?: number | null;
  }[];
  /** Kurs USD/IDR yang dipakai konversi; null bila tidak tersedia. */
  usdIdrRate?: number | null;
  message: string;
  ts: string;
}

export interface ProfileData {
  name: string;
  username?: string;
  tier: string;
  tierInfo?: TierInfo;
  entitlement?: Entitlement;
  balanceIdr: number;
  exchangeConnected: boolean;
  exchangeCredentials?: ExchangeCredentialStatus;
  mode: Mode;
  settings: {
    notifications: boolean;
    avatarDataUrl?: string | null;
  };
  security?: {
    consent: ConsentInfo;
    totp: { enabled: boolean; enabledAt: string | null };
    recoveryCodesRemaining: number;
  };
  notifications?: {
    unread: number;
    preferences: NotificationPreferences;
    push: PushStatus;
  };
}

export interface BotActivityEvent {
  id: number | string;
  botId: number | null;
  pair: string | null;
  action: string;
  label: string;
  detail: string;
  price: number | null;
  createdAt: string;
}

export interface BotActivityData {
  ts: string;
  bots: {
    id: number | string;
    pair: string;
    strategy: Strategy;
    status: BotStatus;
    emergencyStopped: boolean;
    emergencyExitOnly?: boolean;
    price: number | null;
    priceSource: "binance-testnet" | "unavailable";
    lastAction: string | null;
    lastActionAt: string | null;
  }[];
  events: BotActivityEvent[];
}

export interface BotActionChartData {
  ts: string;
  bot: Bot;
  currentPrice: number | null;
  priceSource: "binance-testnet" | "unavailable";
  candles: { ts: string; open: number; high: number; low: number; close: number }[];
  candlesSource: "binance-testnet" | "unavailable" | null;
  interval: string;
  windowMinutes: number;
  changePct: number | null;
  points: { ts: string; price: number; action: string; label: string }[];
  events: BotActivityEvent[];
  actions: BotActivityEvent[];
  actionsTotal: number;
  actionsPage: number;
  actionsPerPage: number;
  actionsTotalPages: number;
}

export interface ControlUser {
  username: string;
  isAdmin: boolean;
  createdAt: string;
  tier: string;
  tierKey: string;
  trial?: TrialEntitlement;
  entitlement?: Entitlement;
  quotas?: Entitlement["quotas"];
  features?: EntitlementFeatures;
  testnetConnected?: boolean;
  liveConnected?: boolean;
  /** Legacy, bila backend lama masih mengirimnya. */
  maxBots?: number;
  botCount?: number;
}

export interface ControlAuditEntry {
  id: number | string;
  action: string;
  actor: string;
  target: string;
  createdAt: string;
  detail?: string | Record<string, unknown> | null;
}

export interface ControlOverview {
  totals: {
    users: number;
    gratis?: number;
    premium: number;
    trialAvailable?: number;
    trialActive?: number;
    trialExpired?: number;
    bots?: number;
    botsTestnet?: number;
    botsLive?: number;
    activeBots: number;
  };
  users: ControlUser[];
  packages?: EntitlementPackage[];
  ops: OpsStatus;
  system: { mode?: Mode; liveGlobalEnabled?: boolean; liveLocked: boolean; checkedAt: string };
  audit?: ControlAuditEntry[];
  note: string;
}
