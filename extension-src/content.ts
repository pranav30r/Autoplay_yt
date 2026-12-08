import { EnergyTape } from "./energyTape";
import { initEmbedFrame } from "./embedFrame";

type ExtMode = "apple" | "off";

const MODE_KEY = "yt_automix_mode";
const EXP_KEY = "yt_automix_exp";

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem.toString().padStart(2, "0")}`;
}

function getVideoIdFromUrl(urlStr: string): string | null {
  try {
    const u = new URL(urlStr, location.origin);
    return u.searchParams.get("v");
  } catch {
    return null;
  }
}

function isPlaylistWatchPage(): boolean {
  if (location.pathname !== "/watch") return false;
  const params = new URLSearchParams(location.search);
  return params.has("list") && params.has("v");
}

function getNextVideoId(): string | null {
  const nextBtn = document.querySelector<HTMLAnchorElement>(".ytp-next-button");
  if (nextBtn?.href) {
    const id = getVideoIdFromUrl(nextBtn.href);
    if (id) return id;
  }
  const selected = document.querySelector(
    "ytd-playlist-panel-video-renderer[selected]"
  );
  const nextSibling = selected?.nextElementSibling;
  const link = nextSibling?.querySelector<HTMLAnchorElement>("a#wc-endpoint");
  if (link?.href) {
    return getVideoIdFromUrl(link.href);
  }
  return null;
}

function skipAdIfPresent(video: HTMLVideoElement): boolean {
  const player = document.getElementById("movie_player");
  if (!player || !player.classList.contains("ad-showing")) return false;
  const skipBtn = document.querySelector<HTMLButtonElement>(
    ".ytp-ad-skip-button, .ytp-skip-ad-button, .ytp-ad-skip-button-modern"
  );
  if (skipBtn) {
    skipBtn.click();
  } else if (Number.isFinite(video.duration) && video.duration > 0) {
    video.currentTime = Math.max(0, video.duration - 0.1);
  }
  return true;
}

function initTopPage(): void {
  let mode: ExtMode =
    (localStorage.getItem(MODE_KEY) as ExtMode | null) ?? "off";
  if (mode !== "apple" && mode !== "off") mode = "off";
  let expOverlap = localStorage.getItem(EXP_KEY) === "1";

  const energyTape = new EnergyTape();
  const tappedElements = new WeakSet<HTMLMediaElement>();

  let audioCtx: AudioContext | null = null;
  let lowShelf: BiquadFilterNode | null = null;
  let highPass: BiquadFilterNode | null = null;
  let gainNode: GainNode | null = null;
  let analyserFallback: AnalyserNode | null = null;
  let analyserBuf: Float32Array<ArrayBuffer> | null = null;

  let currentVideoId: string | null = null;
  let prefetchedNextId: string | null = null;
  let isTransitioning = false;
  let embedIframe: HTMLIFrameElement | null = null;
  let embedReady = false;
  let embedBlocked = false;
  let embedBpm = 120;
  let embedConfidence = 0;

  // Floating bottom-left UI
  const container = document.createElement("div");
  container.id = "yt-automix-ui";
  Object.assign(container.style, {
    position: "fixed",
    left: "16px",
    bottom: "16px",
    zIndex: "99999",
    display: "none",
    alignItems: "center",
    gap: "8px",
    padding: "6px 10px",
    borderRadius: "999px",
    background: "rgba(15, 23, 42, 0.88)",
    color: "#f8fafc",
    fontFamily: "system-ui, sans-serif",
    fontSize: "12px",
    boxShadow: "0 4px 14px rgba(0,0,0,0.35)",
    backdropFilter: "blur(6px)",
  });

  const modeBtn = document.createElement("button");
  Object.assign(modeBtn.style, {
    border: "none",
    borderRadius: "999px",
    padding: "4px 10px",
    background: "#fa243c",
    color: "#fff",
    fontWeight: "600",
    cursor: "pointer",
    fontSize: "12px",
  });

  const expBtn = document.createElement("button");
  Object.assign(expBtn.style, {
    border: "1px solid rgba(255,255,255,0.25)",
    borderRadius: "999px",
    padding: "3px 8px",
    background: "transparent",
    color: "#cbd5e1",
    cursor: "pointer",
    fontSize: "11px",
  });

  const statusEl = document.createElement("span");
  statusEl.style.color = "#e2e8f0";
  statusEl.textContent = "ready";

  const updateUi = () => {
    modeBtn.textContent = mode === "apple" ? "AutoMix: ON" : "Start AutoMix";
    modeBtn.style.background = mode === "off" ? "#16a34a" : "#fa243c";
    expBtn.textContent = expOverlap ? "2x: ON" : "2x: OFF";
    expBtn.style.borderColor = expOverlap ? "#22c55e" : "rgba(255,255,255,0.25)";
    expBtn.style.color = expOverlap ? "#4ade80" : "#cbd5e1";
    container.style.display = isPlaylistWatchPage() ? "inline-flex" : "none";
  };

  modeBtn.addEventListener("click", () => {
    mode = mode === "apple" ? "off" : "apple";
    localStorage.setItem(MODE_KEY, mode);
    if (mode === "off") {
      resetFiltersAndFadeIn(0.15);
      statusEl.textContent = "stopped";
    } else {
      const video = document.querySelector<HTMLVideoElement>("video");
      if (video) {
        void ensureGraph(video);
      }
      if (audioCtx && audioCtx.state === "suspended") {
        void audioCtx.resume();
      }
      statusEl.textContent = "active (Apple style)";
    }
    updateUi();
  });

  expBtn.addEventListener("click", () => {
    expOverlap = !expOverlap;
    localStorage.setItem(EXP_KEY, expOverlap ? "1" : "0");
    updateUi();
    statusEl.textContent = expOverlap
      ? "experimental 2x overlap on"
      : "single-stream mode";
  });

  container.append(modeBtn, expBtn, statusEl);
  document.body.appendChild(container);
  updateUi();

  const destroyEmbed = () => {
    if (embedIframe) {
      embedIframe.remove();
      embedIframe = null;
    }
    embedReady = false;
    embedBlocked = false;
  };

  const spawnEmbedPrefetch = (nextId: string) => {
    destroyEmbed();
    if (!expOverlap) return;
    const iframe = document.createElement("iframe");
    iframe.src = `https://www.youtube.com/embed/${encodeURIComponent(
      nextId
    )}?enablejsapi=1&autoplay=1`;
    iframe.allow = "autoplay";
    Object.assign(iframe.style, {
      position: "fixed",
      width: "1px",
      height: "1px",
      left: "-9999px",
      top: "-9999px",
      opacity: "0",
      pointerEvents: "none",
    });
    document.body.appendChild(iframe);
    embedIframe = iframe;
  };

  window.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as {
      source?: string;
      type?: string;
      bpm?: number;
      confidence?: number;
      currentTime?: number;
    };
    if (!d || d.source !== "automix-embed") return;
    if (d.type === "embed-ready") {
      embedReady = true;
      embedBpm = d.bpm ?? 120;
      embedConfidence = d.confidence ?? 0;
      console.log("[Automix] Hidden embed player ready.");
    } else if (d.type === "embed-blocked") {
      embedBlocked = true;
      embedReady = false;
      destroyEmbed();
    }
  });

  const ensureGraph = async (video: HTMLVideoElement) => {
    if (tappedElements.has(video)) return;
    tappedElements.add(video);

    try {
      audioCtx = new AudioContext();
      const src = audioCtx.createMediaElementSource(video);

      lowShelf = audioCtx.createBiquadFilter();
      lowShelf.type = "lowshelf";
      lowShelf.frequency.value = 200;
      lowShelf.gain.value = 0;

      highPass = audioCtx.createBiquadFilter();
      highPass.type = "highpass";
      highPass.frequency.value = 20;

      gainNode = audioCtx.createGain();
      gainNode.gain.value = 1;

      src.connect(lowShelf);
      lowShelf.connect(highPass);
      highPass.connect(gainNode);
      gainNode.connect(audioCtx.destination);

      try {
        await audioCtx.audioWorklet.addModule(
          chrome.runtime.getURL("dist/energy-worklet.js")
        );
        const tapNode = new AudioWorkletNode(audioCtx, "energy-tap");
        tapNode.port.onmessage = (
          ev: MessageEvent<{ rms: number; time: number }>
        ) => {
          energyTape.push(ev.data.rms, ev.data.time);
        };
        src.connect(tapNode);
        console.log("[Automix] AudioWorklet energy tap attached.");
      } catch (workletErr) {
        console.warn(
          "[Automix] AudioWorklet blocked/unavailable, using AnalyserNode fallback:",
          workletErr
        );
        analyserFallback = audioCtx.createAnalyser();
        analyserFallback.fftSize = 1024;
        analyserBuf = new Float32Array(analyserFallback.fftSize);
        src.connect(analyserFallback);
      }

      const tryResume = () => {
        if (audioCtx && audioCtx.state === "suspended") {
          void audioCtx.resume().then(() => {
            if (audioCtx?.state === "running" && statusEl.textContent === "tap page to activate") {
              statusEl.textContent = "ready";
            }
          });
        }
      };

      tryResume();
      if (audioCtx.state === "suspended") {
        statusEl.textContent = "tap page to activate";
      }
      video.addEventListener("play", tryResume);
      document.addEventListener("pointerdown", tryResume, { passive: true });
      document.addEventListener("keydown", tryResume, { passive: true });
    } catch (err) {
      console.error("[Automix] Failed to attach Web Audio graph:", err);
      statusEl.textContent = "audio tap error";
    }
  };

  const sampleAnalyserFallback = () => {
    if (analyserFallback && analyserBuf && audioCtx && audioCtx.state === "running") {
      analyserFallback.getFloatTimeDomainData(analyserBuf);
      let sq = 0;
      for (let i = 0; i < analyserBuf.length; i++) {
        sq += analyserBuf[i] * analyserBuf[i];
      }
      energyTape.push(Math.sqrt(sq / analyserBuf.length), audioCtx.currentTime);
    }
  };

  const resetFiltersAndFadeIn = (fadeSec = 0.15) => {
    if (!audioCtx || !gainNode || !highPass || !lowShelf) return;
    const now = audioCtx.currentTime;
    highPass.frequency.cancelScheduledValues(now);
    highPass.frequency.setValueAtTime(20, now);
    lowShelf.gain.cancelScheduledValues(now);
    lowShelf.gain.setValueAtTime(0, now);
    gainNode.gain.cancelScheduledValues(now);
    gainNode.gain.setValueAtTime(0, now);
    gainNode.gain.linearRampToValueAtTime(1, now + fadeSec);
  };

  const waitForNextVideoReady = (
    prevId: string
  ): Promise<HTMLVideoElement | null> => {
    return new Promise((resolve) => {
      const started = performance.now();
      const check = () => {
        if (performance.now() - started > 10000) {
          resolve(null);
          return;
        }
        const v = document.querySelector<HTMLVideoElement>("video");
        const newId = getVideoIdFromUrl(location.href);
        if (v && skipAdIfPresent(v)) {
          setTimeout(check, 250);
          return;
        }
        if (v && newId && newId !== prevId && v.readyState >= 2) {
          resolve(v);
          return;
        }
        setTimeout(check, 150);
      };
      check();
    });
  };

  const runEntry = async (video: HTMLVideoElement) => {
    energyTape.reset();

    // Apple style: skip silent intro at 16x with output gain=0 (do not set video.muted=true,
    // which zeroes MediaElementAudioSourceNode and blinds the energy tape).
    if (gainNode && audioCtx) {
      gainNode.gain.setValueAtTime(0, audioCtx.currentTime);
    }
    video.muted = false;
    video.playbackRate = 16;

    const startWait = performance.now();
    await new Promise<void>((resolve) => {
      const poll = () => {
        sampleAnalyserFallback();
        if (
          energyTape.hasSound() ||
          video.currentTime > 12 ||
          performance.now() - startWait > 2500
        ) {
          resolve();
          return;
        }
        setTimeout(poll, 40);
      };
      poll();
    });

    video.playbackRate = 1;
    if (video.currentTime > 0.25) {
      video.currentTime = Math.max(0, video.currentTime - 0.25);
    }
    resetFiltersAndFadeIn(0.15);
    statusEl.textContent = `entered at ${formatTime(video.currentTime)}`;
  };

  const triggerExit = async (video: HTMLVideoElement) => {
    if (isTransitioning || mode === "off") return;
    isTransitioning = true;
    const prevId = currentVideoId ?? "";

    try {
      if (audioCtx && audioCtx.state === "suspended") {
        await audioCtx.resume();
      }

      // Experimental dual-player overlap when ready and not blocked
      if (
        expOverlap &&
        embedIframe?.contentWindow &&
        embedReady &&
        !embedBlocked &&
        audioCtx &&
        gainNode &&
        highPass &&
        lowShelf
      ) {
        const liveA = energyTape.estimateLiveBpm();
        let ratio =
          liveA.confidence > 0.2 && embedConfidence > 0.2
            ? liveA.bpm / embedBpm
            : 1.0;
        if (Math.abs(ratio - 1) > 0.08) ratio = 1.0;
        const beatSec = 60 / (liveA.bpm || 120);
        const overlapSec = Math.min(4.5, Math.max(2.0, beatSec * 8));

        embedIframe.contentWindow.postMessage(
          {
            target: "automix-embed",
            action: "start-overlap",
            playbackRate: ratio,
            fadeInSec: overlapSec,
            bassSwapDelaySec: overlapSec * 0.35,
            bassSwapDurationSec: beatSec * 2,
          },
          "*"
        );

        const now = audioCtx.currentTime;
        highPass.frequency.setValueAtTime(20, now);
        highPass.frequency.exponentialRampToValueAtTime(1500, now + overlapSec);
        lowShelf.gain.setValueAtTime(0, now + overlapSec * 0.35);
        lowShelf.gain.linearRampToValueAtTime(
          -24,
          now + overlapSec * 0.35 + beatSec * 2
        );
        gainNode.gain.setValueAtTime(1, now);
        gainNode.gain.linearRampToValueAtTime(0, now + overlapSec);

        await new Promise((r) => setTimeout(r, overlapSec * 1000));
        destroyEmbed();
      } else if (audioCtx && gainNode && highPass) {
        // Standard single-stream exit: 1.2s highpass 20 Hz -> 1.5 kHz + fade to 0
        const now = audioCtx.currentTime;
        highPass.frequency.setValueAtTime(20, now);
        highPass.frequency.exponentialRampToValueAtTime(1500, now + 1.2);
        gainNode.gain.setValueAtTime(1, now);
        gainNode.gain.linearRampToValueAtTime(0, now + 1.2);
        await new Promise((r) => setTimeout(r, 1200));
      }

      const nextBtn = document.querySelector<HTMLElement>(".ytp-next-button");
      if (!nextBtn || nextBtn.getAttribute("aria-disabled") === "true") {
        resetFiltersAndFadeIn(0.15);
        return;
      }
      statusEl.textContent = "switching...";
      console.log("[Automix] Triggering next track.");
      nextBtn.click();

      const nextVideo = await waitForNextVideoReady(prevId);
      if (!nextVideo) {
        resetFiltersAndFadeIn(0.15);
        return;
      }
      currentVideoId = getVideoIdFromUrl(location.href);
      prefetchedNextId = null;
      await ensureGraph(nextVideo);
      await runEntry(nextVideo);
    } finally {
      isTransitioning = false;
    }
  };

  // Monitor playback loop
  window.setInterval(() => {
    updateUi();
    if (!isPlaylistWatchPage() || mode === "off" || isTransitioning) return;

    const video = document.querySelector<HTMLVideoElement>("video");
    if (!video) return;
    if (skipAdIfPresent(video)) return;

    void ensureGraph(video);
    sampleAnalyserFallback();

    const vid = getVideoIdFromUrl(location.href);
    if (vid && vid !== currentVideoId) {
      currentVideoId = vid;
      energyTape.reset();
      prefetchedNextId = null;
      destroyEmbed();
    }

    const nextId = getNextVideoId();
    if (nextId && nextId !== prefetchedNextId && nextId !== currentVideoId) {
      prefetchedNextId = nextId;
      spawnEmbedPrefetch(nextId);
    }

    if (
      !isTransitioning &&
      !video.paused &&
      Number.isFinite(video.duration) &&
      video.duration > 15
    ) {
      const remaining = video.duration - video.currentTime;
      if (
        remaining <= 5.0 ||
        energyTape.isQuietOutro(video.currentTime, video.duration) ||
        energyTape.isTrailingSilence(video.currentTime, video.duration)
      ) {
        void triggerExit(video);
      }
    }
  }, 200);

  window.addEventListener("yt-navigate-finish", updateUi);
  window.addEventListener("popstate", updateUi);
}

if (window !== window.top && location.pathname.startsWith("/embed/")) {
  initEmbedFrame();
} else if (window === window.top) {
  initTopPage();
}
