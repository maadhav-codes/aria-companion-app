import { Settings } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AudioPlayer } from './audio/audioPlayer';
import { BackchannelPlayer, pickBackchannelKind } from './audio/backchannelPlayer';
import { PttRecorder } from './audio/pttController';
import { VadController } from './audio/vadController';
import { AvatarCanvas, type AvatarHandle } from './components/AvatarCanvas';
import { ChatPanel, type ChatMessage } from './components/ChatPanel';
import { FactsDrawer } from './components/FactsDrawer';
import { StatusBadges, type ComponentStatuses } from './components/StatusBadges';
import { MAGIC_UTTERANCE, UTTERANCE_SAMPLE_RATE, encodeAudioFrame } from './lib/audioFrame';
import {
  SCENE_IMAGE_URL,
  SCENE_LABEL,
  SCENE_LIST,
  TIME_OF_DAY_BACKDROP_GLOW,
  TIME_OF_DAY_BACKGROUND,
  TIME_OF_DAY_BADGE,
  TIME_OF_DAY_MOTE_COLOR,
  TIME_OF_DAY_RIM_TINT,
  TIME_OF_DAY_VIGNETTE,
  formatTimeOfDayBadge,
  getTimeOfDay,
  isSleepyHour,
  type SceneOverride,
} from './lib/timeOfDay';
import { AriaWsClient, type ConnectionState } from './lib/wsClient';
import type {
  AppSettingsResponse,
  InteractionMode,
  ProactiveSettingsResponse,
  ServerMessage,
} from './types/ws';

const AMBIENT_MOTES = [
  {
    left: '12%',
    top: '26%',
    size: 4,
    dx: '10px',
    dy: '-22px',
    duration: '15s',
    delay: '0s',
    opacity: 0.42,
  },
  {
    left: '22%',
    top: '64%',
    size: 6,
    dx: '-8px',
    dy: '-18px',
    duration: '18s',
    delay: '-4s',
    opacity: 0.28,
  },
  {
    left: '34%',
    top: '38%',
    size: 3,
    dx: '12px',
    dy: '-26px',
    duration: '14s',
    delay: '-7s',
    opacity: 0.45,
  },
  {
    left: '52%',
    top: '22%',
    size: 5,
    dx: '-10px',
    dy: '-20px',
    duration: '17s',
    delay: '-2s',
    opacity: 0.34,
  },
  {
    left: '66%',
    top: '52%',
    size: 4,
    dx: '8px',
    dy: '-24px',
    duration: '16s',
    delay: '-9s',
    opacity: 0.38,
  },
  {
    left: '74%',
    top: '32%',
    size: 7,
    dx: '-12px',
    dy: '-16px',
    duration: '21s',
    delay: '-5s',
    opacity: 0.22,
  },
  {
    left: '84%',
    top: '70%',
    size: 3.5,
    dx: '6px',
    dy: '-20px',
    duration: '15s',
    delay: '-11s',
    opacity: 0.36,
  },
  {
    left: '42%',
    top: '74%',
    size: 5,
    dx: '10px',
    dy: '-15px',
    duration: '19s',
    delay: '-6s',
    opacity: 0.25,
  },
  {
    left: '18%',
    top: '46%',
    size: 3,
    dx: '8px',
    dy: '-16px',
    duration: '13s',
    delay: '-3s',
    opacity: 0.32,
  },
  {
    left: '62%',
    top: '16%',
    size: 4,
    dx: '-6px',
    dy: '-14px',
    duration: '16s',
    delay: '-8s',
    opacity: 0.3,
  },
] as const;

export default function App() {
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [statuses, setStatuses] = useState<ComponentStatuses>({
    ollama: 'loading',
    stt: 'loading',
    tts: 'loading',
  });
  const [mode, setMode] = useState<InteractionMode>('text2text');
  const [voiceInputMode, setVoiceInputMode] = useState<'vad' | 'ptt'>('vad');
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [vadActive, setVadActive] = useState(false);
  const [pttRecording, setPttRecording] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [activeTurnId, setActiveTurnId] = useState<number | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [companionName, setCompanionName] = useState('Aria');
  const [avatarModelUrl, setAvatarModelUrl] = useState<string>(() => {
    try {
      const saved = window.localStorage.getItem('aria_avatar_model_url');
      return saved && saved.startsWith('/live2d/') ? saved : '/live2d/Nahida/Nahida.model3.json';
    } catch {
      return '/live2d/Nahida/Nahida.model3.json';
    }
  });
  const [proactiveEnabled, setProactiveEnabled] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('aria_proactive_enabled');
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });
  const [proactiveIdleMinutes, setProactiveIdleMinutes] = useState<number>(10);
  const [sceneOverride, setSceneOverride] = useState<SceneOverride>(() => {
    try {
      const saved = window.localStorage.getItem('aria_scene_override');
      if (
        saved === 'auto' ||
        saved === 'morning' ||
        saved === 'afternoon' ||
        saved === 'evening' ||
        saved === 'night'
      ) {
        return saved;
      }
      return 'auto';
    } catch {
      return 'auto';
    }
  });
  const [backchannelEnabled, setBackchannelEnabled] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('aria_backchannel_enabled');
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });
  const [nowDate, setNowDate] = useState<Date>(() => new Date());

  useEffect(() => {
    const id = window.setInterval(() => setNowDate(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const timeOfDay = getTimeOfDay(nowDate);
  const activeScene = sceneOverride === 'auto' ? timeOfDay : sceneOverride;
  const sleepy = isSleepyHour(nowDate);

  useEffect(() => {
    try {
      window.localStorage.setItem('aria_scene_override', sceneOverride);
    } catch {
      // ignore storage errors
    }
  }, [sceneOverride]);

  useEffect(() => {
    try {
      window.localStorage.setItem('aria_avatar_model_url', avatarModelUrl);
    } catch {
      // ignore storage errors
    }
  }, [avatarModelUrl]);

  useEffect(() => {
    try {
      window.localStorage.setItem('aria_backchannel_enabled', String(backchannelEnabled));
    } catch {
      // ignore storage errors
    }
  }, [backchannelEnabled]);

  useEffect(() => {
    avatarRef.current?.setMood(timeOfDay);
    avatarRef.current?.setSleepy(sleepy);
  }, [timeOfDay, sleepy]);

  const clientRef = useRef<AriaWsClient | null>(null);
  const avatarRef = useRef<AvatarHandle | null>(null);
  const playerRef = useRef<AudioPlayer | null>(null);
  const backchannelRef = useRef<BackchannelPlayer | null>(null);
  const vadRef = useRef<VadController | null>(null);
  const pttRef = useRef<PttRecorder | null>(null);
  const modeRef = useRef<InteractionMode>(mode);
  const backchannelEnabledRef = useRef(backchannelEnabled);
  const sleepyRef = useRef(sleepy);
  const pendingEmotionRef = useRef<string | undefined>(undefined);
  const lastSpeechTsRef = useRef<number | null>(null);
  const hasVoiceAudioRef = useRef(false);
  const proactiveSentThisIdleRef = useRef(false);
  const proactiveTimerRef = useRef<number | null>(null);
  const proactiveEnabledRef = useRef(proactiveEnabled);
  const proactiveIdleMinutesRef = useRef(proactiveIdleMinutes);
  const audioUnlockedRef = useRef(audioUnlocked);
  const activeTurnIdRef = useRef<number | null>(activeTurnId);
  const vadActiveRef = useRef(vadActive);
  const pttRecordingRef = useRef(pttRecording);
  const connectionRef = useRef<ConnectionState>(connection);
  const ollamaStatusRef = useRef(statuses.ollama);
  const serverMsgSeqRef = useRef(0);
  const activeServerMsgIdRef = useRef<string | null>(null);

  modeRef.current = mode;
  backchannelEnabledRef.current = backchannelEnabled;
  sleepyRef.current = sleepy;
  proactiveEnabledRef.current = proactiveEnabled;
  proactiveIdleMinutesRef.current = proactiveIdleMinutes;
  audioUnlockedRef.current = audioUnlocked;
  activeTurnIdRef.current = activeTurnId;
  vadActiveRef.current = vadActive;
  pttRecordingRef.current = pttRecording;
  connectionRef.current = connection;
  ollamaStatusRef.current = statuses.ollama;

  const scheduleProactiveTimer = useCallback(() => {
    if (proactiveTimerRef.current !== null) {
      window.clearTimeout(proactiveTimerRef.current);
      proactiveTimerRef.current = null;
    }
    if (!proactiveEnabledRef.current || proactiveSentThisIdleRef.current) {
      return;
    }
    const delayMs = Math.max(1000, proactiveIdleMinutesRef.current * 60_000);
    proactiveTimerRef.current = window.setTimeout(() => {
      proactiveTimerRef.current = null;
      if (
        !proactiveEnabledRef.current ||
        proactiveSentThisIdleRef.current ||
        connectionRef.current !== 'open' ||
        ollamaStatusRef.current !== 'ready' ||
        activeTurnIdRef.current !== null ||
        vadActiveRef.current ||
        pttRecordingRef.current
      ) {
        return;
      }
      const deliveryMode: 'text2text' | 'text2speech' =
        audioUnlockedRef.current && modeRef.current !== 'text2text' ? 'text2speech' : 'text2text';
      const sent = clientRef.current?.sendProactiveRequest(deliveryMode) ?? false;
      if (sent) {
        proactiveSentThisIdleRef.current = true;
      }
    }, delayMs);
  }, []);

  const resetProactiveIdle = useCallback(() => {
    proactiveSentThisIdleRef.current = false;
    scheduleProactiveTimer();
  }, [scheduleProactiveTimer]);

  // Reset idle-life and proactive timers on user interaction.
  useEffect(() => {
    let lastSignal = 0;
    const onActivity = () => {
      const now = performance.now();
      if (now - lastSignal < 500) return;
      lastSignal = now;
      avatarRef.current?.notifyUserActivity();
      resetProactiveIdle();
    };
    window.addEventListener('pointerdown', onActivity, { passive: true });
    window.addEventListener('keydown', onActivity, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', onActivity);
      window.removeEventListener('keydown', onActivity);
    };
  }, [resetProactiveIdle]);

  // Fetch server-configured proactive idle timeout once on mount.
  useEffect(() => {
    let cancelled = false;
    void fetch('/api/proactive')
      .then((res) => (res.ok ? (res.json() as Promise<ProactiveSettingsResponse>) : null))
      .then((data) => {
        if (!data || cancelled) return;
        setProactiveIdleMinutes(data.idle_timeout_minutes);
        if (!data.enabled) {
          setProactiveEnabled(false);
        }
      })
      .catch(() => {
        // Keep local defaults if endpoint unreachable at startup.
      });
    void fetch('/api/settings')
      .then((res) => (res.ok ? (res.json() as Promise<AppSettingsResponse>) : null))
      .then((data) => {
        if (!data || cancelled) return;
        setCompanionName(data.companion_name);
        setSceneOverride(data.scene_override);
        if (data.avatar_model_url) {
          setAvatarModelUrl(data.avatar_model_url);
        }
      })
      .catch(() => {
        // Keep local defaults if settings endpoint is unreachable at startup.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem('aria_proactive_enabled', String(proactiveEnabled));
    } catch {
      // ignore storage errors
    }
    scheduleProactiveTimer();
    return () => {
      if (proactiveTimerRef.current !== null) {
        window.clearTimeout(proactiveTimerRef.current);
        proactiveTimerRef.current = null;
      }
    };
  }, [proactiveEnabled, proactiveIdleMinutes, scheduleProactiveTimer]);

  const stopLocalPlayback = useCallback((nextAvatarState: 'idle' | 'listening') => {
    backchannelRef.current?.stop();
    playerRef.current?.stopAll();
    vadRef.current?.setSpeakingMode(false);
    avatarRef.current?.cancelNeutralReset();
    avatarRef.current?.setState(nextAvatarState);
  }, []);

  const sendUtterance = useCallback(
    (pcm16: Int16Array, lastSpeechFrameTs: number) => {
      const client = clientRef.current;
      if (!client) return;
      setErrorBanner(null);
      lastSpeechTsRef.current = lastSpeechFrameTs;
      hasVoiceAudioRef.current = false;

      const turnId = client.allocateTurnId();
      const started = client.sendJson({
        type: 'utterance_start',
        sessionId: client.sessionId,
        turnId,
        mode: 'speech2speech',
        lastSpeechFrameTs,
      });
      if (!started) {
        client.setActiveTurn(null);
        setErrorBanner('Not connected to server.');
        return;
      }
      client.sendBinary(encodeAudioFrame(MAGIC_UTTERANCE, turnId, 0, UTTERANCE_SAMPLE_RATE, pcm16));
      setActiveTurnId(turnId);
      avatarRef.current?.notifyUserActivity();
      resetProactiveIdle();
      avatarRef.current?.setState('thinking');
      if (backchannelEnabledRef.current && audioUnlockedRef.current) {
        const ctx = playerRef.current?.getAudioContext() ?? null;
        if (ctx) {
          backchannelRef.current?.setContext(ctx);
        }
        backchannelRef.current?.scheduleOnceForTurn(
          `turn-${turnId}`,
          pickBackchannelKind(sleepyRef.current),
        );
      }
    },
    [resetProactiveIdle],
  );

  const handleUnlockAudio = useCallback(() => {
    const player = playerRef.current;
    if (!player) return;
    void player.unlock().then((ok) => {
      if (ok) {
        backchannelRef.current?.setContext(player.getAudioContext());
        avatarRef.current?.setAnalyser(player.getAnalyser(), player.isPlaying);
      }
    });
  }, []);

  const handleBargeIn = useCallback(() => {
    // Doc 04: stop local audio <50ms, speaking -> listening, cancel neutral reset, send cancel.
    stopLocalPlayback('listening');
    avatarRef.current?.notifyUserActivity();
    resetProactiveIdle();
    clientRef.current?.sendCancel();
    setActiveTurnId(null);
  }, [stopLocalPlayback, resetProactiveIdle]);

  const resolveAssistantMsgId = (turnId: number): string => {
    if (turnId !== 0) return `asst-${turnId}`;
    if (activeServerMsgIdRef.current === null) {
      serverMsgSeqRef.current += 1;
      activeServerMsgIdRef.current = `asst-0-${serverMsgSeqRef.current}`;
    }
    return activeServerMsgIdRef.current;
  };

  const handleServerMessage = useCallback((msg: ServerMessage) => {
    switch (msg.type) {
      case 'status':
        setStatuses({ ollama: msg.ollama, stt: msg.stt, tts: msg.tts });
        return;

      case 'transcript':
        setMessages((prev) => [
          ...prev,
          {
            id: `user-${msg.turnId}`,
            role: 'user',
            content: msg.text,
            status: 'completed',
            createdAt: Date.now(),
          },
        ]);
        return;

      case 'emotion':
        pendingEmotionRef.current = msg.tag;
        if (msg.seq === null) {
          avatarRef.current?.setEmotion(msg.tag);
        } else {
          playerRef.current?.setClauseEmotion(msg.turnId, msg.seq, msg.tag);
        }
        setMessages((prev) => {
          const targetId = resolveAssistantMsgId(msg.turnId);
          const idx = prev.findIndex((m) => m.id === targetId);
          if (idx === -1) {
            return [
              ...prev,
              {
                id: targetId,
                role: 'assistant',
                content: '',
                status: 'streaming',
                emotion: msg.tag,
                isGreeting: msg.turnId === 0,
                createdAt: Date.now(),
              },
            ];
          }
          const next = [...prev];
          next[idx] = { ...next[idx], emotion: msg.tag };
          return next;
        });
        return;

      case 'text_delta': {
        if (msg.turnId === 0) {
          setActiveTurnId(0);
        }
        const emotion = pendingEmotionRef.current;
        pendingEmotionRef.current = undefined;
        setMessages((prev) => {
          const targetId = resolveAssistantMsgId(msg.turnId);
          const idx = prev.findIndex((m) => m.id === targetId);
          if (idx === -1) {
            return [
              ...prev,
              {
                id: targetId,
                role: 'assistant',
                content: msg.text,
                status: 'streaming',
                emotion,
                isGreeting: msg.turnId === 0,
                createdAt: Date.now(),
              },
            ];
          }
          const next = [...prev];
          next[idx] = {
            ...next[idx],
            content: next[idx].content + msg.text,
            emotion: next[idx].emotion ?? emotion,
          };
          return next;
        });
        return;
      }

      case 'llm_done':
        return;

      case 'audio_done':
        playerRef.current?.markAudioDone(msg.turnId);
        return;

      case 'done': {
        backchannelRef.current?.stop();
        pendingEmotionRef.current = undefined;
        setActiveTurnId(null);
        const targetId = msg.turnId === 0 ? activeServerMsgIdRef.current : `asst-${msg.turnId}`;
        if (msg.turnId === 0) {
          activeServerMsgIdRef.current = null;
        }
        if (msg.status === 'cancelled') {
          playerRef.current?.stopAll();
          vadRef.current?.setSpeakingMode(false);
          avatarRef.current?.setState('idle');
        } else if (modeRef.current === 'text2text' || !hasVoiceAudioRef.current) {
          // Playback end is client-tracked for voice turns via AudioPlayer.onQueueEmpty.
          avatarRef.current?.setState('idle');
          avatarRef.current?.notifyAudioQueueEmpty();
        }
        if (targetId) {
          setMessages((prev) =>
            prev.map((m) => (m.id === targetId ? { ...m, status: msg.status } : m)),
          );
        }
        return;
      }

      case 'error':
        backchannelRef.current?.stop();
        if (msg.code === 'stt_empty') {
          // Silent return to listening/idle per Doc 04 (don't shout an alert on brief silence)
          setActiveTurnId(null);
          avatarRef.current?.setState('idle');
          return;
        }
        setErrorBanner(`${msg.code}: ${msg.message}`);
        if (msg.code !== 'tts_failed') {
          setActiveTurnId(null);
          avatarRef.current?.setState('error');
        }
        return;

      case 'ping':
        return;
    }
  }, []);

  // Initialize WebSocket + AudioPlayer + PTT once
  useEffect(() => {
    const client = new AriaWsClient({
      onConnectionChange: (state) => {
        setConnection(state);
        if (state === 'closed') {
          setActiveTurnId(null);
          playerRef.current?.stopAll();
          avatarRef.current?.setState('idle');
        }
      },
      onSuperseded: () => {
        setErrorBanner('Session moved to another tab. Reload this tab to take control.');
      },
      onMessage: handleServerMessage,
      onAudioFrame: (frame) => {
        hasVoiceAudioRef.current = true;
        playerRef.current?.enqueueFrame(frame);
      },
      onProtocolMismatch: (version) => {
        setErrorBanner(`Protocol version mismatch: server=${version}, client=1.`);
      },
    });
    clientRef.current = client;

    const player = new AudioPlayer({
      onAck: (turnId, seq) => {
        client.sendAudioAck(turnId, seq);
      },
      onClauseEmotion: (_turnId, _seq, tag) => {
        avatarRef.current?.setEmotion(tag);
      },
      onPlaybackStart: (turnId, firstAudioOutTs) => {
        backchannelRef.current?.stop();
        avatarRef.current?.setAnalyser(player.getAnalyser(), player.isPlaying);
        avatarRef.current?.setState('speaking');
        vadRef.current?.setSpeakingMode(true);
        if (lastSpeechTsRef.current !== null) {
          const latencyMs = Math.round(firstAudioOutTs - lastSpeechTsRef.current);
          console.info(
            `[Latency] turn=${turnId} lastSpeechFrameTs->firstAudioOutTs=${latencyMs}ms`,
          );
          lastSpeechTsRef.current = null;
        }
      },
      onQueueEmpty: () => {
        vadRef.current?.setSpeakingMode(false);
        avatarRef.current?.notifyAudioQueueEmpty();
        hasVoiceAudioRef.current = false;
      },
      onUnlockChange: (unlocked) => {
        setAudioUnlocked(unlocked);
        if (unlocked) {
          avatarRef.current?.setAnalyser(player.getAnalyser(), player.isPlaying);
        }
      },
    });
    playerRef.current = player;
    const backchannel = new BackchannelPlayer();
    backchannelRef.current = backchannel;

    const ptt = new PttRecorder({
      onStart: () => {
        setPttRecording(true);
        if (player.isPlaying()) {
          handleBargeIn();
        } else {
          avatarRef.current?.setState('listening');
        }
      },
      onUtterance: (pcm16, ts) => {
        setPttRecording(false);
        sendUtterance(pcm16, ts);
      },
      onError: (msg) => {
        setPttRecording(false);
        setMicLevel(0);
        setErrorBanner(msg);
      },
      onLevel: (level) => setMicLevel(level),
    });
    pttRef.current = ptt;

    client.connect();

    return () => {
      ptt.cancel();
      player.destroy();
      client.disconnect();
      clientRef.current = null;
      playerRef.current = null;
      backchannel.dispose();
      backchannelRef.current = null;
      pttRef.current = null;
    };
  }, [handleBargeIn, handleServerMessage, sendUtterance]);

  // Manage Silero VAD lifecycle strictly when speech2speech + hands-free VAD + unlocked
  useEffect(() => {
    const shouldRunVad =
      mode === 'speech2speech' &&
      voiceInputMode === 'vad' &&
      audioUnlocked &&
      statuses.stt !== 'error' &&
      statuses.tts !== 'error' &&
      statuses.ollama !== 'error';

    if (!shouldRunVad) {
      setVadActive(false);
      setMicLevel(0);
      const existing = vadRef.current;
      if (existing) {
        vadRef.current = null;
        void existing.destroy();
      }
      return;
    }

    let cancelled = false;
    const vad = new VadController({
      isTtsSpeaking: () => Boolean(playerRef.current?.isPlaying()),
      onListeningStart: () => avatarRef.current?.setState('listening'),
      onBargeIn: handleBargeIn,
      onUtterance: sendUtterance,
      onMisfire: () => {
        if (!playerRef.current?.isPlaying()) {
          avatarRef.current?.setState('idle');
        }
      },
      onError: (msg) => setErrorBanner(msg),
      onLevel: (level) => setMicLevel(level),
    });
    vadRef.current = vad;

    void vad
      .start()
      .then(() => {
        if (!cancelled) setVadActive(true);
      })
      .catch(() => {
        if (!cancelled) setVadActive(false);
      });

    return () => {
      cancelled = true;
      setVadActive(false);
      setMicLevel(0);
      if (vadRef.current === vad) {
        vadRef.current = null;
      }
      void vad.destroy();
    };
  }, [
    mode,
    voiceInputMode,
    audioUnlocked,
    statuses.ollama,
    statuses.stt,
    statuses.tts,
    handleBargeIn,
    sendUtterance,
  ]);

  // Spacebar Push-to-Talk keyboard bindings (only active in speech2speech + ptt)
  useEffect(() => {
    if (mode !== 'speech2speech' || voiceInputMode !== 'ptt' || !audioUnlocked || drawerOpen) {
      return;
    }
    const isTypingTarget = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat || isTypingTarget(e.target)) return;
      e.preventDefault();
      void pttRef.current?.begin();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || isTypingTarget(e.target)) return;
      e.preventDefault();
      pttRef.current?.end();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      pttRef.current?.cancel();
    };
  }, [mode, voiceInputMode, audioUnlocked, drawerOpen]);

  const handleSendText = (text: string) => {
    const client = clientRef.current;
    if (!client || mode === 'speech2speech') return;
    setErrorBanner(null);
    hasVoiceAudioRef.current = false;
    lastSpeechTsRef.current = null;

    if (mode === 'text2speech') {
      handleUnlockAudio();
    }

    const turnId = client.sendTextInput(text, mode);
    if (turnId === null) {
      setErrorBanner('Not connected to server.');
      return;
    }
    playerRef.current?.beginTurn(turnId);
    setActiveTurnId(turnId);
    avatarRef.current?.notifyUserActivity();
    resetProactiveIdle();
    avatarRef.current?.setState('thinking');
    if (mode === 'text2speech' && backchannelEnabledRef.current && audioUnlockedRef.current) {
      const ctx = playerRef.current?.getAudioContext() ?? null;
      if (ctx) {
        backchannelRef.current?.setContext(ctx);
      }
      backchannelRef.current?.scheduleOnceForTurn(
        `turn-${turnId}`,
        pickBackchannelKind(sleepyRef.current),
      );
    }
    setMessages((prev) => [
      ...prev,
      {
        id: `user-${turnId}`,
        role: 'user',
        content: text,
        status: 'completed',
        createdAt: Date.now(),
      },
    ]);
  };

  const handleCancel = () => {
    stopLocalPlayback('idle');
    clientRef.current?.sendCancel();
    setActiveTurnId(null);
  };

  return (
    <main
      className={`relative flex h-screen w-screen flex-col overflow-hidden text-zinc-100 transition-colors duration-700 md:flex-row ${TIME_OF_DAY_BACKGROUND[activeScene]}`}
      data-time-of-day={activeScene}
    >
      {/* Full-bleed room scene layers behind both panes for cohesive glass blending */}
      <div className="pointer-events-none fixed inset-0 z-0 overflow-hidden" aria-hidden="true">
        {SCENE_LIST.map((scene) => (
          <img
            key={scene}
            src={SCENE_IMAGE_URL[scene]}
            alt=""
            className="absolute inset-0 h-full w-full object-cover transition-opacity duration-700"
            style={{ opacity: activeScene === scene ? 1 : 0 }}
          />
        ))}
        {/* Subtle palette-matched vignette instead of a muddy dark scrim */}
        <div
          className={`absolute inset-0 transition-opacity duration-700 ${TIME_OF_DAY_VIGNETTE[activeScene]}`}
        />
      </div>

      {/* Live2D Hiyori viewport: compact header below md, left pane at md+ */}
      <section
        className="relative z-10 flex h-[32vh] max-h-[260px] min-h-[180px] w-full shrink-0 overflow-hidden border-b border-white/10 md:h-full md:max-h-none md:min-h-0 md:w-auto md:flex-1 md:shrink md:border-r md:border-b-0"
        aria-label="Avatar viewport"
      >
        {/* Soft radial backdrop glow behind Hiyori to unify her silhouette with room light */}
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 z-0 transition-all duration-700 ${TIME_OF_DAY_BACKDROP_GLOW[activeScene]}`}
        />
        <div className="absolute top-2.5 left-2.5 z-20 flex items-center md:top-4 md:left-4">
          <span
            className={`pointer-events-none rounded-full border px-2.5 py-0.5 text-[11px] font-medium backdrop-blur-md ${TIME_OF_DAY_BADGE[activeScene]}`}
          >
            {sceneOverride === 'auto' ? formatTimeOfDayBadge(nowDate) : SCENE_LABEL[activeScene]}
          </span>
        </div>
        <div className="relative z-[1] h-full w-full">
          <AvatarCanvas ref={avatarRef} modelUrl={avatarModelUrl} />
        </div>
        {/* Subtle directional rim tint so Hiyori picks up the scene's light temperature */}
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 z-[2] mix-blend-soft-light transition-all duration-700 ${TIME_OF_DAY_RIM_TINT[activeScene]}`}
        />
        {/* Delicate floating dust / bokeh motes */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[3] overflow-hidden"
        >
          {AMBIENT_MOTES.map((mote, idx) => (
            <span
              key={idx}
              className={`ambient-mote absolute rounded-full transition-colors duration-700 ${TIME_OF_DAY_MOTE_COLOR[activeScene]}`}
              style={
                {
                  left: mote.left,
                  top: mote.top,
                  width: `${mote.size}px`,
                  height: `${mote.size}px`,
                  '--mote-dx': mote.dx,
                  '--mote-dy': mote.dy,
                  '--mote-duration': mote.duration,
                  '--mote-delay': mote.delay,
                  '--mote-opacity': mote.opacity,
                } as React.CSSProperties
              }
            />
          ))}
        </div>
      </section>

      {/* Chat & Controls: glass surface blending over the room scene */}
      <section className="relative z-10 flex min-h-0 w-full flex-1 flex-col bg-zinc-950/45 backdrop-blur-2xl md:h-full md:w-[440px] md:max-w-[45vw] md:flex-none">
        <header className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="text-[15px] font-semibold tracking-tight text-zinc-100">
              {companionName}
            </h1>
            <StatusBadges connection={connection} statuses={statuses} />
          </div>
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open settings and memory"
            title="Settings & Memory"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-zinc-300 backdrop-blur transition hover:border-white/16 hover:bg-white/[0.1] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
          >
            <Settings className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>

        <ChatPanel
          companionName={companionName}
          mode={mode}
          onModeChange={(next) => {
            setMode(next);
            if (next === 'text2text') {
              pttRef.current?.cancel();
            }
          }}
          statuses={statuses}
          connected={connection === 'open'}
          messages={messages}
          activeTurnId={activeTurnId}
          errorBanner={errorBanner}
          onDismissError={() => setErrorBanner(null)}
          onSendText={handleSendText}
          onCancel={handleCancel}
          audioUnlocked={audioUnlocked}
          onUnlockAudio={handleUnlockAudio}
          voiceInputMode={voiceInputMode}
          onVoiceInputModeChange={setVoiceInputMode}
          vadActive={vadActive}
          pttRecording={pttRecording}
          micLevel={micLevel}
          onPttStart={() => void pttRef.current?.begin()}
          onPttEnd={() => pttRef.current?.end()}
        />
      </section>

      <FactsDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onHistoryCleared={() => setMessages([])}
        backchannelEnabled={backchannelEnabled}
        onToggleBackchannel={() => setBackchannelEnabled((v) => !v)}
        proactiveEnabled={proactiveEnabled}
        onToggleProactive={() => setProactiveEnabled((v) => !v)}
        onProactiveEnabledChange={setProactiveEnabled}
        proactiveIdleMinutes={proactiveIdleMinutes}
        onProactiveIdleMinutesChange={setProactiveIdleMinutes}
        sceneOverride={sceneOverride}
        onSceneOverrideChange={setSceneOverride}
        avatarModelUrl={avatarModelUrl}
        onAvatarModelUrlChange={setAvatarModelUrl}
        onCompanionNameChange={setCompanionName}
      />
    </main>
  );
}
