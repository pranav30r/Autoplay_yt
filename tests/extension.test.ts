import { describe, expect, it } from "vitest";
import { EnergyTape } from "../extension/src/energyTape";
import {
  extractBalancedJsonObject,
  findHookFromCaptionsJson3,
  findHookFromDomHeatmap,
  findHookFromHeatMarkers,
} from "../extension/src/hookFinder";

describe("Extension: hookFinder", () => {
  it("extracts ytInitialPlayerResponse with string-aware balanced-brace scanner", () => {
    const html = `
      <script>
        var ytInitialPlayerResponse = {"videoDetails":{"title":"Test {braces} inside \\"string\\"","lengthSeconds":"200"},"captions":{"ok":true}};
        var ytInitialData = {"other": 1};
      </script>
    `;
    const extracted = extractBalancedJsonObject(
      html,
      "ytInitialPlayerResponse ="
    );
    expect(extracted).not.toBeNull();
    const parsed = JSON.parse(extracted!);
    expect(parsed.videoDetails.lengthSeconds).toBe("200");
    expect(parsed.captions.ok).toBe(true);
  });

  it("finds chorus hook from repeated caption lines and walks back to run start", () => {
    const json3 = {
      events: [
        { tStartMs: 10000, segs: [{ utf8: "verse one line here" }] },
        { tStartMs: 38000, segs: [{ utf8: "pre chorus buildup" }] },
        { tStartMs: 42000, segs: [{ utf8: "we dance all night" }] },
        { tStartMs: 46000, segs: [{ utf8: "under the neon lights" }] },
        { tStartMs: 95000, segs: [{ utf8: "we dance all night" }] },
      ],
    };
    const hook = findHookFromCaptionsJson3(json3, 180);
    // Walked back 1 line from 42.0s to 38.0s, minus 0.3s = 37.7s
    expect(hook).toBeCloseTo(37.7, 1);
  });

  it("finds peak from heatMarkerRenderer blocks between 8% and 85%", () => {
    const html = `
      "heatMarkerRenderer":{"timeRangeStartMillis":2000,"heatMarkerIntensityScoreNormalized":0.99}
      "heatMarkerRenderer":{"timeRangeStartMillis":30000,"heatMarkerIntensityScoreNormalized":0.2}
      "heatMarkerRenderer":{"timeRangeStartMillis":50000,"heatMarkerIntensityScoreNormalized":0.8}
      "heatMarkerRenderer":{"timeRangeStartMillis":55000,"heatMarkerIntensityScoreNormalized":0.9}
      "heatMarkerRenderer":{"timeRangeStartMillis":60000,"heatMarkerIntensityScoreNormalized":0.85}
      "heatMarkerRenderer":{"timeRangeStartMillis":170000,"heatMarkerIntensityScoreNormalized":0.1}
    `;
    const hook = findHookFromHeatMarkers(html, 180);
    expect(hook).toBeCloseTo(54, 1);
  });

  it("extracts peak from .ytp-heat-map-path geometry", () => {
    const d = "M 0,40 L 20,35 L 50,5 L 80,30 L 100,40";
    const hook = findHookFromDomHeatmap(d, 200);
    // Peak at x=50/100 * 200 - 1 = 99s
    expect(hook).toBeCloseTo(99, 1);
  });
});

describe("Extension: EnergyTape", () => {
  it("detects quiet outro after 70% of song", () => {
    const tape = new EnergyTape();
    // Loud body
    for (let t = 0; t < 10; t += 0.1) {
      tape.push(0.5, t);
    }
    // Quiet outro for 3 seconds (< 35% of 0.5)
    for (let t = 10; t < 13; t += 0.1) {
      tape.push(0.05, t);
    }
    expect(tape.isQuietOutro(150, 200)).toBe(true);
    expect(tape.isQuietOutro(80, 200)).toBe(false);
  });

  it("detects trailing silence below -48 dBFS for 0.75s", () => {
    const tape = new EnergyTape();
    tape.push(0.3, 0);
    for (let t = 0.1; t <= 1.0; t += 0.1) {
      tape.push(0.0005, t);
    }
    expect(tape.isTrailingSilence(120, 180)).toBe(true);
  });
});
