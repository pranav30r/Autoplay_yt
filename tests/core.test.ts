import { describe, expect, it } from "vitest";
import {
  analyze,
  computeRenderSchedule,
  isCamelotCompatible,
  planTransition,
  type AudioBufferLike,
  type TrackAnalysis,
} from "../core";

function makeClickTrack(
  bpm: number,
  offsetSec: number,
  durationSec = 24,
  sampleRate = 44100
): AudioBufferLike {
  const length = Math.floor(durationSec * sampleRate);
  const data = new Float32Array(length);
  const period = 60 / bpm;

  let beatIdx = 0;
  for (let t = offsetSec; t < durationSec - 0.05; t += period) {
    const startSample = Math.floor(t * sampleRate);
    // Beat 1 of every 4-beat bar gets a stronger low-frequency thump
    const isDownbeat = beatIdx % 4 === 0;
    const clickLen = Math.floor(0.03 * sampleRate);
    for (let i = 0; i < clickLen && startSample + i < length; i++) {
      const env = Math.exp((-i / sampleRate) * 90);
      const tone = isDownbeat
        ? Math.sin((2 * Math.PI * 100 * i) / sampleRate) * 0.9 +
          Math.sin((2 * Math.PI * 1000 * i) / sampleRate) * 0.4
        : Math.sin((2 * Math.PI * 1200 * i) / sampleRate) * 0.6;
      data[startSample + i] += env * tone;
    }
    beatIdx++;
  }

  return {
    sampleRate,
    length,
    numberOfChannels: 1,
    getChannelData: () => data,
  };
}

function makeFakeAnalysis(
  bpm: number,
  key = "8A",
  duration = 180,
  bpmConfidence = 0.85
): TrackAnalysis {
  const beatSec = 60 / bpm;
  const beats: number[] = [];
  const downbeats: number[] = [];
  for (let i = 0; i * beatSec < duration; i++) {
    const t = Number((i * beatSec).toFixed(4));
    beats.push(t);
    if (i % 4 === 0) downbeats.push(t);
  }
  const energyPerBar = downbeats.map(() => 0.4);
  return {
    duration,
    bpm,
    bpmConfidence,
    tempoReliable: bpmConfidence >= 0.22,
    beats,
    downbeats,
    key,
    energyPerBar,
    hookTime: downbeats[Math.min(downbeats.length - 1, 16)] ?? 32,
    outroStart: duration - 16,
    silenceStart: 0.1,
    silenceEnd: duration - 0.2,
  };
}

describe("Core Engine: analyze()", () => {
  it("detects BPM within +/-1 and beat phase within 20ms for 120 BPM click track", () => {
    const offset = 0.27;
    const buf = makeClickTrack(120, offset, 24);
    const res = analyze(buf);

    expect(Math.abs(res.bpm - 120)).toBeLessThanOrEqual(1);
    expect(res.tempoReliable).toBe(true);
    expect(res.beats.length).toBeGreaterThan(20);

    // Closest detected beat to the first click at `offset`
    const minErr = res.beats.reduce(
      (best, b) => Math.min(best, Math.abs(b - offset)),
      Infinity
    );
    expect(minErr).toBeLessThanOrEqual(0.02);
  });

  it("detects BPM within +/-1 and beat phase within 20ms for 96 BPM click track", () => {
    const offset = 0.41;
    const buf = makeClickTrack(96, offset, 26);
    const res = analyze(buf);

    expect(Math.abs(res.bpm - 96)).toBeLessThanOrEqual(1);
    const minErr = res.beats.reduce(
      (best, b) => Math.min(best, Math.abs(b - offset)),
      Infinity
    );
    expect(minErr).toBeLessThanOrEqual(0.02);
  });

  it("trims leading and trailing silence at -50 dBFS", () => {
    const sr = 44100;
    const len = sr * 10;
    const data = new Float32Array(len);
    // Put audible signal between 1.5s and 8.0s
    for (let i = Math.floor(1.5 * sr); i < Math.floor(8.0 * sr); i++) {
      data[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / sr);
    }
    const res = analyze({
      sampleRate: sr,
      length: len,
      numberOfChannels: 1,
      getChannelData: () => data,
    });
    expect(res.silenceStart).toBeCloseTo(1.5, 2);
    expect(res.silenceEnd).toBeCloseTo(8.0, 2);
  });
});

describe("Core Engine: planTransition()", () => {
  it('picks "fade" for 90 vs 140 BPM', () => {
    const a = makeFakeAnalysis(90, "8A");
    const b = makeFakeAnalysis(140, "8A");
    const plan = planTransition(a, b, "apple");
    expect(plan.style).toBe("fade");
    expect(plan.bpmCompatible).toBe(false);
    expect(plan.overlapSeconds).toBeGreaterThanOrEqual(1.5);
    expect(plan.overlapSeconds).toBeLessThanOrEqual(2.0);
  });

  it('picks "blend" for 120 vs 124 BPM', () => {
    const a = makeFakeAnalysis(120, "8A");
    const b = makeFakeAnalysis(124, "9A");
    const plan = planTransition(a, b, "apple");
    expect(plan.style).toBe("blend");
    expect(plan.bpmCompatible).toBe(true);
    expect(plan.keyCompatible).toBe(true);
    expect(plan.overlapBeats).toBe(16);
    expect(plan.playbackRate).toBeCloseTo(120 / 124, 3);
  });

  it('falls back to "fade" when tempo confidence is low', () => {
    const a = makeFakeAnalysis(120, "8A", 180, 0.1);
    const b = makeFakeAnalysis(122, "8A", 180, 0.9);
    const plan = planTransition(a, b, "apple");
    expect(plan.style).toBe("fade");
  });

  it("checks Camelot wheel compatibility including wrap-around and relative major/minor", () => {
    expect(isCamelotCompatible("8A", "8B")).toBe(true);
    expect(isCamelotCompatible("12A", "1A")).toBe(true);
    expect(isCamelotCompatible("5B", "6B")).toBe(true);
    expect(isCamelotCompatible("5B", "8B")).toBe(false);
    expect(isCamelotCompatible("5A", "6B")).toBe(false);
  });
});

describe("Core Engine: computeRenderSchedule()", () => {
  it("never schedules any time range of audio twice (no repeats)", () => {
    const a = makeFakeAnalysis(120, "8A", 180);
    const b = makeFakeAnalysis(124, "8A", 200);
    const plan = planTransition(a, b, "apple");
    const segments = computeRenderSchedule(plan, 10, a.duration, b.duration, 0);

    for (const track of ["A", "B"] as const) {
      const trackSegs = segments
        .filter((s) => s.track === track)
        .sort((x, y) => x.sourceOffsetSec - y.sourceOffsetSec);
      expect(trackSegs.length).toBe(1);
      for (let i = 1; i < trackSegs.length; i++) {
        const prevEnd =
          trackSegs[i - 1].sourceOffsetSec + trackSegs[i - 1].sourceDurationSec;
        expect(trackSegs[i].sourceOffsetSec).toBeGreaterThanOrEqual(prevEnd);
      }
    }
  });
});
