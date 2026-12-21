import { useCallback, useEffect, useRef, useState } from 'react';
import { AvatarCanvas, type AvatarHandle } from './components/AvatarCanvas';
import { ChatPanel, type ChatMessage } from './components/ChatPanel';
import { FactsDrawer } from './components/FactsDrawer';
import { StatusBadges, type ComponentStatuses } from './components/StatusBadges';
import { AriaWsClient, type ConnectionState } from './lib/wsClient';
import type { InteractionMode, ServerMessage } from './types/ws';

export default function App() {
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [statuses, setStatuses] = useState<ComponentStatuses>({
    ollama: 'loading',
    stt: 'loading',
    tts: 'loading',
  });
  const [mode, setMode] = useState<InteractionMode>('text2text');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [activeTurnId, setActiveTurnId] = useState<number | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const clientRef = useRef<AriaWsClient | null>(null);
  const avatarRef = useRef<AvatarHandle | null>(null);
  const pendingEmotionRef = useRef<string | undefined>(undefined);

  const handleServerMessage = useCallback((msg: ServerMessage) => {
    switch (msg.type) {
      case 'status':
        setStatuses({ ollama: msg.ollama, stt: msg.stt, tts: msg.tts });
        return;

      case 'transcript':
        setMessages((prev) => [
          ...prev,
          { id: `user-${msg.turnId}`, role: 'user', content: msg.text, status: 'completed' },
        ]);
        return;

      case 'emotion':
        pendingEmotionRef.current = msg.tag;
        if (msg.seq === null) {
          avatarRef.current?.setEmotion(msg.tag);
        }
        setMessages((prev) => {
          const targetId = `asst-${msg.turnId}`;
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
          const targetId = `asst-${msg.turnId}`;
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
      case 'audio_done':
        return;

      case 'done':
        pendingEmotionRef.current = undefined;
        setActiveTurnId(null);
        if (msg.status === 'cancelled') {
          avatarRef.current?.setState('idle');
        } else {
          avatarRef.current?.setState('idle');
          avatarRef.current?.notifyAudioQueueEmpty();
        }
        setMessages((prev) => {
          const targetId = `asst-${msg.turnId}`;
          return prev.map((m) => (m.id === targetId ? { ...m, status: msg.status } : m));
        });
        return;

      case 'error':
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

  useEffect(() => {
    const client = new AriaWsClient({
      onConnectionChange: (state) => {
        setConnection(state);
        if (state === 'closed') {
          setActiveTurnId(null);
        }
      },
      onMessage: handleServerMessage,
      onAudioFrame: (frame) => {
        // Phase 6 wires AudioPlayer; ack immediately for now so server flow-control never stalls.
        client.sendAudioAck(frame.turnId, frame.seq);
      },
      onProtocolMismatch: (version) => {
        setErrorBanner(`Protocol version mismatch: server=${version}, client=1.`);
      },
    });
    clientRef.current = client;
    client.connect();

    return () => {
      client.disconnect();
      clientRef.current = null;
    };
  }, [handleServerMessage]);

  const handleSendText = (text: string) => {
    const client = clientRef.current;
    if (!client || mode === 'speech2speech') return;
    setErrorBanner(null);
    const turnId = client.sendTextInput(text, mode);
    if (turnId === null) {
      setErrorBanner('Not connected to server.');
      return;
    }
    setActiveTurnId(turnId);
    avatarRef.current?.setState('thinking');
    setMessages((prev) => [
      ...prev,
      { id: `user-${turnId}`, role: 'user', content: text, status: 'completed' },
    ]);
  };

  const handleCancel = () => {
    clientRef.current?.sendCancel();
    avatarRef.current?.cancelNeutralReset();
    avatarRef.current?.setState('idle');
  };

  return (
    <main className="flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100">
      {/* Left pane: Live2D Hiyori viewport */}
      <section
        className="relative hidden flex-1 border-r border-zinc-800/80 bg-gradient-to-b from-zinc-900/40 via-zinc-950 to-zinc-950 md:flex"
        aria-label="Avatar viewport"
      >
        <AvatarCanvas ref={avatarRef} />
      </section>

      {/* Right pane: Chat & Controls */}
      <section className="flex h-full w-full flex-col md:w-[440px] md:max-w-[45vw]">
        <header className="flex items-center justify-between gap-2 border-b border-zinc-800/80 px-4 py-3">
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="text-base font-semibold tracking-tight text-zinc-100">Aria</h1>
            <StatusBadges connection={connection} statuses={statuses} />
          </div>
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="shrink-0 rounded-lg border border-zinc-700/80 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
          >
            Facts
          </button>
        </header>

        <ChatPanel
          mode={mode}
          onModeChange={setMode}
          statuses={statuses}
          connected={connection === 'open'}
          messages={messages}
          activeTurnId={activeTurnId}
          errorBanner={errorBanner}
          onDismissError={() => setErrorBanner(null)}
          onSendText={handleSendText}
          onCancel={handleCancel}
        />
      </section>

      <FactsDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onHistoryCleared={() => setMessages([])}
      />
    </main>
  );
}
