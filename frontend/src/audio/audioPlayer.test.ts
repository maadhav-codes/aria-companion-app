import { describe, expect, it, vi } from 'vitest';
import { AudioPlayer, computeChunkStartTime } from './audioPlayer';
import { MAGIC_TTS_AUDIO, TTS_SAMPLE_RATE } from '../lib/audioFrame';

describe('AudioPlayer gapless scheduling', () => {
  it('computes gapless start times without drifting into the past', () => {
    expect(computeChunkStartTime(0, 1.5)).toBe(1.5);
    expect(computeChunkStartTime(2.2, 1.5)).toBe(2.2);
    expect(computeChunkStartTime(1.0, 2.0)).toBe(2.0);
  });

  it('schedules gaplessly, triggers clause emotion, acks on end, and stops cleanly', () => {
    const createdSources: Array<{
      buffer: { duration: number } | null;
      startedAt: number | null;
      stopped: boolean;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      start: (when?: number) => void;
      stop: (when?: number) => void;
      onended: (() => void) | null;
    }> = [];

    class FakeAudioContext {
      public state: AudioContextState = 'running';
      public currentTime = 10;
      public destination = {};
      public onstatechange: (() => void) | null = null;
      createAnalyser() {
        return { fftSize: 0, smoothingTimeConstant: 0, connect: vi.fn() };
      }
      createBuffer(_channels: number, length: number, sampleRate: number) {
        return { duration: length / sampleRate, copyToChannel: vi.fn() };
      }
      createBufferSource() {
        const src = {
          buffer: null as { duration: number } | null,
          startedAt: null as number | null,
          stopped: false,
          connect: vi.fn(),
          disconnect: vi.fn(),
          onended: null as (() => void) | null,
          start(when?: number) {
            src.startedAt = when ?? 0;
          },
          stop() {
            src.stopped = true;
          },
        };
        createdSources.push(src);
        return src;
      }
      resume() {
        this.state = 'running';
        return Promise.resolve();
      }
      close() {
        this.state = 'closed';
        return Promise.resolve();
      }
    }

    vi.stubGlobal('AudioContext', FakeAudioContext);
    const acks: Array<[number, number]> = [];
    const emotions: Array<[number, number, string]> = [];
    const empties: number[] = [];

    const player = new AudioPlayer({
      onAck: (t, s) => acks.push([t, s]),
      onClauseEmotion: (t, s, tag) => emotions.push([t, s, tag]),
      onQueueEmpty: (t) => empties.push(t),
    });

    player.beginTurn(1);
    player.setClauseEmotion(1, 0, 'happy');
    player.enqueueFrame({
      magic: MAGIC_TTS_AUDIO,
      turnId: 1,
      seq: 0,
      sampleRate: TTS_SAMPLE_RATE,
      pcm: new Int16Array(24000), // 1.0s
    });
    player.enqueueFrame({
      magic: MAGIC_TTS_AUDIO,
      turnId: 1,
      seq: 1,
      sampleRate: TTS_SAMPLE_RATE,
      pcm: new Int16Array(12000), // 0.5s
    });

    expect(createdSources).toHaveLength(2);
    expect(createdSources[0].startedAt).toBe(10);
    expect(createdSources[1].startedAt).toBe(11);
    expect(emotions).toEqual([[1, 0, 'happy']]);
    expect(player.isPlaying()).toBe(true);

    player.markAudioDone(1);
    createdSources[0].onended?.();
    expect(acks).toEqual([[1, 0]]);
    expect(empties).toEqual([]);

    createdSources[1].onended?.();
    expect(acks).toEqual([
      [1, 0],
      [1, 1],
    ]);
    expect(empties).toEqual([1]);
    expect(player.isPlaying()).toBe(false);

    // StopAll halts active nodes and suppresses stale acks
    player.beginTurn(2);
    player.enqueueFrame({
      magic: MAGIC_TTS_AUDIO,
      turnId: 2,
      seq: 0,
      sampleRate: TTS_SAMPLE_RATE,
      pcm: new Int16Array(24000),
    });
    player.stopAll();
    expect(createdSources[2].stopped).toBe(true);
    expect(player.isPlaying()).toBe(false);
    createdSources[2].onended?.();
    expect(acks).toHaveLength(2);

    player.destroy();
    vi.unstubAllGlobals();
  });
});
