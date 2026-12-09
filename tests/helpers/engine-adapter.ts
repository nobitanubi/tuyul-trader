/**
 * Adapter tes untuk modul engine (src/shared/*).
 *
 * Nama ekspor terverifikasi dari modul engine yang sudah mendarat:
 *   strategy.ts : decide({strategy, price, history, position, config})
 *   risk.ts     : validateRisk(input) -> {allowed, reason, stopLossTriggered}
 *   binance.ts  : assertTestnetBaseUrl(url), placeTestnetOrder(order)
 * Kandidat nama lain di bawah hanya fallback bila engine berganti nama.
 *
 * Adapter ini mencoba beberapa nama kandidat yang wajar dan menormalkan
 * bentuk hasil (string "buy" atau {action:"buy"}, boolean atau {ok:true})
 * supaya tes menguji PERILAKU kontrak, bukan ejaan nama. Bila tidak ada
 * kandidat yang cocok, tes gagal dengan pesan jelas — bukan lulus diam-diam.
 */

type AnyFn = (...args: any[]) => any;

export async function loadSharedModule(file: string): Promise<Record<string, any>> {
  // Specifier dibangun dinamis: file engine mungkin belum ada saat tes
  // ditulis; kegagalan impor harus jadi pesan tes yang jelas.
  const specifier = `../../src/shared/${file}`;
  try {
    return (await import(specifier)) as Record<string, any>;
  } catch (err) {
    throw new Error(
      `Modul src/shared/${file} tidak bisa diimpor (belum dibuat agen engine?): ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface PickedFn {
  fn: AnyFn;
  name: string;
  /** true bila fungsi generik yang butuh nama strategi sebagai argumen. */
  generic: boolean;
}

export function pickFn(
  mod: Record<string, any>,
  candidates: string[],
  genericCandidates: string[],
  label: string,
): PickedFn {
  for (const name of candidates) {
    if (typeof mod[name] === 'function') return { fn: mod[name], name, generic: false };
  }
  for (const name of genericCandidates) {
    if (typeof mod[name] === 'function') return { fn: mod[name], name, generic: true };
  }
  // Default export berupa objek berisi fungsi-fungsi di atas.
  const def = mod.default;
  if (def && typeof def === 'object') {
    for (const name of [...candidates, ...genericCandidates]) {
      if (typeof def[name] === 'function') {
        return { fn: def[name], name: `default.${name}`, generic: genericCandidates.includes(name) };
      }
    }
  }
  throw new Error(
    `${label}: tidak ada ekspor fungsi yang dikenal. Kandidat dicari: ` +
      `${[...candidates, ...genericCandidates].join(', ')}. ` +
      `Ekspor yang ada: ${Object.keys(mod).join(', ') || '(tidak ada)'}. ` +
      `Koordinator perlu menyelaraskan nama ekspor engine dengan tes ini.`,
  );
}

/** Panggil fungsi strategi, apa pun bentuk tanda tangannya yang wajar. */
export async function callStrategy(
  picked: PickedFn,
  strategy: 'scalping' | 'dca' | 'grid',
  input: Record<string, any>,
): Promise<string> {
  const rich = { strategy, ...input };
  const attempts: any[][] = picked.generic
    ? [[rich], [strategy, rich]]
    : [[rich]];
  let lastResult: unknown;
  for (const args of attempts) {
    lastResult = await picked.fn(...args);
    const action = normalizeAction(lastResult);
    if (action) return action;
  }
  throw new Error(
    `${picked.name}(${strategy}) mengembalikan hasil yang tidak dikenal: ` +
      `${JSON.stringify(lastResult)}. Diharapkan "buy" | "sell" | "hold" ` +
      `atau objek {action|signal|decision: "buy"|"sell"|"hold"}.`,
  );
}

/** Normalkan hasil keputusan strategi menjadi 'buy' | 'sell' | 'hold' | null. */
export function normalizeAction(result: unknown): string | null {
  let raw: unknown = result;
  if (result && typeof result === 'object') {
    const obj = result as Record<string, unknown>;
    raw = obj.action ?? obj.signal ?? obj.decision ?? obj.side ?? obj.type ?? obj.recommendation;
  }
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (['buy', 'beli', 'long', 'open_long'].includes(v)) return 'buy';
  if (['sell', 'jual', 'short', 'close', 'exit', 'stop_loss', 'stop-loss'].includes(v)) return 'sell';
  if (['hold', 'tahan', 'wait', 'none', 'no_action', 'noop'].includes(v)) return 'hold';
  return null;
}

/** Normalkan hasil validasi risk menjadi boolean lolos/tidak. */
export function normalizeOk(result: unknown, label: string): boolean {
  if (typeof result === 'boolean') return result;
  if (result && typeof result === 'object') {
    const obj = result as Record<string, unknown>;
    for (const key of ['ok', 'allowed', 'valid', 'approved', 'pass', 'canTrade', 'isValid']) {
      if (typeof obj[key] === 'boolean') return obj[key] as boolean;
    }
    const action = normalizeAction(result);
    if (action === 'hold') return false; // diblokir / tidak trading
    if (typeof obj.action === 'string') {
      const a = (obj.action as string).toLowerCase();
      if (['block', 'blocked', 'reject', 'rejected', 'deny', 'denied', 'stop'].includes(a)) return false;
      if (['allow', 'allowed', 'approve', 'approved', 'proceed'].includes(a)) return true;
    }
    if (typeof obj.reason === 'string' && obj.reason.length > 0 && obj.ok === undefined) {
      // Ada alasan penolakan tanpa flag ok -> anggap ditolak.
      return false;
    }
  }
  throw new Error(
    `${label} mengembalikan hasil yang tidak dikenal: ${JSON.stringify(result)}. ` +
      `Diharapkan boolean atau objek {ok|allowed|valid: boolean, reason?: string}.`,
  );
}
