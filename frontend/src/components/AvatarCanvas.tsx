import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { AvatarController } from '../avatar/avatarController';
import type { IdleMood } from '../avatar/idleLife';
import type { AvatarState } from '../avatar/parameterMap';
import type { TapReaction } from '../avatar/tapReactions';

const DEFAULT_MODEL_URL = '/live2d/Hiyori/hiyori_free_t08.model3.json';

export interface AvatarHandle {
  setState: (state: AvatarState) => void;
  setEmotion: (tag: string) => void;
  setMood: (mood: IdleMood) => void;
  setSleepy: (sleepy: boolean) => void;
  notifyUserActivity: () => void;
  notifyAudioQueueEmpty: () => void;
  cancelNeutralReset: () => void;
  setAnalyser: (analyser: AnalyserNode | null, isPlayingFn?: () => boolean) => void;
}

interface AvatarCanvasProps {
  modelUrl?: string;
}

const STATE_BADGE: Record<AvatarState, string> = {
  idle: 'text-zinc-300 border-white/12 bg-zinc-950/50',
  listening: 'text-[var(--accent-text)] border-[var(--accent-border)] bg-[var(--accent-soft)]',
  thinking: 'text-amber-300 border-amber-500/40 bg-amber-950/50',
  speaking: 'text-emerald-300 border-emerald-500/40 bg-emerald-950/50',
  error: 'text-rose-300 border-rose-500/40 bg-rose-950/50',
};

export const AvatarCanvas = forwardRef<AvatarHandle, AvatarCanvasProps>(function AvatarCanvas(
  { modelUrl = DEFAULT_MODEL_URL },
  ref
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<AvatarController | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [avatarState, setAvatarState] = useState<AvatarState>('idle');
  const [tapLine, setTapLine] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useImperativeHandle(
    ref,
    () => ({
      setState: (next) => controllerRef.current?.setState(next),
      setEmotion: (tag) => controllerRef.current?.setEmotion(tag),
      setMood: (mood) => controllerRef.current?.setMood(mood),
      setSleepy: (sleepy) => controllerRef.current?.setSleepy(sleepy),
      notifyUserActivity: () => controllerRef.current?.notifyUserActivity(),
      notifyAudioQueueEmpty: () => controllerRef.current?.notifyAudioQueueEmpty(),
      cancelNeutralReset: () => controllerRef.current?.cancelNeutralReset(),
      setAnalyser: (analyser, isPlayingFn) =>
        controllerRef.current?.setAnalyser(analyser, isPlayingFn),
    }),
    []
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    setStatus('loading');
    setErrorMessage(null);

    const controller = new AvatarController({
      container,
      modelUrl,
      onStateChange: (s) => setAvatarState(s),
      onReady: () => setStatus('ready'),
      onTapReaction: (reaction: TapReaction | null) => setTapLine(reaction ? reaction.line : null),
      onError: (msg) => {
        setStatus('error');
        setErrorMessage(msg);
      },
    });
    controllerRef.current = controller;
    void controller.init();

    return () => {
      controller.destroy();
      controllerRef.current = null;
    };
  }, [modelUrl, attempt]);

  const handleCanvasClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const normX = (e.clientX - rect.left) / rect.width;
    const normY = (e.clientY - rect.top) / rect.height;
    controllerRef.current?.triggerTap(normX, normY);
  };

  return (
    <div
      className="relative flex h-full w-full cursor-pointer items-center justify-center overflow-hidden"
      onClick={handleCanvasClick}
    >
      <div ref={containerRef} className="h-full w-full" />

      {tapLine && (
        <div
          role="status"
          className="pointer-events-none absolute top-16 left-1/2 z-20 max-w-xs -translate-x-1/2 rounded-2xl border border-white/12 bg-zinc-950/80 px-4 py-2 text-center text-xs font-medium text-zinc-100 shadow-lg backdrop-blur-md"
        >
          {tapLine}
        </div>
      )}

      {status === 'ready' && (
        <span
          className={`pointer-events-none absolute bottom-4 left-4 rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize backdrop-blur ${STATE_BADGE[avatarState]}`}
        >
          {avatarState}
        </span>
      )}

      {status === 'loading' && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-white/15 border-t-[var(--accent)]" />
          <p className="text-xs text-zinc-300">Loading Aria...</p>
        </div>
      )}

      {status === 'error' && (
        <div className="absolute inset-0 flex items-center justify-center p-6">
          <div className="max-w-sm rounded-2xl border border-rose-500/30 bg-zinc-950/85 p-5 text-center shadow-xl backdrop-blur-md">
            <p className="text-sm font-medium text-rose-200">Avatar unavailable</p>
            <p className="mt-1.5 text-xs text-zinc-400">
              {errorMessage || 'Could not load Live2D model.'} Text chat remains usable.
            </p>
            <button
              type="button"
              onClick={() => setAttempt((a) => a + 1)}
              className="mt-4 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[var(--accent-hover)]"
            >
              Retry
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
