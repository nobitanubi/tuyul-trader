// Fungsi serverless Vercel untuk semua /api/* Tuyul Trader.
// Kode API TypeScript dikompilasi ke dist-server/ oleh
// `npm run build:server` (bagian dari buildCommand di vercel.json).
// State persisten di Supabase (tuyul_state), bukan disk lokal.
import handler from "../dist-server/server/index.js";

export default handler;
