import {
  AnalysisCache,
  hashFileBytes,
  planTransition,
  renderTransition,
  type RenderedTransition,
  type TrackAnalysis,
  type TransitionMode,
  type TransitionPlan,
} from "../core";

interface PlaylistItem {
  id: string;
  name: string;
  buffer: AudioBuffer;
  analysis: TrackAnalysis;
}

const cache = new AnalysisCache();
const playlist: PlaylistItem[] = [];
let audioCtx: AudioContext | null = null;
let activeRender: RenderedTransition | null = null;
let chainTimer: number | null = null;
let wakeLock: WakeLockSentinel | null = null;
let isPlaying = false;
let currentIndex = 0;

const dropZone = document.getElementById("drop-zone") as HTMLElement;
const fileInput = document.getElementById("file-input") as HTMLInputElement;
const pickFilesBtn = document.getElementById("pick-files") as HTMLButtonElement;
const playMixBtn = document.getElementById("play-mix") as HTMLButtonElement;
const previewBtn = document.getElementById("preview-transition") as HTMLButtonElement;
const stopBtn = document.getElementById("stop-btn") as HTMLButtonElement;
const statusBar = document.getElementById("status-bar") as HTMLElement;
const trackListEl = document.getElementById("track-list") as HTMLElement;
const themeToggleBtn = document.getElementById("theme-toggle") as HTMLButtonElement;

const worker = new Worker(new URL("./analyzer.worker.ts", import.meta.url), {
  type: "module",
});

function getMode(): TransitionMode {
  return "apple";
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem.toString().padStart(2, "0")}`;
}

function setStatus(msg: string): void {
  statusBar.textContent = msg;
}

function ensureAudioContext(): AudioContext {
  if (!audioCtx) {
    audioCtx = new AudioContext();
  }
  if (audioCtx.state === "suspended") {
    void audioCtx.resume();
  }
  return audioCtx;
}

async function requestWakeLock(): Promise<void> {
  if ("wakeLock" in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request("screen");
    } catch {
      // WakeLock optional on unsupported browsers
    }
  }
}

function releaseWakeLock(): void {
  if (wakeLock) {
    void wakeLock.release().catch(() => undefined);
    wakeLock = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && isPlaying && audioCtx) {
    if (audioCtx.state === "suspended") {
      void audioCtx.resume();
    }
    void requestWakeLock();
  }
});

function analyzeInWorker(
  id: string,
  buffer: AudioBuffer
): Promise<TrackAnalysis> {
  return new Promise((resolve, reject) => {
    const channels: Float32Array[] = [];
    const transfers: ArrayBuffer[] = [];
    for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) {
      const copy = new Float32Array(buffer.getChannelData(c));
      channels.push(copy);
      transfers.push(copy.buffer);
    }
    const onMsg = (e: MessageEvent<{ id: string; analysis?: TrackAnalysis; error?: string }>) => {
      if (e.data.id !== id) return;
      worker.removeEventListener("message", onMsg);
      if (e.data.analysis) resolve(e.data.analysis);
      else reject(new Error(e.data.error ?? "Analysis failed"));
    };
    worker.addEventListener("message", onMsg);
    worker.postMessage(
      {
        id,
        sampleRate: buffer.sampleRate,
        length: buffer.length,
        channels,
      },
      transfers
    );
  });
}

function renderPlaylistTable(): void {
  const mode = getMode();
  trackListEl.innerHTML = "";
  playlist.forEach((item, idx) => {
    const tr = document.createElement("tr");
    if (isPlaying && idx === currentIndex) tr.className = "active-track";

    const nextItem = playlist[idx + 1];
    let plan: TransitionPlan | null = null;
    if (nextItem) {
      plan = planTransition(item.analysis, nextItem.analysis, mode);
    }

    const outStr = plan
      ? formatTime(plan.outPoint)
      : formatTime(item.analysis.outroStart);
    const nextBadge = plan
      ? `<span class="badge badge-${plan.style}">${plan.style.toUpperCase()} (${plan.overlapSeconds.toFixed(1)}s)</span>`
      : "—";

    tr.innerHTML = `
      <td>${idx + 1}</td>
      <td>${item.name}</td>
      <td>${item.analysis.bpm.toFixed(1)}${item.analysis.tempoReliable ? "" : " ?"}</td>
      <td>${item.analysis.key}</td>
      <td>${formatTime(item.analysis.hookTime)}</td>
      <td>${outStr}</td>
      <td>${nextBadge}</td>
    `;
    trackListEl.appendChild(tr);
  });

  const canPlay = playlist.length >= 2 && !isPlaying;
  playMixBtn.disabled = !canPlay;
  previewBtn.disabled = !canPlay;
  stopBtn.disabled = !isPlaying;
}

async function handleFiles(files: FileList | File[]): Promise<void> {
  const ctx = ensureAudioContext();
  const list = Array.from(files).filter((f) => f.type.startsWith("audio/") || /\.(mp3|wav|flac|m4a|ogg|aac)$/i.test(f.name));
  if (list.length === 0) {
    setStatus("No supported audio files found.");
    return;
  }

  for (const file of list) {
    setStatus(`Decoding & analyzing ${file.name}...`);
    const bytes = await file.arrayBuffer();
    const hash = await hashFileBytes(bytes);
    const decoded = await ctx.decodeAudioData(bytes.slice(0));

    let analysis = cache.get(hash);
    if (!analysis) {
      const id = `${hash}_${Date.now()}`;
      analysis = await analyzeInWorker(id, decoded);
      cache.set(hash, analysis);
    }

    playlist.push({
      id: hash,
      name: file.name,
      buffer: decoded,
      analysis,
    });
    renderPlaylistTable();
  }

  setStatus(
    playlist.length >= 2
      ? `Ready: ${playlist.length} tracks loaded.`
      : `Loaded ${playlist[0].name}. Add at least 1 more track.`
  );
}

function stopPlayback(): void {
  isPlaying = false;
  if (chainTimer !== null) {
    window.clearTimeout(chainTimer);
    chainTimer = null;
  }
  if (activeRender) {
    activeRender.stop();
    activeRender = null;
  }
  releaseWakeLock();
  renderPlaylistTable();
  setStatus("Playback stopped.");
}

async function playPair(index: number, startOffsetA: number, chainNext: boolean): Promise<void> {
  if (index >= playlist.length - 1) {
    stopPlayback();
    setStatus("Mix finished.");
    return;
  }
  const ctx = ensureAudioContext();
  if (ctx.state === "suspended") await ctx.resume();

  const a = playlist[index];
  const b = playlist[index + 1];
  const mode = getMode();
  const plan = planTransition(a.analysis, b.analysis, mode);

  currentIndex = index;
  renderPlaylistTable();
  setStatus(
    `Mixing ${a.name} -> ${b.name}: ${plan.style.toUpperCase()} (${plan.reason})`
  );

  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: `${a.name} → ${b.name}`,
      artist: "AutoMix Local",
    });
  }

  activeRender = await renderTransition(ctx, a.buffer, b.buffer, plan, {
    startOffsetA,
  });

  if (chainNext && index + 1 < playlist.length - 1) {
    const msUntilEnd = Math.max(
      500,
      (activeRender.transitionEndCtxTime - ctx.currentTime) * 1000
    );
    chainTimer = window.setTimeout(() => {
      if (!isPlaying) return;
      const nextPlan = planTransition(
        b.analysis,
        playlist[index + 2].analysis,
        mode
      );
      const bPlayedSec = Math.max(0, nextPlan.outPoint - plan.inPoint);
      // Wait until track B approaches its own outPoint, then schedule next transition
      const remainingMs = Math.max(0, bPlayedSec * 1000 - msUntilEnd);
      chainTimer = window.setTimeout(() => {
        if (!isPlaying) return;
        void playPair(index + 1, Math.max(0, nextPlan.outPoint - 12), true);
      }, remainingMs);
    }, msUntilEnd);
  }
}

playMixBtn.addEventListener("click", async () => {
  if (playlist.length < 2) return;
  stopPlayback();
  isPlaying = true;
  await requestWakeLock();
  const startOffset = playlist[0].analysis.silenceStart;
  await playPair(0, startOffset, true);
});

previewBtn.addEventListener("click", async () => {
  if (playlist.length < 2) return;
  stopPlayback();
  isPlaying = true;
  await requestWakeLock();
  const plan = planTransition(playlist[0].analysis, playlist[1].analysis, getMode());
  const startOffset = Math.max(playlist[0].analysis.silenceStart, plan.outPoint - 12);
  await playPair(0, startOffset, false);
});

stopBtn.addEventListener("click", stopPlayback);

pickFilesBtn.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  if (fileInput.files) void handleFiles(fileInput.files);
});

dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropZone.classList.add("drag-over");
});
dropZone.addEventListener("dragleave", () => {
  dropZone.classList.remove("drag-over");
});
dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropZone.classList.remove("drag-over");
  if (e.dataTransfer?.files) void handleFiles(e.dataTransfer.files);
});

themeToggleBtn.addEventListener("click", () => {
  const root = document.documentElement;
  const current = root.getAttribute("data-theme");
  const next = current === "dark" ? "light" : "dark";
  root.setAttribute("data-theme", next);
});

if ("serviceWorker" in navigator) {
  void navigator.serviceWorker.register("./sw.js").catch(() => undefined);
}
