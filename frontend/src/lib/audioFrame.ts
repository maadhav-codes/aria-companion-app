export const MAGIC_UTTERANCE = 0xa1; // 16kHz mono s16le PCM (client -> server)
export const MAGIC_TTS_AUDIO = 0xa2; // 24kHz mono s16le PCM (server -> client)

export const UTTERANCE_SAMPLE_RATE = 16000;
export const TTS_SAMPLE_RATE = 24000;

export const AUDIO_FRAME_HEADER_SIZE = 13; // uint8 magic + 3 * uint32 LE

export interface DecodedAudioFrame {
  magic: number;
  turnId: number;
  seq: number;
  sampleRate: number;
  pcm: Int16Array;
}

export function encodeAudioFrame(
  magic: number,
  turnId: number,
  seq: number,
  sampleRate: number,
  pcm: Int16Array,
): ArrayBuffer {
  if (magic !== MAGIC_UTTERANCE && magic !== MAGIC_TTS_AUDIO) {
    throw new Error(`Invalid audio frame magic byte: 0x${magic.toString(16)}`);
  }
  const buffer = new ArrayBuffer(AUDIO_FRAME_HEADER_SIZE + pcm.byteLength);
  const view = new DataView(buffer);
  view.setUint8(0, magic);
  view.setUint32(1, turnId, true);
  view.setUint32(5, seq, true);
  view.setUint32(9, sampleRate, true);
  new Uint8Array(buffer, AUDIO_FRAME_HEADER_SIZE).set(
    new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength),
  );
  return buffer;
}

export function decodeAudioFrame(buffer: ArrayBuffer): DecodedAudioFrame {
  if (buffer.byteLength < AUDIO_FRAME_HEADER_SIZE) {
    throw new Error(
      `Binary audio frame too short: ${buffer.byteLength} bytes (min ${AUDIO_FRAME_HEADER_SIZE})`,
    );
  }
  const view = new DataView(buffer);
  const magic = view.getUint8(0);
  if (magic !== MAGIC_UTTERANCE && magic !== MAGIC_TTS_AUDIO) {
    throw new Error(`Unknown audio frame magic byte: 0x${magic.toString(16)}`);
  }
  const turnId = view.getUint32(1, true);
  const seq = view.getUint32(5, true);
  const sampleRate = view.getUint32(9, true);

  // Copy PCM bytes so Int16Array is always 2-byte aligned (header is 13 bytes).
  const pcmBytes = buffer.slice(AUDIO_FRAME_HEADER_SIZE);
  const pcm = new Int16Array(pcmBytes);

  return { magic, turnId, seq, sampleRate, pcm };
}

export function float32ToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

export function int16ToFloat32(samples: Int16Array): Float32Array {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = samples[i] / 0x8000;
  }
  return out;
}
