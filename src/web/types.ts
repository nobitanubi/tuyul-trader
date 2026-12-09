export type Strategy = "scalping" | "dca" | "grid";
export type Risk = "rendah" | "sedang" | "tinggi";
export type BotStatus = "aktif" | "jeda";
export type Mode = "paper" | "testnet";

export interface Bot {
  id: number | string;
  pair: string;
  strategy: Strategy;
  capitalIdr: number;
  /** Modal + P&L berjalan (termasuk posisi terbuka harga kini). */
  balanceRealtimeIdr?: number;
  risk: Risk;
  status: BotStatus;
  emergencyStopped: boolean;
  closeOnTarget?: { takeProfitPct: number; stopLossPct: number } | null;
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
  } | null;
  assetProfile?: {
    label: "belum terukur" | "tenang" | "normal" | "volatil" | "sangat volatil";
    volatilityPct: number | null;
    entryThresholdPct: number;
    takeProfitPct: number;
    stopLossPct: number;
    trailingArmPct: number;
    trailingGivebackPct: number;
    gridBandPct: number;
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
}

export interface AuthMe {
  authenticated: boolean;
  authRequired: boolean;
  username: string | null;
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
}

export type TxFilter = "all" | "buy" | "sell" | "stop_loss" | "profit" | "loss";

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
  items: Tx[];
}

export interface BotsData {
  bots: Bot[];
  summary: { total: number; active: number; totalPnlIdr: number };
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
  winRate: number;
  totalTrades: number;
  maxDrawdownPct: number;
  profitFactor: number | null;
  profitByPair: { pair: string; profitIdr: number }[];
  allocation: { pair: string; pct: number }[];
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
  balanceIdr: number;
  exchangeConnected: boolean;
  exchangeCredentials?: ExchangeCredentialStatus;
  mode: Mode;
  settings: {
    notifications: boolean;
    maxRiskPct: number;
    maxDrawdownPct: number;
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
