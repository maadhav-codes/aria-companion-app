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

const DOT_CLASS: Record<ComponentStatus, string> = {
  loading: 'bg-amber-400 animate-pulse',
  ready: 'bg-emerald-400',
  error: 'bg-rose-500',
};

const LABEL_CLASS: Record<ComponentStatus, string> = {
  loading: 'text-amber-300 border-amber-500/30 bg-amber-500/10',
  ready: 'text-emerald-300 border-emerald-500/30 bg-emerald-500/10',
  error: 'text-rose-300 border-rose-500/30 bg-rose-500/10',
};

export function StatusBadges({ connection, statuses }: StatusBadgesProps) {
  const connDot =
    connection === 'open'
      ? 'bg-emerald-400'
      : connection === 'connecting'
        ? 'bg-amber-400 animate-pulse'
        : 'bg-zinc-500';

  const items: Array<{ key: keyof ComponentStatuses; label: string }> = [
    { key: 'ollama', label: 'LLM' },
    { key: 'stt', label: 'STT' },
    { key: 'tts', label: 'TTS' },
  ];

  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label="Service status">
      <span
        className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700/80 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300"
        title={`WebSocket: ${connection}`}
      >
        <span className={`h-1.5 w-1.5 rounded-full ${connDot}`} aria-hidden="true" />
        WS
      </span>
      {items.map(({ key, label }) => {
        const status = statuses[key];
        return (
          <span
            key={key}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] ${LABEL_CLASS[status]}`}
            title={`${label}: ${status}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${DOT_CLASS[status]}`} aria-hidden="true" />
            {label}
          </span>
        );
      })}
    </div>
  );
}
