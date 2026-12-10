import { TUTORIAL_TOPIC_IDS } from "./tutorial-content";

export function tutorialProgressKey(accountKey: string): string {
  return `tuyul:tutorial-progress:v1:${accountKey}`;
}

export function parseTutorialProgress(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return [];
    const done = (parsed as { done?: unknown }).done;
    if (!Array.isArray(done)) return [];
    return [...new Set(done.filter((id): id is string => typeof id === "string" && TUTORIAL_TOPIC_IDS.has(id)))];
  } catch {
    return [];
  }
}

export function readTutorialProgress(accountKey: string, persist: boolean): string[] {
  if (!persist) return [];
  try {
    return parseTutorialProgress(window.localStorage.getItem(tutorialProgressKey(accountKey)));
  } catch {
    return [];
  }
}

export function writeTutorialProgress(accountKey: string, persist: boolean, done: readonly string[]): void {
  if (!persist) return;
  try {
    const clean = [...new Set(done.filter((id) => TUTORIAL_TOPIC_IDS.has(id)))];
    window.localStorage.setItem(tutorialProgressKey(accountKey), JSON.stringify({ v: 1, done: clean }));
  } catch {
    // Progres tutorial tidak kritis; abaikan storage penuh/diblokir.
  }
}
