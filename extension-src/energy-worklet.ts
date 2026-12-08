// Compiled standalone for chrome.runtime.getURL("dist/energy-worklet.js")
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>
  ): boolean;
}
declare function registerProcessor(
  name: string,
  processorCtor: new () => AudioWorkletProcessor
): void;
declare const currentTime: number;

class EnergyTapProcessor extends AudioWorkletProcessor {
  private accSq = 0;
  private count = 0;
  private readonly blockSize = 512;

  process(inputs: Float32Array[][]): boolean {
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

registerProcessor("energy-tap", EnergyTapProcessor);
