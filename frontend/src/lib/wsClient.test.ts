import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAGIC_TTS_AUDIO, TTS_SAMPLE_RATE, encodeAudioFrame } from './audioFrame';
import { AriaWsClient, BACKOFF_INITIAL_MS, BACKOFF_MAX_MS, nextBackoffDelay } from './wsClient';
import type { ServerMessage } from '../types/ws';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  public readyState = MockWebSocket.CONNECTING;
  public binaryType = 'blob';
  public sent: Array<string | ArrayBuffer> = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
  public onclose: ((ev?: { reason?: string }) => void) | null = null;
  public onerror: (() => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }

  receiveJson(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  receiveBinary(buf: ArrayBuffer) {
    this.onmessage?.({ data: buf });
  }

  close(reason = '') {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ reason });
  }
}

describe('AriaWsClient', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('computes exponential backoff capped at 5s', () => {
    expect(nextBackoffDelay(0)).toBe(BACKOFF_INITIAL_MS);
    expect(nextBackoffDelay(1)).toBe(1000);
    expect(nextBackoffDelay(2)).toBe(2000);
    expect(nextBackoffDelay(3)).toBe(4000);
    expect(nextBackoffDelay(4)).toBe(BACKOFF_MAX_MS);
    expect(nextBackoffDelay(10)).toBe(BACKOFF_MAX_MS);
  });

  it('sends hello on open and keeps same sessionId across reconnects', () => {
    const client = new AriaWsClient({
      url: 'ws://127.0.0.1:3000/ws',
      sessionId: 'fixed-session',
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });
    client.connect();
    const ws1 = MockWebSocket.instances[0];
    ws1.open();
    expect(JSON.parse(ws1.sent[0] as string)).toEqual({
      type: 'hello',
      sessionId: 'fixed-session',
    });

    // Drop socket -> reconnects after 500ms with same sessionId
    ws1.close();
    expect(MockWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(500);
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1];
    ws2.open();
    expect(JSON.parse(ws2.sent[0] as string)).toEqual({
      type: 'hello',
      sessionId: 'fixed-session',
    });

    // First drop after open resets backoff -> reconnects after 500ms
    ws2.close();
    vi.advanceTimersByTime(499);
    expect(MockWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(3);

    // Consecutive drop without opening -> backs off to 1000ms
    const ws3 = MockWebSocket.instances[2];
    ws3.close();
    vi.advanceTimersByTime(999);
    expect(MockWebSocket.instances).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(4);
    client.disconnect();
  });

  it('replies to ping, checks protocolVersion, and drops stale turnId frames', () => {
    const received: ServerMessage[] = [];
    const audioSeqs: number[] = [];
    const mismatches: number[] = [];

    const client = new AriaWsClient({
      url: 'ws://127.0.0.1:3000/ws',
      sessionId: 's1',
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      onMessage: (m) => received.push(m),
      onAudioFrame: (f) => audioSeqs.push(f.seq),
      onProtocolMismatch: (v) => mismatches.push(v),
    });
    client.connect();
    const ws = MockWebSocket.instances[0];
    ws.open();

    // Ping -> pong reply
    ws.receiveJson({ type: 'ping' });
    expect(JSON.parse(ws.sent[1] as string)).toEqual({ type: 'pong' });

    // Protocol mismatch triggers warning callback
    ws.receiveJson({
      type: 'status',
      protocolVersion: 99,
      ollama: 'ready',
      stt: 'ready',
      tts: 'ready',
    });
    expect(mismatches).toEqual([99]);

    // Start turn 1
    const tid = client.sendTextInput('Hi', 'text2speech');
    expect(tid).toBe(1);

    // Stale turnId=99 text_delta and binary frame are dropped
    ws.receiveJson({
      type: 'text_delta',
      sessionId: 's1',
      turnId: 99,
      text: 'stale',
    });
    ws.receiveBinary(
      encodeAudioFrame(MAGIC_TTS_AUDIO, 99, 0, TTS_SAMPLE_RATE, new Int16Array([1])),
    );

    // Active turnId=1 passes through
    ws.receiveJson({
      type: 'text_delta',
      sessionId: 's1',
      turnId: 1,
      text: 'fresh',
    });
    ws.receiveBinary(encodeAudioFrame(MAGIC_TTS_AUDIO, 1, 0, TTS_SAMPLE_RATE, new Int16Array([2])));

    // Greeting on turnId=0 accepted when idle
    ws.receiveJson({
      type: 'done',
      sessionId: 's1',
      turnId: 1,
      status: 'completed',
    });
    ws.receiveJson({
      type: 'text_delta',
      sessionId: 's1',
      turnId: 0,
      text: 'Welcome back!',
    });
    ws.receiveJson({
      type: 'done',
      sessionId: 's1',
      turnId: 0,
      status: 'completed',
    });

    expect(audioSeqs).toEqual([0]);
    const deltas = received.filter((m) => m.type === 'text_delta').map((m) => m.text);
    expect(deltas).toEqual(['fresh', 'Welcome back!']);
    client.disconnect();
  });

  it('stops auto-reconnecting when superseded by another tab', () => {
    const onSuperseded = vi.fn();
    const client = new AriaWsClient({
      url: 'ws://127.0.0.1:3000/ws',
      sessionId: 'tab-1',
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      onSuperseded,
    });
    client.connect();
    const ws = MockWebSocket.instances[0];
    ws.open();
    ws.close('superseded');
    vi.advanceTimersByTime(10000);
    expect(onSuperseded).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});
