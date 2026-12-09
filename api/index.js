// Satu-satunya fungsi serverless Vercel Tuyul Trader (batas Hobby 12 fungsi).
// Semua /api/* di-rewrite ke sini dengan __path berisi sisa path asli.
import handler from "../dist-server/server/index.js";

export default function tuyulApi(req, res) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.searchParams.get("__path");
  if (path) {
    url.searchParams.delete("__path");
    const query = url.searchParams.toString();
    req.url = `/api/${path}${query ? `?${query}` : ""}`;
  }
  return handler(req, res);
}
