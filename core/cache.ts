import type { TrackAnalysis } from "./types";

const STORAGE_PREFIX = "automix_analysis_v1_";

export async function hashFileBytes(bytes: ArrayBuffer): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const arr = new Uint8Array(digest);
    return Array.from(arr)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  // Fallback FNV-1a 64-bit-like hex hash for environments without subtle crypto
  const view = new Uint8Array(bytes);
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  const step = Math.max(1, Math.floor(view.length / 8192));
  for (let i = 0; i < view.length; i += step) {
    h1 ^= view[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= view[view.length - 1 - i];
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0)
    .toString(16)
    .padStart(8, "0")}_${view.length}`;
}

export class AnalysisCache {
  private memory = new Map<string, TrackAnalysis>();

  get(hash: string): TrackAnalysis | null {
    const mem = this.memory.get(hash);
    if (mem) return mem;
    if (typeof localStorage !== "undefined") {
      try {
        const raw = localStorage.getItem(STORAGE_PREFIX + hash);
        if (raw) {
          const parsed = JSON.parse(raw) as TrackAnalysis;
          this.memory.set(hash, parsed);
          return parsed;
        }
      } catch {
        // Ignore storage errors
      }
    }
    return null;
  }

  set(hash: string, analysis: TrackAnalysis): void {
    this.memory.set(hash, analysis);
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(STORAGE_PREFIX + hash, JSON.stringify(analysis));
      } catch {
        // Ignore quota errors
      }
    }
  }
}
