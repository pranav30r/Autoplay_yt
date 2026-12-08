/**
 * Self-contained AudioWorklet source string for WSOLA pitch-preserving
 * time-stretching and an RMS energy-tap processor.
 * Loaded via Blob URL so it works in any browser/PWA without extra static files.
 */
export const WORKLET_SOURCE = `
class WsolaTimeStretchProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: "rate",
        defaultValue: 1.0,
        minValue: 0.5,
        maxValue: 2.0,
        automationRate: "k-rate",
      },
    ];
  }

  constructor() {
    super();
    this.channels = [];
    this.length = 0;
    this.readPos = 0;
    this.started = false;
    this.finished = false;
    this.winSize = 2048;
    this.synHop = 512;
    this.searchRadius = 128;
    this.hann = new Float32Array(this.winSize);
    for (let i = 0; i < this.winSize; i++) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (this.winSize - 1)));
    }
    this.outRing = [];
    this.ringWrite = 0;
    this.ringRead = 0;
    this.ringCap = 8192;
    this.samplesAvailable = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (msg && msg.type === "load") {
        this.channels = msg.channels;
        this.length = msg.length || (this.channels[0] ? this.channels[0].length : 0);
        this.readPos = Math.max(0, Math.min(this.length, msg.startSample || 0));
        this.outRing = this.channels.map(() => new Float32Array(this.ringCap));
        this.ringWrite = 0;
        this.ringRead = 0;
        this.samplesAvailable = 0;
        this.started = true;
        this.finished = false;
      } else if (msg && msg.type === "stop") {
        this.finished = true;
      }
    };
  }

  findBestOffset(ch0, nominalPos) {
    if (this.samplesAvailable < this.synHop || nominalPos < this.searchRadius) {
      return nominalPos;
    }
    const maxPos = this.length - this.winSize - 1;
    if (nominalPos >= maxPos) return nominalPos;

    // Cross-correlate first 256 samples of candidate against tail of previous frame
    const cmpLen = 256;
    let bestOffset = 0;
    let bestCorr = -Infinity;
    const prevRing = this.outRing[0];
    const prevBase = (this.ringWrite - this.synHop + this.ringCap) % this.ringCap;

    for (let d = -this.searchRadius; d <= this.searchRadius; d += 4) {
      const cand = Math.floor(nominalPos + d);
      if (cand < 0 || cand + cmpLen >= this.length) continue;
      let corr = 0;
      for (let i = 0; i < cmpLen; i += 2) {
        const prevSample = prevRing[(prevBase + i) % this.ringCap];
        corr += prevSample * ch0[cand + i];
      }
      if (corr > bestCorr) {
        bestCorr = corr;
        bestOffset = d;
      }
    }
    return nominalPos + bestOffset;
  }

  synthesizeFrame(rate) {
    if (!this.started || this.finished || this.length === 0) return;
    if (this.readPos >= this.length) {
      this.finished = true;
      return;
    }

    const ch0 = this.channels[0];
    const alignedPos = Math.floor(this.findBestOffset(ch0, this.readPos));
    const numCh = this.channels.length;

    // Overlap-add winSize samples into ring buffer
    for (let c = 0; c < numCh; c++) {
      const src = this.channels[c];
      const ring = this.outRing[c];
      for (let i = 0; i < this.winSize; i++) {
        const idx = alignedPos + i;
        const sample = idx >= 0 && idx < this.length ? src[idx] : 0;
        const rIdx = (this.ringWrite + i) % this.ringCap;
        // Clear ahead beyond current overlap region
        if (i >= this.winSize - this.synHop) {
          ring[rIdx] = sample * this.hann[i];
        } else {
          ring[rIdx] += sample * this.hann[i];
        }
      }
    }

    this.ringWrite = (this.ringWrite + this.synHop) % this.ringCap;
    this.samplesAvailable += this.synHop;
    // Monotonic advance prevents any repeat/looping
    this.readPos += this.synHop * rate;
  }

  process(_inputs, outputs, parameters) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const blockLen = output[0].length;

    if (!this.started || this.finished) {
      for (let c = 0; c < output.length; c++) output[c].fill(0);
      return !this.finished;
    }

    const rateArr = parameters.rate;
    const rate = rateArr && rateArr.length > 0 ? rateArr[0] : 1.0;

    while (this.samplesAvailable < blockLen && !this.finished) {
      this.synthesizeFrame(rate);
    }

    const numOutCh = output.length;
    const numSrcCh = this.channels.length;
    for (let i = 0; i < blockLen; i++) {
      if (this.samplesAvailable > 0) {
        const rIdx = this.ringRead;
        for (let c = 0; c < numOutCh; c++) {
          const srcRing = this.outRing[Math.min(c, numSrcCh - 1)];
          output[c][i] = srcRing[rIdx];
          srcRing[rIdx] = 0;
        }
        this.ringRead = (this.ringRead + 1) % this.ringCap;
        this.samplesAvailable--;
      } else {
        for (let c = 0; c < numOutCh; c++) output[c][i] = 0;
      }
    }

    return !(this.finished && this.samplesAvailable === 0);
  }
}

class EnergyTapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.accSq = 0;
    this.count = 0;
    this.blockSize = 512;
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0) {
      const ch = input[0];
      for (let i = 0; i < ch.length; i++) {
        this.accSq += ch[i] * ch[i];
        this.count++;
        if (this.count >= this.blockSize) {
          const rms = Math.sqrt(this.accSq / this.count);
          this.port.postMessage({ rms, time: currentTime });
          this.accSq = 0;
          this.count = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("wsola-time-stretch", WsolaTimeStretchProcessor);
registerProcessor("energy-tap", EnergyTapProcessor);
`;

const registeredContexts = new WeakSet<BaseAudioContext>();

export async function ensureWorkletsRegistered(
  ctx: BaseAudioContext
): Promise<void> {
  if (registeredContexts.has(ctx)) return;
  const blob = new Blob([WORKLET_SOURCE], { type: "application/javascript" });
  const url = URL.createObjectURL(blob);
  try {
    await ctx.audioWorklet.addModule(url);
    registeredContexts.add(ctx);
  } finally {
    URL.revokeObjectURL(url);
  }
}
