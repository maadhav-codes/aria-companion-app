import { useEffect, useRef, useState } from 'react';
import type { ComponentStatus } from '../types/ws';
import type { ConnectionState } from '../lib/wsClient';

export interface ComponentStatuses {
  ollama: ComponentStatus;
  stt: ComponentStatus;
  tts: ComponentStatus;
}

interface StatusBadgesProps {
  connection: ConnectionState;
  statuses: ComponentStatuses;
}

type OverallState = 'ready' | 'loading' | 'error';

const DOT_CLASS: Record<ComponentStatus, string> = {
  loading: 'bg-amber-400 animate-pulse',
  ready: 'bg-emerald-400',
  error: 'bg-rose-500',
};

const OVERALL_DOT_CLASS: Record<OverallState, string> = {
  ready: 'bg-emerald-400/85',
  loading: 'bg-amber-400 animate-pulse',
  error: 'bg-rose-500',
};

const STATUS_TEXT: Record<ComponentStatus, string> = {
  loading: 'text-amber-300',
  ready: 'text-emerald-300',
  error: 'text-rose-300',
};

export function StatusBadges({ connection, statuses }: StatusBadgesProps) {
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const open = pinnedOpen || hovered;

  const connStatus: ComponentStatus =
    connection === 'open' ? 'ready' : connection === 'connecting' ? 'loading' : 'error';

  const items: Array<{
    key: string;
    label: string;
    status: ComponentStatus;
    text: string;
  }> = [
    { key: 'ws', label: 'WebSocket', status: connStatus, text: connection },
    {
      key: 'ollama',
      label: 'LLM',
      status: statuses.ollama,
      text: statuses.ollama,
    },
    { key: 'stt', label: 'STT', status: statuses.stt, text: statuses.stt },
    { key: 'tts', label: 'TTS', status: statuses.tts, text: statuses.tts },
  ];

  const hasError = items.some((i) => i.status === 'error');
  const hasLoading = items.some((i) => i.status === 'loading');
  const overall: OverallState = hasError ? 'error' : hasLoading ? 'loading' : 'ready';

  const overallLabel =
    overall === 'error'
      ? 'Service issue'
      : overall === 'loading'
        ? 'Starting'
        : 'All systems ready';

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setPinnedOpen(false);
        setHovered(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinnedOpen(false);
        setHovered(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      className="relative inline-flex items-center"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        onClick={() => setPinnedOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`Service status: ${overallLabel}`}
        title={`${overallLabel} — click for details`}
        className="inline-flex items-center gap-1.5 rounded-full px-1.5 py-0.5 text-xs text-zinc-400 transition hover:bg-white/10 hover:text-zinc-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
      >
        <span
          className={`h-2 w-2 rounded-full ring-2 ring-white/10 ${OVERALL_DOT_CLASS[overall]}`}
          aria-hidden="true"
        />
        {overall !== 'ready' && (
          <span className={overall === 'error' ? 'text-rose-300' : 'text-amber-200/90'}>
            {overall === 'error' ? 'Issue' : 'Starting…'}
          </span>
        )}
      </button>

      {open ? (
        <div
          role="region"
          aria-label="Service status details"
          className="absolute top-full left-0 z-30 mt-2 w-44 rounded-xl border border-white/12 bg-zinc-950/85 p-2.5 text-xs shadow-2xl backdrop-blur-xl"
        >
          <ul className="space-y-1.5">
            {items.map((item) => (
              <li key={item.key} className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-zinc-300">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${DOT_CLASS[item.status]}`}
                    aria-hidden="true"
                  />
                  {item.label}
                </span>
                <span className={`capitalize ${STATUS_TEXT[item.status]}`}>{item.text}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
