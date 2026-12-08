import { createHannWindow, fft } from "./fft";
import type { AudioBufferLike, TrackAnalysis } from "./types";

const FRAME_SIZE = 1024;
const HOP_SIZE = 512;
const SILENCE_THRESHOLD = Math.pow(10, -50 / 20); // -50 dBFS (~0.003162)

const KRUMHANSL_MAJOR = [
  6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88,
];
const KRUMHANSL_MINOR = [
  6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17,
];

// Pitch class 0=C .. 11=B -> Camelot wheel code
const MAJOR_TO_CAMELOT = [
  "8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B",
];
const MINOR_TO_CAMELOT = [
  "5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A",
];

function downmixToMono(buffer: AudioBufferLike): Float32Array {
  const { length, numberOfChannels } = buffer;
  if (numberOfChannels === 1) {
    return new Float32Array(buffer.getChannelData(0));
  }
  const mono = new Float32Array(length);
  const scale = 1 / numberOfChannels;
  for (let ch = 0; ch < numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      mono[i] += data[i] * scale;
    }
  }
  return mono;
}

function detectSilenceBounds(
  mono: Float32Array,
  sampleRate: number
): { silenceStart: number; silenceEnd: number } {
  const len = mono.length;
  let first = -1;
  let last = -1;
  for (let i = 0; i < len; i++) {
    if (Math.abs(mono[i]) > SILENCE_THRESHOLD) {
      first = i;
      break;
    }
  }
  for (let i = len - 1; i >= 0; i--) {
    if (Math.abs(mono[i]) > SILENCE_THRESHOLD) {
      last = i;
      break;
    }
  }
  if (first === -1 || last === -1) {
    return { silenceStart: 0, silenceEnd: len / sampleRate };
  }
  return {
    silenceStart: first / sampleRate,
    silenceEnd: (last + 1) / sampleRate,
  };
}

function pearsonCorrelation(a: number[], b: number[]): number {
  const n = a.length;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  return den > 1e-12 ? num / den : 0;
}

function estimateCamelotKey(chroma: Float64Array): string {
  const chromaArr = Array.from(chroma);
  let bestScore = -Infinity;
  let bestCode = "8A";

  for (let root = 0; root < 12; root++) {
    const rotated = new Array<number>(12);
    for (let i = 0; i < 12; i++) {
      rotated[i] = chromaArr[(root + i) % 12];
    }
    const majScore = pearsonCorrelation(rotated, KRUMHANSL_MAJOR);
    if (majScore > bestScore) {
      bestScore = majScore;
      bestCode = MAJOR_TO_CAMELOT[root];
    }
    const minScore = pearsonCorrelation(rotated, KRUMHANSL_MINOR);
    if (minScore > bestScore) {
      bestScore = minScore;
      bestCode = MINOR_TO_CAMELOT[root];
    }
  }
  return bestCode;
}

function interpolateOnset(onset: Float32Array, frameIndex: number): number {
  if (frameIndex < 0 || frameIndex >= onset.length - 1) return 0;
  const i0 = Math.floor(frameIndex);
  const frac = frameIndex - i0;
  return onset[i0] * (1 - frac) + onset[i0 + 1] * frac;
}

/**
 * Re-measures beat phase locally around a target time to avoid drift over long tracks.
 */
export function refineLocalBeatPhase(
  onsetPos: Float32Array,
  frameRate: number,
  beatPeriodSec: number,
  anchorTimeSec: number,
  windowBeats = 8
): number {
  const searchRadius = beatPeriodSec * 0.25;
  const stepSec = 0.002;
  let bestDelta = 0;
  let bestScore = -Infinity;

  for (let d = -searchRadius; d <= searchRadius; d += stepSec) {
    let score = 0;
    for (let k = -windowBeats; k <= windowBeats; k++) {
      const t = anchorTimeSec + d + k * beatPeriodSec;
      const frame = t * frameRate - 1;
      if (frame >= 0 && frame < onsetPos.length - 1) {
        score += interpolateOnset(onsetPos, frame);
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestDelta = d;
    }
  }
  return anchorTimeSec + bestDelta;
}

function estimateBpm(
  onsetZeroMean: Float32Array,
  frameRate: number
): { bpm: number; confidence: number } {
  const n = onsetZeroMean.length;
  const minLag = Math.max(1, Math.floor((60 * frameRate) / 180));
  const maxLag = Math.min(n - 2, Math.ceil((60 * frameRate) / 70));

  if (maxLag <= minLag + 2) {
    return { bpm: 120, confidence: 0 };
  }

  let energy0 = 0;
  for (let i = 0; i < n; i++) {
    energy0 += onsetZeroMean[i] * onsetZeroMean[i];
  }
  if (energy0 <= 1e-9) {
    return { bpm: 120, confidence: 0 };
  }

  const acf = new Float32Array(maxLag + 2);
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    if (lag < 1 || lag >= n) continue;
    let sum = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i++) {
      sum += onsetZeroMean[i] * onsetZeroMean[i + lag];
    }
    // Normalize by overlap length and total variance per sample
    const norm = (energy0 * limit) / n;
    acf[lag] = norm > 1e-12 ? sum / norm : 0;
  }

  let bestLag = minLag;
  let bestVal = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    // Mild tempo preference around 120 BPM to break exact 2x/0.5x ties cleanly
    const rawBpm = (60 * frameRate) / lag;
    const prior = 1 - 0.04 * Math.pow((rawBpm - 120) / 60, 2);
    const weighted = acf[lag] * prior;
    if (weighted > bestVal) {
      bestVal = weighted;
      bestLag = lag;
    }
  }

  // Parabolic peak refinement
  let refinedLag = bestLag;
  const y0 = acf[bestLag - 1];
  const y1 = acf[bestLag];
  const y2 = acf[bestLag + 1];
  const denom = y0 - 2 * y1 + y2;
  if (denom < -1e-9) {
    const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
    refinedLag = bestLag + delta;
  }

  let bpm = (60 * frameRate) / refinedLag;
  while (bpm < 80) bpm *= 2;
  while (bpm > 160) bpm /= 2;

  const confidence = Math.max(0, Math.min(1, y1));
  return { bpm, confidence };
}

export function analyze(buffer: AudioBufferLike): TrackAnalysis {
  const sampleRate = buffer.sampleRate;
  const duration = buffer.length / sampleRate;
  const mono = downmixToMono(buffer);
  const { silenceStart, silenceEnd } = detectSilenceBounds(mono, sampleRate);

  const numFrames = Math.max(
    1,
    Math.floor((mono.length - FRAME_SIZE) / HOP_SIZE) + 1
  );
  const frameRate = sampleRate / HOP_SIZE;
  const hann = createHannWindow(FRAME_SIZE);
  const real = new Float32Array(FRAME_SIZE);
  const imag = new Float32Array(FRAME_SIZE);

  const halfBins = FRAME_SIZE / 2;
  const prevLogMag = new Float32Array(halfBins);
  const onsetRaw = new Float32Array(numFrames);
  const lowEnergy = new Float32Array(numFrames);
  const frameRms = new Float32Array(numFrames);
  const chroma = new Float64Array(12);

  const maxLowBin = Math.min(
    halfBins - 1,
    Math.floor((200 * FRAME_SIZE) / sampleRate)
  );
  const minChromaBin = Math.max(1, Math.ceil((65 * FRAME_SIZE) / sampleRate));
  const maxChromaBin = Math.min(
    halfBins - 1,
    Math.floor((2000 * FRAME_SIZE) / sampleRate)
  );

  for (let f = 0; f < numFrames; f++) {
    const start = f * HOP_SIZE;
    let sqSum = 0;
    for (let i = 0; i < FRAME_SIZE; i++) {
      const s = start + i < mono.length ? mono[start + i] : 0;
      sqSum += s * s;
      real[i] = s * hann[i];
      imag[i] = 0;
    }
    frameRms[f] = Math.sqrt(sqSum / FRAME_SIZE);

    fft(real, imag);

    let flux = 0;
    let lowE = 0;
    for (let k = 1; k < halfBins; k++) {
      const mag = Math.hypot(real[k], imag[k]);
      const logMag = Math.log1p(10 * mag);
      if (f > 0) {
        const diff = logMag - prevLogMag[k];
        if (diff > 0) flux += diff;
      }
      prevLogMag[k] = logMag;

      if (k <= maxLowBin) {
        lowE += mag * mag;
      }
      if (k >= minChromaBin && k <= maxChromaBin) {
        const freq = (k * sampleRate) / FRAME_SIZE;
        const midi = 69 + 12 * Math.log2(freq / 440);
        const pc = ((Math.round(midi) % 12) + 12) % 12;
        chroma[pc] += mag;
      }
    }
    onsetRaw[f] = flux;
    lowEnergy[f] = lowE;
  }

  // Mean-removed onset strength for autocorrelation
  let meanOnset = 0;
  for (let f = 0; f < numFrames; f++) meanOnset += onsetRaw[f];
  meanOnset /= numFrames;

  const onsetZeroMean = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    onsetZeroMean[f] = onsetRaw[f] - meanOnset;
  }

  const { bpm, confidence: bpmConfidence } = estimateBpm(
    onsetZeroMean,
    frameRate
  );
  const tempoReliable = bpmConfidence >= 0.22;
  const beatPeriodSec = 60 / bpm;

  // Global beat phase search
  const phaseStepSec = 0.002;
  let bestPhase = 0;
  let bestPhaseScore = -Infinity;
  for (let p = 0; p < beatPeriodSec; p += phaseStepSec) {
    let score = 0;
    for (let t = p; t < duration; t += beatPeriodSec) {
      score += interpolateOnset(onsetRaw, t * frameRate - 1);
    }
    if (score > bestPhaseScore) {
      bestPhaseScore = score;
      bestPhase = p;
    }
  }

  // Generate beat grid with local phase anchoring every 32 beats to prevent drift
  const beats: number[] = [];
  let currentBeat = bestPhase;
  while (currentBeat < silenceStart - beatPeriodSec * 0.5) {
    currentBeat += beatPeriodSec;
  }
  while (currentBeat <= duration) {
    if (currentBeat >= 0) {
      beats.push(Number(currentBeat.toFixed(4)));
    }
    if (beats.length > 0 && beats.length % 32 === 0) {
      const nextApprox = currentBeat + beatPeriodSec;
      currentBeat = refineLocalBeatPhase(
        onsetRaw,
        frameRate,
        beatPeriodSec,
        nextApprox,
        8
      );
    } else {
      currentBeat += beatPeriodSec;
    }
  }

  // Downbeats: group beats into bars of 4, choose phase with highest low-freq energy on beat 1
  const barPhaseLowEnergy = [0, 0, 0, 0];
  const barPhaseCounts = [0, 0, 0, 0];
  for (let i = 0; i < beats.length; i++) {
    const fIdx = Math.min(
      numFrames - 1,
      Math.max(0, Math.round(beats[i] * frameRate))
    );
    const phase = i % 4;
    barPhaseLowEnergy[phase] += lowEnergy[fIdx];
    barPhaseCounts[phase]++;
  }
  let downbeatOffset = 0;
  let bestLowAvg = -Infinity;
  for (let p = 0; p < 4; p++) {
    const avg = barPhaseCounts[p] > 0 ? barPhaseLowEnergy[p] / barPhaseCounts[p] : 0;
    if (avg > bestLowAvg) {
      bestLowAvg = avg;
      downbeatOffset = p;
    }
  }

  const downbeats: number[] = [];
  for (let i = downbeatOffset; i < beats.length; i += 4) {
    downbeats.push(beats[i]);
  }

  // Energy per bar
  const barDuration = beatPeriodSec * 4;
  const energyPerBar: number[] = [];
  for (let i = 0; i < downbeats.length; i++) {
    const barStart = downbeats[i];
    const barEnd =
      i + 1 < downbeats.length
        ? downbeats[i + 1]
        : Math.min(duration, barStart + barDuration);
    const fStart = Math.max(0, Math.floor(barStart * frameRate));
    const fEnd = Math.min(numFrames - 1, Math.ceil(barEnd * frameRate));
    let sumSq = 0;
    let count = 0;
    for (let f = fStart; f <= fEnd; f++) {
      sumSq += frameRms[f] * frameRms[f];
      count++;
    }
    energyPerBar.push(count > 0 ? Math.sqrt(sumSq / count) : 0);
  }

  // Hook: first strongest sustained 8-bar block in 30%-85% of track, snapped to downbeat
  let hookTime = downbeats.length > 0 ? downbeats[0] : silenceStart;
  if (downbeats.length >= 8) {
    const blockLen = 8;
    const minTime = duration * 0.3;
    const maxTime = duration * 0.85;
    let maxBlockEnergy = -1;
    const blockEnergies: Array<{ idx: number; energy: number }> = [];

    for (let i = 0; i <= downbeats.length - blockLen; i++) {
      const t = downbeats[i];
      if (t < minTime || t > maxTime) continue;
      let sum = 0;
      for (let b = 0; b < blockLen; b++) {
        sum += energyPerBar[i + b] ?? 0;
      }
      const avg = sum / blockLen;
      blockEnergies.push({ idx: i, energy: avg });
      if (avg > maxBlockEnergy) maxBlockEnergy = avg;
    }

    if (blockEnergies.length > 0) {
      const threshold = maxBlockEnergy * 0.95;
      const firstStrong =
        blockEnergies.find((b) => b.energy >= threshold) ?? blockEnergies[0];
      hookTime = downbeats[firstStrong.idx];
    }
  } else if (downbeats.length > 0) {
    const target = duration * 0.35;
    hookTime = downbeats.reduce((prev, curr) =>
      Math.abs(curr - target) < Math.abs(prev - target) ? curr : prev
    );
  }

  // Outro start: end of the last loud bar
  let maxBarEnergy = 0;
  for (const e of energyPerBar) {
    if (e > maxBarEnergy) maxBarEnergy = e;
  }
  let outroStart = Math.max(silenceStart, silenceEnd - barDuration * 4);
  if (maxBarEnergy > 0 && downbeats.length > 0) {
    const loudThreshold = maxBarEnergy * 0.45;
    for (let i = energyPerBar.length - 1; i >= 0; i--) {
      if (energyPerBar[i] >= loudThreshold) {
        const barEnd =
          i + 1 < downbeats.length
            ? downbeats[i + 1]
            : Math.min(silenceEnd, downbeats[i] + barDuration);
        outroStart = Math.min(silenceEnd, barEnd);
        break;
      }
    }
  }

  const key = estimateCamelotKey(chroma);

  return {
    duration: Number(duration.toFixed(4)),
    bpm: Number(bpm.toFixed(2)),
    bpmConfidence: Number(bpmConfidence.toFixed(3)),
    tempoReliable,
    beats,
    downbeats,
    key,
    energyPerBar: energyPerBar.map((e) => Number(e.toFixed(5))),
    hookTime: Number(hookTime.toFixed(4)),
    outroStart: Number(outroStart.toFixed(4)),
    silenceStart: Number(silenceStart.toFixed(4)),
    silenceEnd: Number(silenceEnd.toFixed(4)),
  };
}
