import { analyze } from "../core/analyze";
import type { TrackAnalysis } from "../core/types";

interface AnalyzeRequest {
  id: string;
  sampleRate: number;
  length: number;
  channels: Float32Array[];
}

interface AnalyzeResponse {
  id: string;
  analysis?: TrackAnalysis;
  error?: string;
}

self.onmessage = (event: MessageEvent<AnalyzeRequest>) => {
  const { id, sampleRate, length, channels } = event.data;
  try {
    const analysis = analyze({
      sampleRate,
      length,
      numberOfChannels: channels.length,
      getChannelData: (ch: number) => channels[ch] ?? channels[0],
    });
    const res: AnalyzeResponse = { id, analysis };
    self.postMessage(res);
  } catch (err) {
    const res: AnalyzeResponse = {
      id,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(res);
  }
};
