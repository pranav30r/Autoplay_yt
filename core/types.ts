export interface AudioBufferLike {
  readonly sampleRate: number;
  readonly length: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export interface TrackAnalysis {
  duration: number;
  bpm: number;
  bpmConfidence: number;
  tempoReliable: boolean;
  beats: number[];
  downbeats: number[];
  key: string;
  energyPerBar: number[];
  hookTime: number;
  outroStart: number;
  silenceStart: number;
  silenceEnd: number;
}

export type TransitionMode = "apple";
export type TransitionStyle = "blend" | "fade" | "cut";

export interface TransitionPlan {
  style: TransitionStyle;
  mode: TransitionMode;
  reason: string;
  outPoint: number;
  inPoint: number;
  overlapSeconds: number;
  overlapBeats: number;
  playbackRate: number;
  bpmCompatible: boolean;
  keyCompatible: boolean;
  bassSwapTime: number;
  bassSwapDuration: number;
  rateEaseDuration: number;
}

export interface ScheduledSegment {
  track: "A" | "B";
  sourceOffsetSec: number;
  sourceDurationSec: number;
  contextStartSec: number;
  contextEndSec: number;
}
