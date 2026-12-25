import { Check, Copy, Keyboard, Mic, Send, Square, Volume2, VolumeX, X } from 'lucide-react';
import { FormEvent, useEffect, useRef, useState } from 'react';
import type { InteractionMode } from '../types/ws';
import type { ComponentStatuses } from './StatusBadges';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status?: 'streaming' | 'completed' | 'cancelled';
  emotion?: string;
  isGreeting?: boolean;
  createdAt?: number;
}

function getDayKey(tsMs: number): string {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDayLabel(tsMs: number): string {
  const d = new Date(tsMs);
  const now = new Date();
  const todayKey = getDayKey(now.getTime());
  const msgKey = getDayKey(tsMs);
  if (msgKey === todayKey) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (msgKey === getDayKey(yesterday.getTime())) return 'Yesterday';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatMessageTime(tsMs: number): string {
  return new Date(tsMs).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

interface ChatPanelProps {
  companionName?: string;
  mode: InteractionMode;
  onModeChange: (mode: InteractionMode) => void;
  statuses: ComponentStatuses;
  connected: boolean;
  messages: ChatMessage[];
  activeTurnId: number | null;
  errorBanner: string | null;
  onDismissError: () => void;
  onSendText: (text: string) => void;
  onCancel: () => void;
  audioUnlocked: boolean;
  onUnlockAudio: () => void;
  voiceInputMode: 'vad' | 'ptt';
  onVoiceInputModeChange: (next: 'vad' | 'ptt') => void;
  vadActive: boolean;
  pttRecording: boolean;
  micLevel?: number;
  onPttStart: () => void;
  onPttEnd: () => void;
}

const METER_WEIGHTS = [0.55, 0.85, 1, 0.78, 0.5] as const;

function MicLevelMeter({
  level,
  active,
  barClassName = 'bg-emerald-400',
}: {
  level: number;
  active: boolean;
  barClassName?: string;
}) {
  const clamped = active ? Math.max(0, Math.min(1, level)) : 0;
  return (
    <span
      className="inline-flex h-4 shrink-0 items-center gap-[3px]"
      role="meter"
      aria-label="Microphone input level"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped * 100)}
    >
      {METER_WEIGHTS.map((weight, idx) => {
        const heightPct = active ? Math.max(20, Math.round(clamped * weight * 100)) : 20;
        return (
          <span
            key={idx}
            className={`w-[3px] rounded-full transition-[height,opacity] duration-75 ${barClassName} ${
              active ? 'opacity-95' : 'opacity-30'
            }`}
            style={{ height: `${heightPct}%` }}
            aria-hidden="true"
          />
        );
      })}
    </span>
  );
}

function TypingDots() {
  return (
    <span className="inline-flex items-center gap-1 py-0.5" aria-hidden="true">
      <span className="typing-dot h-1.5 w-1.5 rounded-full bg-zinc-300" />
      <span className="typing-dot h-1.5 w-1.5 rounded-full bg-zinc-300" />
      <span className="typing-dot h-1.5 w-1.5 rounded-full bg-zinc-300" />
    </span>
  );
}

function isModeDisabled(mode: InteractionMode, statuses: ComponentStatuses): boolean {
  if (statuses.ollama === 'error') return true;
  if (mode === 'text2speech') return statuses.tts === 'error';
  if (mode === 'speech2speech') return statuses.tts === 'error' || statuses.stt === 'error';
  return false;
}

export function ChatPanel({
  companionName = 'Aria',
  mode,
  onModeChange,
  statuses,
  connected,
  messages,
  activeTurnId,
  errorBanner,
  onDismissError,
  onSendText,
  onCancel,
  audioUnlocked,
  onUnlockAudio,
  voiceInputMode,
  onVoiceInputModeChange,
  vadActive,
  pttRecording,
  micLevel = 0,
  onPttStart,
  onPttEnd,
}: ChatPanelProps) {
  const [draft, setDraft] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const busy = activeTurnId !== null;
  const hasStreamingAssistant = messages.some(
    (m) => m.role === 'assistant' && m.status === 'streaming',
  );
  const showThinkingBubble = busy && !hasStreamingAssistant;

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, showThinkingBubble]);

  // Auto-grow composer textarea smoothly up to 140px.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [draft, mode]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = (id: string, text: string) => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(id);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId((curr) => (curr === id ? null : curr));
        copyTimerRef.current = null;
      }, 1500);
    });
  };
  const currentModeDisabled = isModeDisabled(mode, statuses);
  const voiceRepliesEnabled = mode === 'text2speech';
  const ttsDisabled = isModeDisabled('text2speech', statuses);
  const liveVoiceDisabled = isModeDisabled('speech2speech', statuses);
  const needsVoiceUnlock = (mode === 'text2speech' || mode === 'speech2speech') && !audioUnlocked;
  const canSend =
    connected &&
    !busy &&
    !currentModeDisabled &&
    mode !== 'speech2speech' &&
    draft.trim().length > 0;

  const handleToggleSpeaker = () => {
    if (ttsDisabled) return;
    if (!voiceRepliesEnabled) {
      if (!audioUnlocked) onUnlockAudio();
      onModeChange('text2speech');
    } else {
      onModeChange('text2text');
    }
  };

  const handleEnterVoiceMode = () => {
    if (liveVoiceDisabled) return;
    if (!audioUnlocked) onUnlockAudio();
    onModeChange('speech2speech');
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSend) return;
    if (mode === 'text2speech' && !audioUnlocked) {
      onUnlockAudio();
    }
    const text = draft.trim();
    setDraft('');
    onSendText(text);
    inputRef.current?.focus();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* AudioContext unlock prompt */}
      {needsVoiceUnlock ? (
        <div className="mx-4 mt-3 flex items-center justify-between gap-3 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-xs text-[var(--accent-text)]">
          <span>Click to enable voice playback.</span>
          <button
            type="button"
            onClick={onUnlockAudio}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-white transition hover:bg-[var(--accent-hover)]"
          >
            <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Enable Voice</span>
          </button>
        </div>
      ) : null}

      {/* Error banner */}
      {errorBanner ? (
        <div
          role="alert"
          className="mx-4 mt-3 flex items-start justify-between gap-3 rounded-lg border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-xs text-rose-200"
        >
          <span>{errorBanner}</span>
          <button
            type="button"
            onClick={onDismissError}
            className="shrink-0 rounded p-0.5 text-rose-300 hover:bg-rose-900/50 hover:text-white"
            aria-label="Dismiss error"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {/* Messages */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <div className="max-w-xs rounded-2xl border border-white/10 bg-white/[0.04] p-5 backdrop-blur-md">
              <p className="text-[15px] font-semibold text-zinc-100">Meet {companionName}</p>
              <p className="mt-1.5 text-[13.5px] leading-relaxed text-zinc-300/85">
                Your local-first companion running right on this Mac. Send a message below to start
                chatting, or open Settings to manage preferences and saved memories.
              </p>
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => {
            const isUser = msg.role === 'user';
            const prevMsg = idx > 0 ? messages[idx - 1] : null;
            const nextMsg = idx < messages.length - 1 ? messages[idx + 1] : null;

            const prevDayKey = prevMsg?.createdAt ? getDayKey(prevMsg.createdAt) : null;
            const currentDayKey = msg.createdAt ? getDayKey(msg.createdAt) : null;
            const nextDayKey = nextMsg?.createdAt ? getDayKey(nextMsg.createdAt) : null;

            const showDayDivider =
              currentDayKey !== null && (idx === 0 || currentDayKey !== prevDayKey);
            const nextHasDayDivider = nextDayKey !== null && currentDayKey !== nextDayKey;

            const sameAsPrev = prevMsg !== null && !showDayDivider && prevMsg.role === msg.role;
            const sameAsNext = nextMsg !== null && !nextHasDayDivider && nextMsg.role === msg.role;

            const bubbleRadius = isUser
              ? `rounded-2xl ${sameAsPrev ? 'rounded-tr-md' : ''} ${sameAsNext ? 'rounded-br-md' : 'rounded-br-sm'}`
              : `rounded-2xl ${sameAsPrev ? 'rounded-tl-md' : ''} ${sameAsNext ? 'rounded-bl-md' : 'rounded-bl-sm'}`;

            const canCopy = msg.content.trim().length > 0;
            const isCopied = copiedId === msg.id;

            return (
              <div key={msg.id} className={idx === 0 ? '' : sameAsPrev ? 'mt-1' : 'mt-3'}>
                {showDayDivider && msg.createdAt !== undefined ? (
                  <div
                    className="flex items-center justify-center py-2.5"
                    aria-label={formatDayLabel(msg.createdAt)}
                  >
                    <span className="rounded-full border border-white/10 bg-white/[0.05] px-2.5 py-0.5 text-xs font-medium text-zinc-400 backdrop-blur-md">
                      {formatDayLabel(msg.createdAt)}
                    </span>
                  </div>
                ) : null}
                <div
                  className={`group flex items-end gap-1.5 ${isUser ? 'flex-row-reverse' : 'flex-row'}`}
                >
                  <div
                    className={`max-w-[85%] px-3.5 py-2.5 text-[13.5px] leading-relaxed backdrop-blur-md transition-colors duration-500 ${bubbleRadius} ${
                      isUser
                        ? 'bg-[var(--accent-solid-85)] text-white shadow-sm'
                        : 'border border-white/10 bg-zinc-950/40 text-zinc-100'
                    }`}
                  >
                    <p className="break-words whitespace-pre-wrap">
                      {msg.content ||
                        (msg.status === 'streaming' ? (
                          <span aria-label="Thinking">
                            <TypingDots />
                          </span>
                        ) : (
                          ''
                        ))}
                    </p>
                    {msg.status === 'cancelled' && (
                      <p className="mt-1 text-[11px] font-medium tracking-wide text-amber-400/90 uppercase">
                        Interrupted
                      </p>
                    )}
                  </div>
                  <div
                    className={`flex shrink-0 items-center gap-1 pb-1 opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100 ${
                      isUser ? 'flex-row-reverse' : 'flex-row'
                    }`}
                  >
                    {canCopy ? (
                      <button
                        type="button"
                        onClick={() => handleCopy(msg.id, msg.content)}
                        aria-label={isCopied ? 'Copied message' : 'Copy message'}
                        title={isCopied ? 'Copied' : 'Copy'}
                        className="rounded-md p-1 text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100"
                      >
                        {isCopied ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                      </button>
                    ) : null}
                    {msg.createdAt !== undefined && (
                      <time
                        dateTime={new Date(msg.createdAt).toISOString()}
                        className="text-[11px] text-zinc-400"
                      >
                        {formatMessageTime(msg.createdAt)}
                      </time>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
        {showThinkingBubble ? (
          <div className="mt-3 flex flex-row items-end gap-2" role="status" aria-live="polite">
            <div className="inline-flex items-center gap-2 rounded-2xl rounded-bl-sm border border-white/10 bg-zinc-950/40 px-3.5 py-2.5 text-xs text-zinc-300 backdrop-blur-md">
              <TypingDots />
              <span>{companionName} is thinking…</span>
            </div>
          </div>
        ) : null}
        <div ref={listEndRef} />
      </div>

      {/* Composer */}
      <form onSubmit={handleSubmit} className="border-t border-white/10 p-3">
        {mode === 'speech2speech' ? (
          <div className="space-y-2">
            {/* VAD vs Push-to-Talk toggle */}
            <div className="flex items-center justify-between gap-2 text-xs">
              <div
                className="inline-flex rounded-lg border border-white/10 bg-zinc-950/35 p-0.5 backdrop-blur-md"
                role="group"
                aria-label="Voice input mode"
              >
                <button
                  type="button"
                  aria-pressed={voiceInputMode === 'vad'}
                  onClick={() => onVoiceInputModeChange('vad')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                    voiceInputMode === 'vad'
                      ? 'bg-white/14 text-white'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Hands-Free
                </button>
                <button
                  type="button"
                  aria-pressed={voiceInputMode === 'ptt'}
                  onClick={() => onVoiceInputModeChange('ptt')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                    voiceInputMode === 'ptt'
                      ? 'bg-white/14 text-white'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Push-to-Talk
                </button>
              </div>
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-xs text-zinc-400">
                  {voiceInputMode === 'vad' ? 'Headphones required' : 'Hold Spacebar'}
                </span>
                <button
                  type="button"
                  onClick={() => onModeChange('text2text')}
                  aria-label="Switch to text mode"
                  title="Switch to text mode"
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
                >
                  <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="flex min-w-0 items-center gap-2">
              {voiceInputMode === 'vad' ? (
                <div className="flex h-[44px] min-w-0 flex-1 items-center gap-2.5 overflow-hidden rounded-xl border border-white/10 bg-white/[0.04] px-3.5 text-xs text-zinc-200 backdrop-blur-md">
                  <span
                    className="relative flex h-2.5 w-2.5 shrink-0 items-center justify-center"
                    aria-hidden="true"
                  >
                    {vadActive ? (
                      <span
                        className="absolute inset-0 rounded-full bg-emerald-400/45 transition-transform duration-75"
                        style={{ transform: `scale(${1 + micLevel * 1.45})` }}
                      />
                    ) : null}
                    <span
                      className={`relative h-2 w-2 rounded-full ${
                        vadActive ? 'bg-emerald-400' : 'bg-zinc-500'
                      }`}
                    />
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {!audioUnlocked
                      ? 'Enable voice above to start listening'
                      : vadActive
                        ? `Listening hands-free — speak naturally to ${companionName}`
                        : 'Starting microphone VAD...'}
                  </span>
                  <MicLevelMeter
                    level={micLevel}
                    active={vadActive}
                    barClassName="bg-emerald-400"
                  />
                </div>
              ) : (
                <button
                  type="button"
                  disabled={!connected || currentModeDisabled || !audioUnlocked}
                  onPointerDown={onPttStart}
                  onPointerUp={onPttEnd}
                  onPointerLeave={onPttEnd}
                  className={`inline-flex h-[44px] min-w-0 flex-1 items-center justify-center gap-2 overflow-hidden rounded-xl border px-3 text-[13px] font-medium transition select-none ${
                    pttRecording
                      ? 'border-[var(--accent-border)] bg-[var(--accent)] text-white shadow-sm'
                      : 'border-white/12 bg-white/[0.05] text-zinc-100 hover:bg-white/[0.1]'
                  } disabled:cursor-not-allowed disabled:opacity-40`}
                >
                  <Mic
                    className={`h-3.5 w-3.5 shrink-0 ${pttRecording ? 'animate-pulse' : ''}`}
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    {pttRecording
                      ? 'Recording… release to send'
                      : 'Hold Spacebar or press here to talk'}
                  </span>
                  {pttRecording ? (
                    <MicLevelMeter level={micLevel} active barClassName="bg-white" />
                  ) : null}
                </button>
              )}

              {busy ? (
                <button
                  type="button"
                  onClick={onCancel}
                  className="inline-flex h-[44px] shrink-0 items-center gap-1.5 rounded-xl bg-rose-600 px-4 text-sm font-medium text-white hover:bg-rose-500"
                >
                  <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                  <span>Stop</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="flex items-end gap-2">
            <button
              type="button"
              disabled={ttsDisabled}
              aria-pressed={voiceRepliesEnabled}
              onClick={handleToggleSpeaker}
              aria-label={
                voiceRepliesEnabled
                  ? `Mute ${companionName}'s voice replies`
                  : `Enable ${companionName}'s voice replies`
              }
              title={
                ttsDisabled
                  ? 'Voice replies unavailable (TTS error)'
                  : voiceRepliesEnabled
                    ? `${companionName} speaks replies (click to mute)`
                    : `Text only (click to let ${companionName} speak)`
              }
              className={`inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-xl border transition ${
                voiceRepliesEnabled
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-white/12 bg-white/[0.05] text-zinc-400 hover:bg-white/[0.1] hover:text-zinc-100'
              } disabled:cursor-not-allowed disabled:opacity-40`}
            >
              {voiceRepliesEnabled ? (
                <Volume2 className="h-4 w-4" aria-hidden="true" />
              ) : (
                <VolumeX className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
            <textarea
              ref={inputRef}
              rows={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (canSend) {
                    if (mode === 'text2speech' && !audioUnlocked) {
                      onUnlockAudio();
                    }
                    const text = draft.trim();
                    setDraft('');
                    onSendText(text);
                  }
                }
              }}
              placeholder={
                !connected
                  ? 'Connecting to server...'
                  : currentModeDisabled
                    ? 'Selected mode unavailable due to component error'
                    : `Message ${companionName}...`
              }
              disabled={!connected || currentModeDisabled}
              className="max-h-[140px] min-h-[44px] min-w-0 flex-1 resize-none overflow-y-auto rounded-xl border border-white/12 bg-white/[0.05] px-3.5 py-[11px] text-[13.5px] leading-5 text-zinc-100 backdrop-blur-md transition-colors placeholder:text-zinc-400/80 focus:border-[var(--accent-border)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            />
            {busy ? (
              <button
                type="button"
                onClick={onCancel}
                className="inline-flex h-[44px] shrink-0 items-center gap-1.5 rounded-xl bg-rose-600 px-4 text-sm font-medium text-white transition hover:bg-rose-500"
              >
                <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                <span>Stop</span>
              </button>
            ) : (
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={liveVoiceDisabled}
                  onClick={handleEnterVoiceMode}
                  aria-label="Switch to voice mode"
                  title={
                    liveVoiceDisabled
                      ? 'Voice mode unavailable (STT/TTS error)'
                      : `Talk to ${companionName} in Voice mode`
                  }
                  className="inline-flex h-[44px] w-[44px] items-center justify-center rounded-xl border border-white/12 bg-white/[0.05] text-zinc-300 transition hover:bg-white/[0.1] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Mic className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="submit"
                  disabled={!canSend}
                  aria-label="Send message"
                  className="inline-flex h-[44px] items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 text-[13.5px] font-medium text-white transition hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Send className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        )}
      </form>
    </div>
  );
}
