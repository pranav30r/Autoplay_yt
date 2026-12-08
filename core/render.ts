import { ensureWorkletsRegistered } from "./pitchWorklet";
import type { ScheduledSegment, TransitionPlan } from "./types";

export interface RenderOptions {
  startOffsetA?: number;
  startTimeSec?: number;
}

export interface RenderedTransition {
  segments: ScheduledSegment[];
  transitionStartCtxTime: number;
  transitionEndCtxTime: number;
  stop: () => void;
}

/**
 * Pure scheduling calculator so tests can verify exact sample/time ranges
 * and guarantee no audio segment is ever scheduled twice.
 */
export function computeRenderSchedule(
  plan: TransitionPlan,
  startTimeSec: number,
  durationA: number,
  durationB: number,
  startOffsetA = 0
): ScheduledSegment[] {
  const clampedStartA = Math.max(0, Math.min(durationA, startOffsetA));
  const endA = Math.min(durationA, plan.outPoint + plan.overlapSeconds);
  const durA = Math.max(0, endA - clampedStartA);

  const bStartCtx = startTimeSec + Math.max(0, plan.outPoint - clampedStartA);
  const durB = Math.max(0, durationB - plan.inPoint);

  const segments: ScheduledSegment[] = [];
  if (durA > 0) {
    segments.push({
      track: "A",
      sourceOffsetSec: clampedStartA,
      sourceDurationSec: durA,
      contextStartSec: startTimeSec,
      contextEndSec: startTimeSec + durA,
    });
  }
  if (durB > 0) {
    segments.push({
      track: "B",
      sourceOffsetSec: plan.inPoint,
      sourceDurationSec: durB,
      contextStartSec: bStartCtx,
      contextEndSec: bStartCtx + durB / Math.max(0.5, plan.playbackRate),
    });
  }
  return segments;
}

function createEqualPowerCurve(
  fadeOut: boolean,
  steps = 64
): Float32Array {
  const curve = new Float32Array(steps);
  for (let i = 0; i < steps; i++) {
    const t = i / (steps - 1);
    curve[i] = fadeOut
      ? Math.cos(t * Math.PI * 0.5)
      : Math.sin(t * Math.PI * 0.5);
  }
  return curve;
}

/**
 * Renders a planned DJ transition on a Web Audio AudioContext.
 * Uses equal-power gain curves, highpass filter sweep, 2-beat bass swap,
 * and WSOLA pitch-preserving time-stretching for the incoming track.
 * Never uses delay, echo, or feedback nodes.
 */
export async function renderTransition(
  ctx: AudioContext,
  bufferA: AudioBuffer,
  bufferB: AudioBuffer,
  plan: TransitionPlan,
  options: RenderOptions = {}
): Promise<RenderedTransition> {
  const startOffsetA = options.startOffsetA ?? 0;
  const now = options.startTimeSec ?? ctx.currentTime + 0.05;
  const segments = computeRenderSchedule(
    plan,
    now,
    bufferA.duration,
    bufferB.duration,
    startOffsetA
  );

  const needsTimeStretch =
    plan.style === "blend" && Math.abs(plan.playbackRate - 1) > 0.002;
  if (needsTimeStretch) {
    await ensureWorkletsRegistered(ctx);
  }

  const segA = segments.find((s) => s.track === "A");
  const segB = segments.find((s) => s.track === "B");

  const transStart =
    now + Math.max(0, plan.outPoint - Math.max(0, startOffsetA));
  const transEnd = transStart + plan.overlapSeconds;

  // Outgoing Track A chain: Source -> LowShelf -> Highpass -> Gain -> Destination
  const lowA = ctx.createBiquadFilter();
  lowA.type = "lowshelf";
  lowA.frequency.setValueAtTime(200, now);
  lowA.gain.setValueAtTime(0, now);

  const hpA = ctx.createBiquadFilter();
  hpA.type = "highpass";
  hpA.frequency.setValueAtTime(20, now);

  const gainA = ctx.createGain();
  gainA.gain.setValueAtTime(1, now);

  const srcA = ctx.createBufferSource();
  srcA.buffer = bufferA;
  srcA.connect(lowA);
  lowA.connect(hpA);
  hpA.connect(gainA);
  gainA.connect(ctx.destination);

  if (segA) {
    srcA.start(segA.contextStartSec, segA.sourceOffsetSec, segA.sourceDurationSec);
  }

  if (plan.overlapSeconds > 0.02) {
    gainA.gain.setValueCurveAtTime(
      createEqualPowerCurve(true),
      transStart,
      plan.overlapSeconds
    );
    if (plan.style === "blend") {
      hpA.frequency.setValueAtTime(20, transStart);
      hpA.frequency.exponentialRampToValueAtTime(2500, transEnd);
    } else if (plan.style === "fade") {
      hpA.frequency.setValueAtTime(20, transStart);
      hpA.frequency.exponentialRampToValueAtTime(800, transEnd);
    }
  }

  // Incoming Track B chain: Source/Worklet -> LowShelf -> Highpass -> Gain -> Destination
  const lowB = ctx.createBiquadFilter();
  lowB.type = "lowshelf";
  lowB.frequency.setValueAtTime(200, now);
  lowB.gain.setValueAtTime(plan.style === "blend" ? -24 : 0, now);

  const hpB = ctx.createBiquadFilter();
  hpB.type = "highpass";
  hpB.frequency.setValueAtTime(20, now);

  const gainB = ctx.createGain();
  gainB.gain.setValueAtTime(0, now);

  lowB.connect(hpB);
  hpB.connect(gainB);
  gainB.connect(ctx.destination);

  let srcBNode: AudioBufferSourceNode | AudioWorkletNode | null = null;

  if (segB) {
    if (needsTimeStretch) {
      const workletB = new AudioWorkletNode(ctx, "wsola-time-stretch", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [Math.min(2, bufferB.numberOfChannels)],
      });
      const rateParam = workletB.parameters.get("rate");
      if (rateParam) {
        rateParam.setValueAtTime(plan.playbackRate, transStart);
        if (plan.rateEaseDuration > 0) {
          rateParam.setValueAtTime(plan.playbackRate, transEnd);
          rateParam.linearRampToValueAtTime(1.0, transEnd + plan.rateEaseDuration);
        }
      }
      const chData: Float32Array[] = [];
      for (let c = 0; c < Math.min(2, bufferB.numberOfChannels); c++) {
        chData.push(new Float32Array(bufferB.getChannelData(c)));
      }
      const startSample = Math.floor(segB.sourceOffsetSec * bufferB.sampleRate);
      // Schedule load message just before transStart, or immediately with zero gain until transStart
      const delayMs = Math.max(0, (transStart - ctx.currentTime) * 1000 - 15);
      setTimeout(() => {
        workletB.port.postMessage({
          type: "load",
          channels: chData,
          length: bufferB.length,
          startSample,
        });
      }, delayMs);

      workletB.connect(lowB);
      srcBNode = workletB;
    } else {
      const srcB = ctx.createBufferSource();
      srcB.buffer = bufferB;
      srcB.connect(lowB);
      srcB.start(segB.contextStartSec, segB.sourceOffsetSec);
      srcBNode = srcB;
    }

    if (plan.overlapSeconds > 0.02) {
      gainB.gain.setValueCurveAtTime(
        createEqualPowerCurve(false),
        transStart,
        plan.overlapSeconds
      );
    } else {
      gainB.gain.setValueAtTime(1, transStart);
    }
  }

  // Bass swap over 2 beats
  if (plan.style === "blend" && plan.bassSwapDuration > 0) {
    const swapCtxStart =
      now + Math.max(0, plan.bassSwapTime - Math.max(0, startOffsetA));
    const swapCtxEnd = swapCtxStart + plan.bassSwapDuration;
    lowA.gain.setValueAtTime(0, swapCtxStart);
    lowA.gain.linearRampToValueAtTime(-24, swapCtxEnd);
    lowB.gain.setValueAtTime(-24, swapCtxStart);
    lowB.gain.linearRampToValueAtTime(0, swapCtxEnd);
  }

  return {
    segments,
    transitionStartCtxTime: transStart,
    transitionEndCtxTime: transEnd,
    stop: () => {
      try {
        srcA.stop();
        srcA.disconnect();
      } catch {
        // Ignore if already stopped
      }
      if (srcBNode) {
        try {
          if (srcBNode instanceof AudioBufferSourceNode) {
            srcBNode.stop();
          } else {
            srcBNode.port.postMessage({ type: "stop" });
          }
          srcBNode.disconnect();
        } catch {
          // Ignore
        }
      }
      gainA.disconnect();
      gainB.disconnect();
    },
  };
}
