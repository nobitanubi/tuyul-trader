import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import Control from "./pages/Control";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("Elemen #root tidak ditemukan.");
createRoot(root).render(
  <StrictMode>
    {window.location.pathname.replace(/\/+$/, "") === "/ctrl" ? <Control /> : <App />}
  </StrictMode>,
);

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}
