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
}

interface ChatPanelProps {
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
}

const MODES: Array<{ id: InteractionMode; label: string; hint: string }> = [
  { id: 'text2text', label: 'Text', hint: 'Fast text replies' },
  { id: 'text2speech', label: 'Text → Voice', hint: 'Type, Aria speaks' },
  { id: 'speech2speech', label: 'Voice', hint: 'Hands-free (Phase 6)' },
];

function isModeDisabled(mode: InteractionMode, statuses: ComponentStatuses): boolean {
  if (statuses.ollama === 'error') return true;
  if (mode === 'text2speech') return statuses.tts === 'error';
  if (mode === 'speech2speech') return statuses.tts === 'error' || statuses.stt === 'error';
  return false;
}

export function ChatPanel({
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
}: ChatPanelProps) {
  const [draft, setDraft] = useState('');
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const busy = activeTurnId !== null;
  const currentModeDisabled = isModeDisabled(mode, statuses);
  const canSend =
    connected && !busy && !currentModeDisabled && mode !== 'speech2speech' && draft.trim().length > 0;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSend) return;
    const text = draft.trim();
    setDraft('');
    onSendText(text);
    inputRef.current?.focus();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Mode selector */}
      <div className="border-b border-zinc-800/80 px-4 py-2.5">
        <div
          className="grid grid-cols-3 gap-1.5 rounded-lg bg-zinc-900 p-1"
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
                title={disabled ? `${m.label} unavailable (component error)` : m.hint}
                onClick={() => onModeChange(m.id)}
                className={`rounded-md px-2 py-1.5 text-xs font-medium transition ${
                  selected
                    ? 'bg-indigo-500/90 text-white shadow-sm'
                    : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
                } disabled:cursor-not-allowed disabled:opacity-40`}
              >
                {m.label}
              </button>
            );
          })}
        </div>
      </div>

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
            className="shrink-0 text-rose-300 hover:text-white"
            aria-label="Dismiss error"
          >
            ✕
          </button>
        </div>
      )}

      {/* Messages */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <div className="max-w-xs rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5">
              <p className="text-sm font-medium text-zinc-100">Meet Aria</p>
              <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
                Your local-first companion running right on this Mac. Send a message below to start
                chatting, or open Facts to share a few things you want her to remember.
              </p>
            </div>
          </div>
        ) : (
          messages.map((msg) => {
            const isUser = msg.role === 'user';
            return (
              <div key={msg.id} className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ${
                    isUser
                      ? 'bg-indigo-600 text-white'
                      : 'border border-zinc-800 bg-zinc-900 text-zinc-100'
                  }`}
                >
                  {!isUser && (msg.emotion || msg.isGreeting) && (
                    <div className="mb-1 flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-zinc-400">
                      {msg.isGreeting && <span>greeting</span>}
                      {msg.emotion && (
                        <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-indigo-300">
                          {msg.emotion}
                        </span>
                      )}
                    </div>
                  )}
                  <p className="whitespace-pre-wrap break-words">
                    {msg.content || (msg.status === 'streaming' ? '…' : '')}
                  </p>
                  {msg.status === 'cancelled' && (
                    <p className="mt-1 text-[10px] font-medium uppercase tracking-wide text-amber-400/90">
                      Interrupted
                    </p>
                  )}
                </div>
              </div>
            );
          })
        )}
        <div ref={listEndRef} />
      </div>

      {/* Composer */}
      <form onSubmit={handleSubmit} className="border-t border-zinc-800/80 p-3">
        {mode === 'speech2speech' ? (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/70 px-3.5 py-2.5 text-xs text-zinc-400">
            <span>Voice capture &amp; barge-in wire up in Phase 6.</span>
            {busy && (
              <button
                type="button"
                onClick={onCancel}
                className="rounded-lg bg-rose-600 px-3 py-1 text-xs font-medium text-white hover:bg-rose-500"
              >
                Stop
              </button>
            )}
          </div>
        ) : (
          <div className="flex items-end gap-2">
            <textarea
              ref={inputRef}
              rows={2}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (canSend) {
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
                    : 'Message Aria...'
              }
              disabled={!connected || currentModeDisabled}
              className="min-h-[44px] flex-1 resize-none rounded-xl border border-zinc-700/80 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            />
            {busy ? (
              <button
                type="button"
                onClick={onCancel}
                className="h-[44px] shrink-0 rounded-xl bg-rose-600 px-4 text-sm font-medium text-white transition hover:bg-rose-500"
              >
                Stop
              </button>
            ) : (
              <button
                type="submit"
                disabled={!canSend}
                className="h-[44px] shrink-0 rounded-xl bg-indigo-600 px-4 text-sm font-medium text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Send
              </button>
            )}
          </div>
        )}
      </form>
    </div>
  );
}
