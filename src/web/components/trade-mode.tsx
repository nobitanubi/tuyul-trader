import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export type TradeMode = "testnet" | "live";

type TradeModeValue = {
  mode: TradeMode;
  isLive: boolean;
  setMode: (mode: TradeMode) => void;
  /** Label narasi konsisten per mode, dipakai semua halaman. */
  label: {
    modeName: string;
    exchange: string;
    equity: string;
    balance: string;
    apiKey: string;
    strip: string;
  };
};

const TradeModeContext = createContext<TradeModeValue | null>(null);

export function TradeModeProvider({ accountName, children }: { accountName: string; children: ReactNode }) {
  const [mode, setModeState] = useState<TradeMode>("testnet");
  useEffect(() => {
    try {
      setModeState(window.localStorage.getItem(`tuyul:trade-mode:${accountName}`) === "live" ? "live" : "testnet");
    } catch { setModeState("testnet"); }
  }, [accountName]);
  useEffect(() => {
    document.body.classList.toggle("mode-live", mode === "live");
    document.body.classList.toggle("mode-testnet", mode === "testnet");
    return () => document.body.classList.remove("mode-live", "mode-testnet");
  }, [mode]);
  const value = useMemo<TradeModeValue>(() => {
    const isLive = mode === "live";
    return {
      mode,
      isLive,
      setMode: (next) => {
        setModeState(next);
        try { window.localStorage.setItem(`tuyul:trade-mode:${accountName}`, next); } catch { /* abaikan */ }
      },
      label: isLive
        ? {
            modeName: "Live",
            exchange: "Binance Live",
            equity: "Ekuitas Live (uang asli)",
            balance: "Saldo Live",
            apiKey: "API key Binance Live",
            strip: "Mode Live: uang asli, risiko rugi. Eksekusi trading live masih terkunci.",
          }
        : {
            modeName: "Testnet",
            exchange: "Binance Testnet",
            equity: "Ekuitas Simulasi (Paper) — bukan uang asli",
            balance: "Saldo Testnet",
            apiKey: "API key Binance Testnet",
            strip: "Mode Testnet: simulasi dengan dana uji, bukan uang asli.",
          },
    };
  }, [mode, accountName]);
  return <TradeModeContext.Provider value={value}>{children}</TradeModeContext.Provider>;
}

export function useTradeMode(): TradeModeValue {
  const ctx = useContext(TradeModeContext);
  if (!ctx) throw new Error("useTradeMode harus di dalam TradeModeProvider");
  return ctx;
}

/** Strip narasi mode di tiap halaman, warna mengikuti mode. */
export function ModeStrip() {
  const { isLive, label } = useTradeMode();
  return <p className={`mode-strip ${isLive ? "mode-strip-live" : "mode-strip-testnet"}`} role="status">{label.strip}</p>;
}
