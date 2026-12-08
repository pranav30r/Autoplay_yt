export interface HookResult {
  timeSec: number;
  source: "lyrics" | "most-replayed" | "heatmap-dom" | "guess";
}

/**
 * String-aware balanced-brace scanner to extract a JSON object assigned
 * after `marker` (e.g., "ytInitialPlayerResponse =") without regex.
 */
export function extractBalancedJsonObject(
  html: string,
  marker: string
): string | null {
  const markerIdx = html.indexOf(marker);
  if (markerIdx === -1) return null;

  const startBrace = html.indexOf("{", markerIdx + marker.length);
  if (startBrace === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startBrace; i < html.length; i++) {
    const ch = html[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return html.slice(startBrace, i + 1);
      }
    }
  }
  return null;
}

interface CaptionEvent {
  tStartMs?: number;
  segs?: Array<{ utf8?: string }>;
}

interface NormalizedLine {
  text: string;
  timeSec: number;
}

export function normalizeLyricLine(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function findHookFromCaptionsJson3(
  json3: { events?: CaptionEvent[] },
  durationSec: number
): number | null {
  const events = json3.events;
  if (!Array.isArray(events) || events.length === 0) return null;

  const lines: NormalizedLine[] = [];
  for (const ev of events) {
    if (typeof ev.tStartMs !== "number" || !Array.isArray(ev.segs)) continue;
    const raw = ev.segs.map((s) => s.utf8 ?? "").join("").trim();
    const norm = normalizeLyricLine(raw);
    const words = norm.split(" ").filter(Boolean);
    if (words.length < 2) continue;
    if (lines.length > 0 && lines[lines.length - 1].text === norm) continue;
    lines.push({ text: norm, timeSec: ev.tStartMs / 1000 });
  }

  if (lines.length < 2) return null;

  const counts = new Map<string, number>();
  for (const l of lines) {
    counts.set(l.text, (counts.get(l.text) ?? 0) + 1);
  }

  let chorusLine: string | null = null;
  let maxCount = 1;
  for (const [text, count] of counts.entries()) {
    if (count > maxCount) {
      maxCount = count;
      chorusLine = text;
    }
  }
  if (!chorusLine) return null;

  // Prefer the first occurrence in the main body of the song (>= 10% duration)
  const minTime = durationSec > 0 ? durationSec * 0.1 : 5;
  let idx = lines.findIndex(
    (l) => l.text === chorusLine && l.timeSec >= minTime
  );
  if (idx === -1) {
    idx = lines.findIndex((l) => l.text === chorusLine);
  }
  if (idx === -1) return null;

  // Walk back up to 4 lines while gaps < 8s to find the start of the chorus run
  let steps = 0;
  while (idx > 0 && steps < 4) {
    const gap = lines[idx].timeSec - lines[idx - 1].timeSec;
    if (gap >= 8 || lines[idx - 1].timeSec < 3) break;
    idx--;
    steps++;
  }

  return Math.max(0, Number((lines[idx].timeSec - 0.3).toFixed(2)));
}

export function findHookFromHeatMarkers(
  html: string,
  durationSec: number
): number | null {
  const regex =
    /"heatMarkerRenderer"\s*:\s*\{[^}]*"timeRangeStartMillis"\s*:\s*(\d+)[^}]*"heatMarkerIntensityScoreNormalized"\s*:\s*([0-9.]+)/g;
  const markers: Array<{ timeSec: number; score: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = regex.exec(html)) !== null) {
    markers.push({
      timeSec: Number(m[1]) / 1000,
      score: Number(m[2]),
    });
  }
  if (markers.length < 5 || durationSec <= 0) return null;

  markers.sort((a, b) => a.timeSec - b.timeSec);
  const minT = durationSec * 0.08;
  const maxT = durationSec * 0.85;

  let bestScore = -1;
  let bestTime: number | null = null;
  for (let i = 0; i < markers.length; i++) {
    const t = markers[i].timeSec;
    if (t < minT || t > maxT) continue;
    // Smooth over 3 neighbors
    let sum = 0;
    let cnt = 0;
    for (let j = Math.max(0, i - 1); j <= Math.min(markers.length - 1, i + 1); j++) {
      sum += markers[j].score;
      cnt++;
    }
    const smoothed = sum / cnt;
    if (smoothed > bestScore) {
      bestScore = smoothed;
      bestTime = t;
    }
  }

  if (bestTime === null) return null;
  return Math.max(0, Number((bestTime - 1).toFixed(2)));
}

export function findHookFromDomHeatmap(
  pathD: string,
  durationSec: number
): number | null {
  if (!pathD || durationSec <= 0) return null;
  const pairs = Array.from(
    pathD.matchAll(/[MLC]\s*([0-9.]+)[,\s]+([0-9.]+)/gi)
  ).map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));

  if (pairs.length < 4) return null;
  const maxX = pairs.reduce((mx, p) => Math.max(mx, p.x), 0);
  if (maxX <= 0) return null;

  // In SVG coordinates, lower y means higher peak
  let bestY = Infinity;
  let bestX = 0;
  for (const p of pairs) {
    const frac = p.x / maxX;
    if (frac < 0.08 || frac > 0.85) continue;
    if (p.y < bestY) {
      bestY = p.y;
      bestX = p.x;
    }
  }
  if (!Number.isFinite(bestY)) return null;
  const timeSec = (bestX / maxX) * durationSec - 1;
  return Math.max(0, Number(timeSec.toFixed(2)));
}

export async function prefetchNextHook(
  videoId: string,
  fallbackDurationSec = 180
): Promise<HookResult> {
  let html = "";
  let durationSec = fallbackDurationSec;

  try {
    const resp = await fetch(`/watch?v=${encodeURIComponent(videoId)}`, {
      credentials: "include",
    });
    if (resp.ok) {
      html = await resp.text();
    }
  } catch (err) {
    console.warn("[Automix] Failed to fetch next video page:", err);
  }

  // Source 1: Lyrics / Captions
  if (html) {
    try {
      const rawJson = extractBalancedJsonObject(
        html,
        "ytInitialPlayerResponse ="
      );
      if (rawJson) {
        const playerResp = JSON.parse(rawJson) as {
          videoDetails?: { lengthSeconds?: string };
          captions?: {
            playerCaptionsTracklistRenderer?: {
              captionTracks?: Array<{ baseUrl?: string; languageCode?: string }>;
            };
          };
        };
        const len = Number(playerResp.videoDetails?.lengthSeconds);
        if (Number.isFinite(len) && len > 0) durationSec = len;

        const tracks =
          playerResp.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        if (Array.isArray(tracks) && tracks.length > 0 && tracks[0].baseUrl) {
          const capResp = await fetch(`${tracks[0].baseUrl}&fmt=json3`);
          if (capResp.ok) {
            const json3 = (await capResp.json()) as { events?: CaptionEvent[] };
            const hook = findHookFromCaptionsJson3(json3, durationSec);
            if (hook !== null) {
              console.log(`[Automix] Hook source=lyrics (${hook}s) for ${videoId}`);
              return { timeSec: hook, source: "lyrics" };
            }
          }
        }
      }
    } catch (err) {
      console.warn("[Automix] Lyrics hook extraction failed:", err);
    }

    // Source 2: Most replayed heat markers
    try {
      const hook = findHookFromHeatMarkers(html, durationSec);
      if (hook !== null) {
        console.log(
          `[Automix] Hook source=most-replayed (${hook}s) for ${videoId}`
        );
        return { timeSec: hook, source: "most-replayed" };
      }
    } catch (err) {
      console.warn("[Automix] HeatMarker extraction failed:", err);
    }
  }

  // Source 3: DOM heatmap fallback
  try {
    if (typeof document !== "undefined") {
      const pathEl = document.querySelector<SVGPathElement>(".ytp-heat-map-path");
      const d = pathEl?.getAttribute("d") ?? "";
      const hook = findHookFromDomHeatmap(d, durationSec);
      if (hook !== null) {
        console.log(
          `[Automix] Hook source=heatmap-dom (${hook}s) for ${videoId}`
        );
        return { timeSec: hook, source: "heatmap-dom" };
      }
    }
  } catch (err) {
    console.warn("[Automix] DOM heatmap fallback failed:", err);
  }

  // Source 4: Last resort 25% guess
  const guess = Number((durationSec * 0.25).toFixed(2));
  console.log(`[Automix] Hook source=guess (${guess}s) for ${videoId}`);
  return { timeSec: guess, source: "guess" };
}
