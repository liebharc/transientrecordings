// Recordings captured via getUserMedia/MediaRecorder come out boxy and
// inconsistently loud even with AGC/noise-suppression disabled at capture.
// This runs a static corrective pass on the take once recording stops, so it
// never adds latency to the live pitch detection driving the tuner.
export async function polishRecordingForPlayback(blob: Blob): Promise<Blob> {
  try {
    const arrayBuffer = await blob.arrayBuffer();
    const decodeCtx = new AudioContext();
    const decoded = await decodeCtx.decodeAudioData(arrayBuffer);
    await decodeCtx.close();

    const offlineCtx = new OfflineAudioContext(
      decoded.numberOfChannels,
      decoded.length,
      decoded.sampleRate,
    );
    const source = offlineCtx.createBufferSource();
    source.buffer = decoded;

    const rumbleCut = offlineCtx.createBiquadFilter();
    rumbleCut.type = "highpass";
    rumbleCut.frequency.value = 80;

    const boxyCut = offlineCtx.createBiquadFilter();
    boxyCut.type = "peaking";
    boxyCut.frequency.value = 300;
    boxyCut.Q.value = 1;
    boxyCut.gain.value = -3;

    const airBoost = offlineCtx.createBiquadFilter();
    airBoost.type = "highshelf";
    airBoost.frequency.value = 9000;
    airBoost.gain.value = 2.5;

    const glueComp = offlineCtx.createDynamicsCompressor();
    glueComp.threshold.value = -18;
    glueComp.knee.value = 12;
    glueComp.ratio.value = 3;
    glueComp.attack.value = 0.01;
    glueComp.release.value = 0.25;

    source.connect(rumbleCut);
    rumbleCut.connect(boxyCut);
    boxyCut.connect(airBoost);
    airBoost.connect(glueComp);
    glueComp.connect(offlineCtx.destination);
    source.start();

    const rendered = await offlineCtx.startRendering();
    normalizePeak(rendered, -1);
    return audioBufferToWav(rendered);
  } catch {
    return blob;
  }
}

// A ratio-20/attack-1ms DynamicsCompressorNode acting as a limiter still lets
// a hair of overshoot through on the fastest transients — this curve rounds
// that residual off instead of letting it hard-clip.
export function createSoftClipCurve(
  amount = 3,
  samples = 1024,
): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(new ArrayBuffer(samples * 4));
  const normalizer = Math.tanh(amount);
  for (let i = 0; i < samples; i++) {
    const x = (i / (samples - 1)) * 2 - 1;
    curve[i] = Math.tanh(amount * x) / normalizer;
  }
  return curve;
}

function normalizePeak(buffer: AudioBuffer, targetDb: number) {
  let peak = 0;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
  }
  if (peak === 0) return;
  const targetLinear = 10 ** (targetDb / 20);
  const gain = Math.min(targetLinear / peak, 4);
  if (gain === 1) return;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) data[i] *= gain;
  }
}

function audioBufferToWav(buffer: AudioBuffer): Blob {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const numFrames = buffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const arrayBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(arrayBuffer);

  const writeString = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bytesPerSample * 8, true);
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  const channelData: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) channelData.push(buffer.getChannelData(ch));

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, channelData[ch][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: "audio/wav" });
}
