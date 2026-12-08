import type {
  TrackAnalysis,
  TransitionMode,
  TransitionPlan,
  TransitionStyle,
} from "./types";

function parseCamelot(code: string): { num: number; letter: "A" | "B" } | null {
  const match = /^(\d{1,2})([AB])$/i.exec(code.trim());
  if (!match) return null;
  const num = Number(match[1]);
  const letter = match[2].toUpperCase() as "A" | "B";
  if (num < 1 || num > 12) return null;
  return { num, letter };
}

export function isCamelotCompatible(keyA: string, keyB: string): boolean {
  const a = parseCamelot(keyA);
  const b = parseCamelot(keyB);
  if (!a || !b) return false;
  // Same key or relative major/minor (e.g., 8A <-> 8B)
  if (a.num === b.num) return true;
  // +/-1 on the 12-hour Camelot wheel with same mode
  if (a.letter === b.letter) {
    const diff = Math.abs(a.num - b.num);
    return diff === 1 || diff === 11;
  }
  return false;
}

export function bestTempoRatio(bpmA: number, bpmB: number): number {
  if (bpmA <= 0 || bpmB <= 0) return 1;
  const base = bpmA / bpmB;
  const candidates = [base, base * 2, base * 0.5];
  let best = base;
  let bestDist = Math.abs(base - 1);
  for (const c of candidates) {
    const d = Math.abs(c - 1);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

function snapToDownbeat(
  downbeats: number[],
  targetSec: number,
  mode: "atOrAfter" | "nearest"
): number {
  if (downbeats.length === 0) return Math.max(0, targetSec);
  if (mode === "atOrAfter") {
    const found = downbeats.find((d) => d >= targetSec - 0.05);
    if (found !== undefined) return found;
    return downbeats[downbeats.length - 1];
  }
  let best = downbeats[0];
  let bestDiff = Math.abs(best - targetSec);
  for (const d of downbeats) {
    const diff = Math.abs(d - targetSec);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = d;
    }
  }
  return best;
}

export function planTransition(
  a: TrackAnalysis,
  b: TrackAnalysis,
  mode: TransitionMode = "apple"
): TransitionPlan {
  const ratio = bestTempoRatio(a.bpm, b.bpm);
  const bpmDiff = Math.abs(ratio - 1);
  const bpmCompatible = a.tempoReliable && b.tempoReliable && bpmDiff <= 0.08;
  const keyCompatible = isCamelotCompatible(a.key, b.key);

  const beatSecA = a.bpm > 0 ? 60 / a.bpm : 0.5;
  const minOutTime = a.duration * 0.5;
  const targetOutFloor = Math.max(
    minOutTime,
    a.outroStart,
    a.duration - 32 * beatSecA
  );

  let overlapBeats = 0;
  let overlapSeconds = 1.8;
  let style: TransitionStyle = "fade";
  let reason = "";

  if (bpmCompatible) {
    overlapBeats = keyCompatible ? 16 : 8;
    overlapSeconds = overlapBeats * beatSecA;
    style = "blend";
    reason = keyCompatible
      ? `Compatible tempo (${a.bpm.toFixed(1)} -> ${b.bpm.toFixed(1)} BPM, ratio ${ratio.toFixed(3)}) and Camelot key (${a.key} -> ${b.key}); 16-beat DJ blend`
      : `Compatible tempo (${a.bpm.toFixed(1)} -> ${b.bpm.toFixed(1)} BPM, ratio ${ratio.toFixed(3)}), different keys (${a.key} -> ${b.key}); 8-beat DJ blend`;
  } else {
    overlapSeconds = 1.8;
    style = "fade";
    if (!a.tempoReliable || !b.tempoReliable) {
      reason = `Low tempo confidence (${a.bpmConfidence.toFixed(2)}, ${b.bpmConfidence.toFixed(2)}); 1.8s clean crossfade`;
    } else {
      reason = `Tempo mismatch (${a.bpm.toFixed(1)} vs ${b.bpm.toFixed(1)} BPM, ${(bpmDiff * 100).toFixed(1)}% diff); 1.8s clean crossfade`;
    }
  }

  // Out point: next downbeat of A at/after max(outroStart, duration - 32 beats), never before 50%
  let outPoint = snapToDownbeat(a.downbeats, targetOutFloor, "atOrAfter");
  if (outPoint < minOutTime) {
    outPoint = Math.max(minOutTime, a.silenceEnd - overlapSeconds);
  }

  // Ensure outPoint leaves room before silenceEnd; if A already ends in silence, use "cut"
  const remainingAudible = a.silenceEnd - outPoint;
  if (remainingAudible <= 0.35 || a.silenceEnd <= minOutTime + 0.5) {
    style = "cut";
    overlapBeats = 0;
    overlapSeconds = 0.15;
    outPoint = Math.max(minOutTime, a.silenceEnd - 0.15);
    reason = `Track A already ends in silence at ${a.silenceEnd.toFixed(2)}s; clean cut`;
  } else if (outPoint + overlapSeconds > a.silenceEnd) {
    // Pull outPoint back by 4-beat bars if possible while staying >= 50%
    const barSec = beatSecA * 4;
    const candidate = outPoint - Math.ceil((outPoint + overlapSeconds - a.silenceEnd) / barSec) * barSec;
    if (candidate >= minOutTime) {
      outPoint = snapToDownbeat(a.downbeats, candidate, "nearest");
    } else {
      overlapSeconds = Math.max(0.5, a.silenceEnd - outPoint);
    }
  }

  // In point: B.silenceStart (Apple style), snapped to downbeat
  let inPoint = snapToDownbeat(b.downbeats, b.silenceStart, "atOrAfter");
  if (inPoint > b.silenceEnd - overlapSeconds) {
    inPoint = Math.max(0, b.silenceStart);
  }

  const playbackRate = style === "blend" ? Number(ratio.toFixed(5)) : 1.0;
  const bassSwapDuration = style === "blend" ? 2 * beatSecA : 0;
  // Bass swap happens halfway through the blend on a downbeat
  const bassSwapOffset =
    style === "blend" ? Math.max(0, overlapSeconds * 0.5 - bassSwapDuration * 0.5) : 0;

  return {
    style,
    mode,
    reason,
    outPoint: Number(outPoint.toFixed(4)),
    inPoint: Number(inPoint.toFixed(4)),
    overlapSeconds: Number(overlapSeconds.toFixed(4)),
    overlapBeats,
    playbackRate,
    bpmCompatible,
    keyCompatible,
    bassSwapTime: Number((outPoint + bassSwapOffset).toFixed(4)),
    bassSwapDuration: Number(bassSwapDuration.toFixed(4)),
    rateEaseDuration: style === "blend" && Math.abs(playbackRate - 1) > 0.002 ? 16 : 0,
  };
}
