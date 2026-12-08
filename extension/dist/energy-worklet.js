"use strict";
(() => {
  // extension/src/energy-worklet.ts
  var EnergyTapProcessor = class extends AudioWorkletProcessor {
    accSq = 0;
    count = 0;
    blockSize = 512;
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
  };
  registerProcessor("energy-tap", EnergyTapProcessor);
})();
