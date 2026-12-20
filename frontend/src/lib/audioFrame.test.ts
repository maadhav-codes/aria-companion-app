import { describe, expect, it } from 'vitest';
import {
  AUDIO_FRAME_HEADER_SIZE,
  MAGIC_TTS_AUDIO,
  MAGIC_UTTERANCE,
  TTS_SAMPLE_RATE,
  UTTERANCE_SAMPLE_RATE,
  decodeAudioFrame,
  encodeAudioFrame,
  float32ToInt16,
  int16ToFloat32,
} from './audioFrame';

describe('audioFrame binary codec', () => {
  it('packs and unpacks a 13-byte header + s16le PCM', () => {
    const pcm = new Int16Array([0, 1, -1, 32767, -32768]);
    const buf = encodeAudioFrame(MAGIC_TTS_AUDIO, 42, 7, TTS_SAMPLE_RATE, pcm);
    expect(buf.byteLength).toBe(AUDIO_FRAME_HEADER_SIZE + pcm.byteLength);

    const decoded = decodeAudioFrame(buf);
    expect(decoded.magic).toBe(MAGIC_TTS_AUDIO);
    expect(decoded.turnId).toBe(42);
    expect(decoded.seq).toBe(7);
    expect(decoded.sampleRate).toBe(TTS_SAMPLE_RATE);
    expect(Array.from(decoded.pcm)).toEqual(Array.from(pcm));
  });

  it('supports utterance magic 0xA1 at 16kHz', () => {
    const pcm = float32ToInt16(new Float32Array([0, 0.5, -0.5, 1, -1]));
    const buf = encodeAudioFrame(MAGIC_UTTERANCE, 1, 0, UTTERANCE_SAMPLE_RATE, pcm);
    const decoded = decodeAudioFrame(buf);
    expect(decoded.magic).toBe(MAGIC_UTTERANCE);
    expect(decoded.sampleRate).toBe(UTTERANCE_SAMPLE_RATE);

    const f32 = int16ToFloat32(decoded.pcm);
    expect(f32[0]).toBeCloseTo(0, 4);
    expect(f32[1]).toBeCloseTo(0.5, 3);
    expect(f32[2]).toBeCloseTo(-0.5, 3);
  });

  it('rejects short buffers and unknown magic bytes', () => {
    expect(() => decodeAudioFrame(new ArrayBuffer(5))).toThrow();
    const bad = new ArrayBuffer(13);
    new DataView(bad).setUint8(0, 0x99);
    expect(() => decodeAudioFrame(bad)).toThrow();
  });
});
