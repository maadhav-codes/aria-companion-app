import {
  AUDIO_FRAME_HEADER_SIZE,
  DecodedAudioFrame,
  MAGIC_TTS_AUDIO,
  decodeAudioFrame,
} from './audioFrame';
import { ClientMessage, ServerMessage } from '../types/ws';

export const PROTOCOL_VERSION = 1;
export const BACKOFF_INITIAL_MS = 500;
export const BACKOFF_MAX_MS = 5000;

export type ConnectionState = 'connecting' | 'open' | 'closed';

export interface WsClientOptions {
  url?: string;
  sessionId?: string;
  onMessage?: (msg: ServerMessage) => void;
  onAudioFrame?: (frame: DecodedAudioFrame) => void;
  onConnectionChange?: (state: ConnectionState) => void;
  onSuperseded?: () => void;
  onProtocolMismatch?: (version: number) => void;
  WebSocketImpl?: typeof WebSocket;
  randomUuid?: () => string;
}

export function nextBackoffDelay(attempt: number): number {
  const safeAttempt = Math.max(0, attempt);
  return Math.min(BACKOFF_MAX_MS, BACKOFF_INITIAL_MS * Math.pow(2, safeAttempt));
}

function defaultWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

function generateSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sess-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * Single-session WebSocket client matching Doc 06.
 * - Generates one UUID sessionId per page load and keeps it across reconnects.
 * - Sends `hello` immediately on every socket open.
 * - Reconnects with exponential backoff (0.5s -> 5s cap).
 * - Filters stale turn-scoped JSON messages and binary 0xA2 frames.
 */
export class AriaWsClient {
  public readonly sessionId: string;
  private readonly url: string;
  private readonly WebSocketImpl: typeof WebSocket;
  private readonly onMessage?: (msg: ServerMessage) => void;
  private readonly onAudioFrame?: (frame: DecodedAudioFrame) => void;
  private readonly onConnectionChange?: (state: ConnectionState) => void;
  private readonly onSuperseded?: () => void;
  private readonly onProtocolMismatch?: (version: number) => void;

  private ws: WebSocket | null = null;
  private activeTurnId: number | null = null;
  private nextClientTurnId = 1;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private manuallyClosed = false;
  private state: ConnectionState = 'closed';

  constructor(options: WsClientOptions = {}) {
    this.url = options.url ?? defaultWsUrl();
    this.sessionId =
      options.sessionId ?? (options.randomUuid ? options.randomUuid() : generateSessionId());
    this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
    this.onMessage = options.onMessage;
    this.onAudioFrame = options.onAudioFrame;
    this.onConnectionChange = options.onConnectionChange;
    this.onSuperseded = options.onSuperseded;
    this.onProtocolMismatch = options.onProtocolMismatch;
  }

  public get connectionState(): ConnectionState {
    return this.state;
  }

  public get currentTurnId(): number | null {
    return this.activeTurnId;
  }

  public setActiveTurn(turnId: number | null): void {
    this.activeTurnId = turnId;
  }

  public allocateTurnId(): number {
    const id = this.nextClientTurnId++;
    this.activeTurnId = id;
    return id;
  }

  public connect(): void {
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.manuallyClosed = false;
    this.clearReconnectTimer();
    this.setState('connecting');

    const socket = new this.WebSocketImpl(this.url);
    socket.binaryType = 'arraybuffer';
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.reconnectAttempt = 0;
      this.setState('open');
      this.sendJson({ type: 'hello', sessionId: this.sessionId });
    };

    socket.onmessage = (event: MessageEvent) => {
      if (this.ws !== socket) return;
      if (event.data instanceof ArrayBuffer) {
        this.handleBinary(event.data);
      } else if (typeof event.data === 'string') {
        this.handleText(event.data);
      }
    };

    socket.onclose = (event: CloseEvent) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.setState('closed');
      if (event?.reason === 'superseded') {
        // Another tab took over the single session; stop reconnecting to avoid ping-pong loop.
        this.manuallyClosed = true;
        this.onSuperseded?.();
        return;
      }
      if (!this.manuallyClosed) {
        this.scheduleReconnect();
      }
    };

    socket.onerror = () => {
      // onclose handles state transition and reconnect backoff.
    };
  }

  public disconnect(): void {
    this.manuallyClosed = true;
    this.clearReconnectTimer();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close(1000, 'client_disconnect');
    }
    this.setState('closed');
  }

  public sendJson(msg: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  public sendBinary(frame: ArrayBuffer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(frame);
    return true;
  }

  public sendTextInput(text: string, mode: 'text2text' | 'text2speech'): number | null {
    const turnId = this.allocateTurnId();
    const ok = this.sendJson({
      type: 'text_input',
      sessionId: this.sessionId,
      turnId,
      text,
      mode,
    });
    if (!ok) {
      this.activeTurnId = null;
      return null;
    }
    return turnId;
  }

  public sendCancel(turnId?: number): boolean {
    const target = turnId ?? this.activeTurnId;
    if (target === null) return false;
    const sent = this.sendJson({
      type: 'cancel',
      sessionId: this.sessionId,
      turnId: target,
    });
    if (target === this.activeTurnId) {
      this.activeTurnId = null;
    }
    return sent;
  }

  public sendAudioAck(turnId: number, seq: number): boolean {
    return this.sendJson({
      type: 'audio_ack',
      sessionId: this.sessionId,
      turnId,
      seq,
    });
  }

  public sendProactiveRequest(mode: 'text2text' | 'text2speech'): boolean {
    return this.sendJson({
      type: 'proactive_request',
      sessionId: this.sessionId,
      mode,
    });
  }

  private setState(next: ConnectionState): void {
    if (this.state !== next) {
      this.state = next;
      this.onConnectionChange?.(next);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    const delay = nextBackoffDelay(this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyClosed) {
        this.connect();
      }
    }, delay);
  }

  private handleText(raw: string): void {
    let parsed: ServerMessage;
    try {
      parsed = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) {
      return;
    }

    if (parsed.type === 'ping') {
      this.sendJson({ type: 'pong' });
      return;
    }

    if (parsed.type === 'status') {
      if (parsed.protocolVersion !== PROTOCOL_VERSION) {
        this.onProtocolMismatch?.(parsed.protocolVersion);
      }
      this.onMessage?.(parsed);
      return;
    }

    if (parsed.type === 'error') {
      if (
        parsed.turnId !== null &&
        this.activeTurnId !== null &&
        parsed.turnId !== this.activeTurnId
      ) {
        return;
      }
      this.onMessage?.(parsed);
      return;
    }

    // Turn-scoped messages: ignore mismatched sessionId or stale turnId
    if ('sessionId' in parsed && parsed.sessionId !== this.sessionId) {
      return;
    }

    // Allow server greeting on reserved turnId 0 when client is idle
    if ('turnId' in parsed) {
      if (parsed.turnId === 0 && this.activeTurnId === null && parsed.type !== 'done') {
        this.activeTurnId = 0;
      } else if (this.activeTurnId !== null && parsed.turnId !== this.activeTurnId) {
        return;
      } else if (this.activeTurnId === null && parsed.turnId !== 0) {
        // Stale message arriving after local cancel/completion
        return;
      }
    }

    if (parsed.type === 'done' && parsed.turnId === this.activeTurnId) {
      this.activeTurnId = null;
    }

    this.onMessage?.(parsed);
  }

  private handleBinary(buffer: ArrayBuffer): void {
    if (buffer.byteLength < AUDIO_FRAME_HEADER_SIZE) {
      return;
    }
    let frame: DecodedAudioFrame;
    try {
      frame = decodeAudioFrame(buffer);
    } catch {
      return;
    }
    if (frame.magic !== MAGIC_TTS_AUDIO) {
      return;
    }
    if (this.activeTurnId === null || frame.turnId !== this.activeTurnId) {
      return;
    }
    this.onAudioFrame?.(frame);
  }
}
