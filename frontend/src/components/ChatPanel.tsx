import { ArrowRight, Mic, MoreHorizontal, Send, Square, Volume2, X } from 'lucide-react';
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
  onPttStart: () => void;
  onPttEnd: () => void;
}

const MODES: Array<{ id: InteractionMode; label: string; hint: string }> = [
  { id: 'text2text', label: 'Text', hint: 'Fast text replies' },
  { id: 'text2speech', label: 'Text to Voice', hint: 'Type, Aria speaks' },
  { id: 'speech2speech', label: 'Voice', hint: 'Hands-free VAD or Push-to-Talk' },
];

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
  onPttStart,
  onPttEnd,
}: ChatPanelProps) {
  const [draft, setDraft] = useState('');
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const busy = activeTurnId !== null;
  const hasStreamingAssistant = messages.some(
    (m) => m.role === 'assistant' && m.status === 'streaming'
  );
  const showThinkingBubble = busy && !hasStreamingAssistant;

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, showThinkingBubble]);
  const currentModeDisabled = isModeDisabled(mode, statuses);
  const needsVoiceUnlock = (mode === 'text2speech' || mode === 'speech2speech') && !audioUnlocked;
  const canSend =
    connected && !busy && !currentModeDisabled && mode !== 'speech2speech' && draft.trim().length > 0;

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
      {/* Mode selector */}
      <div className="border-b border-white/10 px-4 py-2.5">
        <div
          className="grid grid-cols-3 gap-1 rounded-xl border border-white/10 bg-zinc-950/35 p-1 backdrop-blur-md"
          role="group"
          aria-label="Interaction mode"
        >
          {MODES.map((m) => {
            const disabled = isModeDisabled(m.id, statuses);
            const selected = mode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                disabled={disabled}
                aria-pressed={selected}
                title={
                  disabled
                    ? `${m.label} unavailable (component error)`
                    : m.id === 'text2speech'
                      ? `Type, ${companionName} speaks`
                      : m.hint
                }
                onClick={() => {
                  if ((m.id === 'text2speech' || m.id === 'speech2speech') && !audioUnlocked) {
                    onUnlockAudio();
                  }
                  onModeChange(m.id);
                }}
                className={`inline-flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[13px] font-medium transition ${
                  selected
                    ? 'bg-[var(--accent-solid-85)] text-white shadow-sm'
                    : 'text-zinc-300/85 hover:bg-white/[0.08] hover:text-white'
                } disabled:cursor-not-allowed disabled:opacity-40`}
              >
                {m.id === 'text2speech' ? (
                  <>
                    <span>Text</span>
                    <ArrowRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Voice</span>
                  </>
                ) : (
                  m.label
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* AudioContext unlock prompt */}
      {needsVoiceUnlock && (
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
      )}

      {/* Error banner */}
      {errorBanner && (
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
      )}

      {/* Messages */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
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
            const prevDayKey =
              idx > 0 && messages[idx - 1].createdAt
                ? getDayKey(messages[idx - 1].createdAt as number)
                : null;
            const currentDayKey = msg.createdAt ? getDayKey(msg.createdAt) : null;
            const showDayDivider =
              currentDayKey !== null && (idx === 0 || currentDayKey !== prevDayKey);

            return (
              <div key={msg.id} className="space-y-3">
                {showDayDivider && msg.createdAt !== undefined && (
                  <div className="flex items-center justify-center py-1" aria-label={formatDayLabel(msg.createdAt)}>
                    <span className="rounded-full border border-white/10 bg-white/[0.05] px-2.5 py-0.5 text-xs font-medium text-zinc-400 backdrop-blur-md">
                      {formatDayLabel(msg.createdAt)}
                    </span>
                  </div>
                )}
                <div
                  className={`group flex items-end gap-2 ${isUser ? 'flex-row-reverse' : 'flex-row'}`}
                >
                  <div
                    className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-[13.5px] leading-relaxed backdrop-blur-md transition-colors duration-500 ${
                      isUser
                        ? 'bg-[var(--accent-solid-85)] text-white shadow-sm'
                        : 'border border-white/10 bg-zinc-950/40 text-zinc-100'
                    }`}
                  >
                    <p className="whitespace-pre-wrap break-words">
                      {msg.content ||
                        (msg.status === 'streaming' ? (
                          <MoreHorizontal
                            className="h-4 w-4 animate-pulse text-zinc-300"
                            aria-label="Thinking"
                          />
                        ) : (
                          ''
                        ))}
                    </p>
                    {msg.status === 'cancelled' && (
                      <p className="mt-1 text-[10px] font-medium uppercase tracking-wide text-amber-400/90">
                        Interrupted
                      </p>
                    )}
                  </div>
                  {msg.createdAt !== undefined && (
                    <time
                      dateTime={new Date(msg.createdAt).toISOString()}
                      className="shrink-0 pb-1 text-[10px] text-zinc-500 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
                    >
                      {formatMessageTime(msg.createdAt)}
                    </time>
                  )}
                </div>
              </div>
            );
          })
        )}
        {showThinkingBubble && (
          <div className="flex flex-row items-end gap-2" role="status" aria-live="polite">
            <div className="inline-flex items-center gap-2 rounded-2xl border border-white/10 bg-zinc-950/40 px-3.5 py-2.5 text-xs text-zinc-300 backdrop-blur-md">
              <MoreHorizontal className="h-4 w-4 animate-pulse text-zinc-300" aria-hidden="true" />
              <span>{companionName} is thinking…</span>
            </div>
          </div>
        )}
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
              <span className="text-xs text-zinc-400">
                {voiceInputMode === 'vad'
                  ? 'Headphones required'
                  : 'Hold Spacebar (no headphones)'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              {voiceInputMode === 'vad' ? (
                <div className="flex h-[44px] flex-1 items-center gap-2.5 rounded-xl border border-white/10 bg-zinc-950/35 px-3.5 text-xs text-zinc-200 backdrop-blur-md">
                  <span
                    className={`h-2 w-2 rounded-full ${
                      vadActive ? 'bg-emerald-400 animate-pulse' : 'bg-zinc-500'
                    }`}
                    aria-hidden="true"
                  />
                  <span>
                    {!audioUnlocked
                      ? 'Enable voice above to start listening'
                      : vadActive
                        ? `Listening hands-free — speak naturally to ${companionName}`
                        : 'Starting microphone VAD...'}
                  </span>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={!connected || currentModeDisabled || !audioUnlocked}
                  onPointerDown={onPttStart}
                  onPointerUp={onPttEnd}
                  onPointerLeave={onPttEnd}
                  className={`inline-flex h-[44px] flex-1 select-none items-center justify-center gap-2 rounded-xl border text-[13px] font-medium transition ${
                    pttRecording
                      ? 'border-[var(--accent-border)] bg-[var(--accent)] text-white shadow-sm'
                      : 'border-white/12 bg-white/[0.05] text-zinc-100 hover:bg-white/[0.1]'
                  } disabled:cursor-not-allowed disabled:opacity-40`}
                >
                  <Mic className={`h-3.5 w-3.5 shrink-0 ${pttRecording ? 'animate-pulse' : ''}`} aria-hidden="true" />
                  <span>
                    {pttRecording ? 'Recording… release to send' : 'Hold Spacebar or press here to talk'}
                  </span>
                </button>
              )}

              {busy && (
                <button
                  type="button"
                  onClick={onCancel}
                  className="inline-flex h-[44px] shrink-0 items-center gap-1.5 rounded-xl bg-rose-600 px-4 text-sm font-medium text-white hover:bg-rose-500"
                >
                  <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                  <span>Stop</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex items-stretch gap-2">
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
              className="h-[44px] flex-1 resize-none rounded-xl border border-white/12 bg-white/[0.05] px-3.5 py-[11px] text-[13.5px] leading-5 text-zinc-100 placeholder:text-zinc-400/80 backdrop-blur-md transition-colors focus:border-[var(--accent-border)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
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
              <button
                type="submit"
                disabled={!canSend}
                className="inline-flex h-[44px] shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-[13.5px] font-medium text-white transition hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Send</span>
              </button>
            )}
          </div>
        )}
      </form>
    </div>
  );
}
