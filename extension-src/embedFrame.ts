import { EnergyTape } from "./energyTape";

interface EmbedCommand {
  target: "automix-embed";
  action: "start-overlap" | "stop" | "get-time";
  playbackRate?: number;
  fadeInSec?: number;
  bassSwapDelaySec?: number;
  bassSwapDurationSec?: number;
}

export function initEmbedFrame(): void {
  const tape = new EnergyTape();
  let ctx: AudioContext | null = null;
  let gainNode: GainNode | null = null;
  let lowShelf: BiquadFilterNode | null = null;
  const tapped = new WeakSet<HTMLMediaElement>();
  let readyPosted = false;
  let blockedPosted = false;

  const postToParent = (payload: Record<string, unknown>) => {
    window.parent.postMessage({ source: "automix-embed", ...payload }, "*");
  };

  const checkBlocked = () => {
    if (blockedPosted) return;
    const errEl = document.querySelector(".ytp-error, .ytp-error-content-wrap");
    const errText = errEl?.textContent ?? "";
    if (
      errEl &&
      (/101|150|unavailable|disabled|playback on other websites/i.test(errText) ||
        errText.trim().length > 0)
    ) {
      blockedPosted = true;
      console.warn("[Automix] Embed blocked (101/150 or unavailable); falling back.");
      postToParent({ type: "embed-blocked" });
    }
  };

  const tapEmbedVideo = async (video: HTMLVideoElement) => {
    if (tapped.has(video)) return;
    tapped.add(video);
    try {
      ctx = new AudioContext();
      await ctx.audioWorklet.addModule(
        chrome.runtime.getURL("dist/energy-worklet.js")
      );
      const src = ctx.createMediaElementSource(video);
      lowShelf = ctx.createBiquadFilter();
      lowShelf.type = "lowshelf";
      lowShelf.frequency.value = 200;
      lowShelf.gain.value = -24;

      gainNode = ctx.createGain();
      gainNode.gain.value = 0;

      const tapNode = new AudioWorkletNode(ctx, "energy-tap");
      tapNode.port.onmessage = (e: MessageEvent<{ rms: number; time: number }>) => {
        tape.push(e.data.rms, e.data.time);
      };

      src.connect(lowShelf);
      lowShelf.connect(gainNode);
      gainNode.connect(ctx.destination);
      src.connect(tapNode);

      // Pause muted until overlap begins, keeping buffer ready
      video.muted = false;
      video.preservesPitch = true;

      const reportReady = () => {
        if (readyPosted || blockedPosted) return;
        if (video.readyState >= 2) {
          readyPosted = true;
          const live = tape.estimateLiveBpm();
          postToParent({
            type: "embed-ready",
            bpm: live.bpm,
            confidence: live.confidence,
          });
        }
      };

      video.addEventListener("canplay", reportReady);
      if (video.readyState >= 2) reportReady();
    } catch (err) {
      console.warn("[Automix] Embed tap error:", err);
      postToParent({ type: "embed-blocked" });
    }
  };

  window.addEventListener("message", (e: MessageEvent<EmbedCommand>) => {
    const data = e.data;
    if (!data || data.target !== "automix-embed") return;
    const video = document.querySelector<HTMLVideoElement>("video");

    if (data.action === "start-overlap" && video && ctx && gainNode && lowShelf) {
      void ctx.resume();
      const rate = data.playbackRate ?? 1.0;
      video.preservesPitch = true;
      video.playbackRate = Math.max(0.85, Math.min(1.15, rate));
      void video.play().catch(() => undefined);

      const now = ctx.currentTime;
      const fadeIn = data.fadeInSec ?? 2.0;
      gainNode.gain.setValueAtTime(0, now);
      gainNode.gain.linearRampToValueAtTime(1, now + fadeIn);

      const swapStart = now + (data.bassSwapDelaySec ?? fadeIn * 0.4);
      const swapDur = data.bassSwapDurationSec ?? 0.8;
      lowShelf.gain.setValueAtTime(-24, swapStart);
      lowShelf.gain.linearRampToValueAtTime(0, swapStart + swapDur);
    } else if (data.action === "get-time" && video) {
      postToParent({ type: "embed-time", currentTime: video.currentTime });
    } else if (data.action === "stop" && video) {
      video.pause();
    }
  });

  const observer = new MutationObserver(() => {
    checkBlocked();
    const v = document.querySelector<HTMLVideoElement>("video");
    if (v) void tapEmbedVideo(v);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  checkBlocked();
  const initialVideo = document.querySelector<HTMLVideoElement>("video");
  if (initialVideo) void tapEmbedVideo(initialVideo);
}
