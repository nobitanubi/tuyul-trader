export type Strategy = "scalping" | "dca" | "grid";
export type Risk = "rendah" | "sedang" | "tinggi";
export type BotStatus = "aktif" | "jeda";
export type Mode = "paper" | "testnet";

export interface Bot {
  id: number | string;
  pair: string;
  strategy: Strategy;
  capitalIdr: number;
  risk: Risk;
  status: BotStatus;
  emergencyStopped: boolean;
  pnlPct: number;
  pnlIdr: number;
  winRate: number;
  pnlRealtime?: boolean;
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
  side: "BUY" | "SELL" | "STOP_LOSS";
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
  performance: { label: string; valueIdr: number }[];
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
  items: Tx[];
}

export interface BotsData {
  bots: Bot[];
  summary: { total: number; active: number; totalPnlIdr: number };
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
  balances: { asset: string; free: number; locked: number; total: number }[];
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
}
