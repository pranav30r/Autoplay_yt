const SILENCE_THRESHOLD_48DB = Math.pow(10, -48 / 20); // ~0.003981

export class EnergyTape {
  private maxRms = 0;
  private quietDurationSec = 0;
  private silenceDurationSec = 0;
  private lastSampleTime = 0;
  private history: Array<{ time: number; rms: number }> = [];

  reset(): void {
    this.maxRms = 0;
    this.quietDurationSec = 0;
    this.silenceDurationSec = 0;
    this.lastSampleTime = 0;
    this.history = [];
  }

  push(rms: number, ctxTime: number): void {
    const dt =
      this.lastSampleTime > 0 ? Math.max(0, Math.min(0.2, ctxTime - this.lastSampleTime)) : 512 / 48000;
    this.lastSampleTime = ctxTime;

    if (rms > this.maxRms) this.maxRms = rms;

    if (this.maxRms > 0.01 && rms < this.maxRms * 0.35) {
      this.quietDurationSec += dt;
    } else {
      this.quietDurationSec = 0;
    }

    if (rms < SILENCE_THRESHOLD_48DB) {
      this.silenceDurationSec += dt;
    } else {
      this.silenceDurationSec = 0;
    }

    this.history.push({ time: ctxTime, rms });
    if (this.history.length > 1000) {
      this.history.shift();
    }
  }

  hasSound(threshold = SILENCE_THRESHOLD_48DB * 2): boolean {
    const latest = this.history[this.history.length - 1];
    return Boolean(latest && latest.rms > threshold);
  }

  isQuietOutro(currentTimeSec: number, durationSec: number): boolean {
    if (durationSec <= 0) return false;
    return currentTimeSec / durationSec >= 0.7 && this.quietDurationSec >= 2.5;
  }

  isTrailingSilence(currentTimeSec: number, durationSec: number): boolean {
    if (durationSec <= 0) return false;
    return currentTimeSec / durationSec >= 0.5 && this.silenceDurationSec >= 0.75;
  }

  /**
   * Estimates live BPM from recent RMS energy tape for Experimental overlap mode.
   */
  estimateLiveBpm(): { bpm: number; confidence: number } {
    if (this.history.length < 150) return { bpm: 120, confidence: 0 };
    const n = this.history.length;
    const dt =
      (this.history[n - 1].time - this.history[0].time) / Math.max(1, n - 1);
    if (dt <= 0) return { bpm: 120, confidence: 0 };

    const vals = new Float32Array(n);
    let mean = 0;
    for (let i = 0; i < n; i++) {
      const diff = i > 0 ? Math.max(0, this.history[i].rms - this.history[i - 1].rms) : 0;
      vals[i] = diff;
      mean += diff;
    }
    mean /= n;
    let energy0 = 0;
    for (let i = 0; i < n; i++) {
      vals[i] -= mean;
      energy0 += vals[i] * vals[i];
    }
    if (energy0 <= 1e-9) return { bpm: 120, confidence: 0 };

    const minLag = Math.max(2, Math.floor(60 / (180 * dt)));
    const maxLag = Math.min(n - 2, Math.ceil(60 / (70 * dt)));
    let bestLag = minLag;
    let bestNorm = -Infinity;

    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0;
      const limit = n - lag;
      for (let i = 0; i < limit; i++) {
        sum += vals[i] * vals[i + lag];
      }
      const norm = sum / ((energy0 * limit) / n);
      if (norm > bestNorm) {
        bestNorm = norm;
        bestLag = lag;
      }
    }

    let bpm = 60 / (bestLag * dt);
    while (bpm < 80) bpm *= 2;
    while (bpm > 160) bpm /= 2;
    return { bpm: Number(bpm.toFixed(1)), confidence: Math.max(0, Math.min(1, bestNorm)) };
  }
}
