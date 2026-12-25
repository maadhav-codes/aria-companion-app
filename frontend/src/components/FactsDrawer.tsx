import {
  ArrowDown,
  ArrowUp,
  Brain,
  Loader2,
  Pencil,
  Play,
  SlidersHorizontal,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { SCENE_LABEL, SCENE_LIST, type SceneOverride } from '../lib/timeOfDay';
import type {
  AppSettingsResponse,
  AvatarModelOption,
  Fact,
  FactsResponse,
  KokoroVoiceOption,
  SessionSummary,
  SummariesResponse,
} from '../types/ws';

const REPLY_LENGTH_PRESETS: Array<{
  id: 'concise' | 'balanced' | 'detailed';
  label: string;
  voiceTokens: number;
  textTokens: number;
}> = [
  { id: 'concise', label: 'Concise', voiceTokens: 100, textTokens: 256 },
  { id: 'balanced', label: 'Balanced', voiceTokens: 150, textTokens: 512 },
  { id: 'detailed', label: 'Detailed', voiceTokens: 260, textTokens: 900 },
];

function inferReplyLength(
  voiceTokens: number,
  textTokens: number,
): 'concise' | 'balanced' | 'detailed' {
  if (voiceTokens <= 115 && textTokens <= 320) return 'concise';
  if (voiceTokens >= 210 || textTokens >= 720) return 'detailed';
  return 'balanced';
}

const FALLBACK_VOICES: KokoroVoiceOption[] = [
  { id: 'af_heart', label: 'Heart (US · warm)', accent: 'en-us' },
  { id: 'af_bella', label: 'Bella (US · bright)', accent: 'en-us' },
  { id: 'af_sarah', label: 'Sarah (US · calm)', accent: 'en-us' },
  { id: 'af_sky', label: 'Sky (US · airy)', accent: 'en-us' },
  { id: 'bf_emma', label: 'Emma (UK · gentle)', accent: 'en-gb' },
  { id: 'bf_isabella', label: 'Isabella (UK · crisp)', accent: 'en-gb' },
];

interface FactsDrawerProps {
  open: boolean;
  onClose: () => void;
  onHistoryCleared: () => void;
  backchannelEnabled: boolean;
  onToggleBackchannel: () => void;
  proactiveEnabled: boolean;
  onToggleProactive: () => void;
  onProactiveEnabledChange: (enabled: boolean) => void;
  proactiveIdleMinutes: number;
  onProactiveIdleMinutesChange: (minutes: number) => void;
  sceneOverride: SceneOverride;
  onSceneOverrideChange: (scene: SceneOverride) => void;
  avatarModelUrl: string;
  onAvatarModelUrlChange: (url: string) => void;
  onCompanionNameChange: (name: string) => void;
}

function estimateFactListTokens(facts: Fact[]): number {
  if (facts.length === 0) return 0;
  const block = '  Known facts:\n' + facts.map((f) => `    - ${f.fact}`).join('\n');
  return Math.ceil(block.length / 3.0);
}

function countExcludedFacts(facts: Fact[], budget: number): number {
  const ordered = [...facts].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const lines = ['  Known facts:'];
  let excluded = 0;
  for (const item of ordered) {
    const candidate = [...lines, `    - ${item.fact}`].join('\n');
    if (Math.ceil(candidate.length / 3.0) <= budget) {
      lines.push(`    - ${item.fact}`);
    } else {
      excluded += 1;
    }
  }
  return excluded;
}

async function readApiError(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: { message?: string } };
    return data.error?.message || `Request failed (${res.status})`;
  } catch {
    return `Request failed (${res.status})`;
  }
}

type DrawerTab = 'persona' | 'memory' | 'scene';

const DRAWER_TABS: Array<{ id: DrawerTab; label: string }> = [
  { id: 'persona', label: 'Persona' },
  { id: 'memory', label: 'Memory' },
  { id: 'scene', label: 'Scene & Audio' },
];

export function FactsDrawer({
  open,
  onClose,
  onHistoryCleared,
  backchannelEnabled,
  onToggleBackchannel,
  proactiveEnabled,
  onToggleProactive,
  onProactiveEnabledChange,
  proactiveIdleMinutes,
  onProactiveIdleMinutesChange,
  sceneOverride,
  onSceneOverrideChange,
  avatarModelUrl,
  onAvatarModelUrlChange,
  onCompanionNameChange,
}: FactsDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [activeTab, setActiveTab] = useState<DrawerTab>('persona');
  const [confirmAction, setConfirmAction] = useState<'history' | 'facts' | null>(null);
  const [sceneStatus, setSceneStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [modelStatus, setModelStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [availableModels, setAvailableModels] = useState<AvatarModelOption[]>([]);
  const savedSettingsRef = useRef({
    companion_name: 'Aria',
    user_name: 'Friend',
    tts_voice: 'af_heart',
    avatar_model_url: avatarModelUrl,
  });
  const [facts, setFacts] = useState<Fact[]>([]);
  const [summaries, setSummaries] = useState<SessionSummary[]>([]);
  const [tokenUsage, setTokenUsage] = useState(0);
  const [tokenBudget, setTokenBudget] = useState(350);
  const [newFact, setNewFact] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingText, setEditingText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [companionName, setCompanionName] = useState('Aria');
  const [userName, setUserName] = useState('Friend');
  const [greetingAwayHours, setGreetingAwayHours] = useState<number>(6);
  const [replyLength, setReplyLength] = useState<'concise' | 'balanced' | 'detailed'>('balanced');
  const [idleMinutesDraft, setIdleMinutesDraft] = useState<number>(proactiveIdleMinutes);
  const [ttsVoice, setTtsVoice] = useState('af_heart');
  const [availableVoices, setAvailableVoices] = useState<KokoroVoiceOption[]>(FALLBACK_VOICES);
  const [previewState, setPreviewState] = useState<'idle' | 'loading' | 'playing'>('idle');
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);

  const stopPreview = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewState('idle');
  }, []);

  const handlePreviewVoice = async () => {
    if (previewState === 'playing' || previewState === 'loading') {
      stopPreview();
      return;
    }
    setPreviewError(null);
    setPreviewState('loading');
    try {
      const res = await fetch('/api/voice-preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voice: ttsVoice }),
      });
      if (!res.ok) {
        setPreviewError(await readApiError(res));
        setPreviewState('idle');
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      previewUrlRef.current = url;
      previewAudioRef.current = audio;
      audio.onended = () => {
        stopPreview();
      };
      audio.onerror = () => {
        setPreviewError('Could not play voice preview.');
        stopPreview();
      };
      setPreviewState('playing');
      await audio.play();
    } catch {
      setPreviewError('Voice preview failed.');
      stopPreview();
    }
  };

  const loadSettings = useCallback(async () => {
    setSettingsError(null);
    try {
      const res = await fetch('/api/settings');
      if (!res.ok) return;
      const data = (await res.json()) as AppSettingsResponse;
      setCompanionName(data.companion_name);
      setUserName(data.user_name);
      setGreetingAwayHours(data.greeting_away_hours);
      setReplyLength(inferReplyLength(data.num_predict_voice, data.num_predict_text));
      setIdleMinutesDraft(data.proactive_idle_minutes);
      onProactiveIdleMinutesChange(data.proactive_idle_minutes);
      onProactiveEnabledChange(data.proactive_enabled);
      setTtsVoice(data.tts_voice);
      savedSettingsRef.current = {
        companion_name: data.companion_name,
        user_name: data.user_name,
        tts_voice: data.tts_voice,
        avatar_model_url: data.avatar_model_url,
      };
      if (data.available_voices.length > 0) {
        setAvailableVoices(data.available_voices);
      }
      if (Array.isArray(data.available_models) && data.available_models.length > 0) {
        setAvailableModels(data.available_models);
      }
      if (data.avatar_model_url) {
        onAvatarModelUrlChange(data.avatar_model_url);
      }
      onCompanionNameChange(data.companion_name);
    } catch {
      // Keep local defaults if settings endpoint is temporarily unreachable.
    }
  }, [
    onAvatarModelUrlChange,
    onCompanionNameChange,
    onProactiveEnabledChange,
    onProactiveIdleMinutesChange,
  ]);

  const loadFacts = useCallback(async () => {
    setError(null);
    const [factsRes, summariesRes] = await Promise.all([
      fetch('/api/facts'),
      fetch('/api/summaries'),
    ]);
    if (!factsRes.ok) {
      setError(await readApiError(factsRes));
      return;
    }
    const data = (await factsRes.json()) as FactsResponse;
    setFacts(data.facts);
    setTokenUsage(data.token_usage);
    setTokenBudget(data.token_budget);
    if (summariesRes.ok) {
      const sdata = (await summariesRes.json()) as SummariesResponse;
      setSummaries(sdata.summaries);
    }
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
      setConfirmAction(null);
      setSceneStatus('idle');
      setModelStatus('idle');
      void loadSettings();
      void loadFacts();
    } else if (dialog.open) {
      stopPreview();
      setConfirmAction(null);
      dialog.close();
    }
  }, [open, loadFacts, loadSettings, stopPreview]);

  useEffect(() => () => stopPreview(), [stopPreview]);

  const handleSaveSettings = async (e: FormEvent) => {
    e.preventDefault();
    setSettingsSaving(true);
    setSettingsError(null);
    setSettingsNotice(null);
    const lengthPreset =
      REPLY_LENGTH_PRESETS.find((p) => p.id === replyLength) ?? REPLY_LENGTH_PRESETS[1];
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companion_name: companionName.trim(),
          user_name: userName.trim(),
          greeting_away_hours: Math.min(72, Math.max(0.5, Number(greetingAwayHours) || 6)),
          num_predict_voice: lengthPreset.voiceTokens,
          num_predict_text: lengthPreset.textTokens,
          proactive_enabled: proactiveEnabled,
          proactive_idle_minutes: Math.min(120, Math.max(1, Number(idleMinutesDraft) || 10)),
          tts_voice: ttsVoice,
          scene_override: sceneOverride,
          avatar_model_url: avatarModelUrl,
        }),
      });
      if (!res.ok) {
        setSettingsError(await readApiError(res));
        return;
      }
      const data = (await res.json()) as AppSettingsResponse;
      setCompanionName(data.companion_name);
      setUserName(data.user_name);
      setGreetingAwayHours(data.greeting_away_hours);
      setReplyLength(inferReplyLength(data.num_predict_voice, data.num_predict_text));
      setIdleMinutesDraft(data.proactive_idle_minutes);
      onProactiveIdleMinutesChange(data.proactive_idle_minutes);
      setTtsVoice(data.tts_voice);
      savedSettingsRef.current = {
        companion_name: data.companion_name,
        user_name: data.user_name,
        tts_voice: data.tts_voice,
        avatar_model_url: data.avatar_model_url,
      };
      onCompanionNameChange(data.companion_name);
      onSceneOverrideChange(data.scene_override);
      if (data.avatar_model_url) {
        onAvatarModelUrlChange(data.avatar_model_url);
      }
      setSettingsNotice('Saved — takes effect on next reply.');
    } catch {
      setSettingsError('Could not save settings.');
    } finally {
      setSettingsSaving(false);
    }
  };

  const handleSelectScene = async (opt: SceneOverride) => {
    onSceneOverrideChange(opt);
    setSceneStatus('saving');
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...savedSettingsRef.current,
          scene_override: opt,
        }),
      });
      if (!res.ok) {
        setSceneStatus('error');
        return;
      }
      setSceneStatus('saved');
    } catch {
      setSceneStatus('error');
    }
  };

  const handleSelectModel = async (url: string) => {
    onAvatarModelUrlChange(url);
    savedSettingsRef.current = {
      ...savedSettingsRef.current,
      avatar_model_url: url,
    };
    setModelStatus('saving');
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...savedSettingsRef.current,
          scene_override: sceneOverride,
          avatar_model_url: url,
        }),
      });
      if (!res.ok) {
        setModelStatus('error');
        return;
      }
      setModelStatus('saved');
    } catch {
      setModelStatus('error');
    }
  };

  // Fallback light-dismiss for browsers without native <dialog closedby="any"> support
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;

    const handleClick = (event: MouseEvent) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) {
        dialog.close();
      }
    };
    dialog.addEventListener('click', handleClick);
    return () => dialog.removeEventListener('click', handleClick);
  }, []);

  const handleAddFact = async (e: FormEvent) => {
    e.preventDefault();
    const text = newFact.trim();
    if (!text) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/facts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fact: text }),
      });
      if (!res.ok) {
        setError(await readApiError(res));
        return;
      }
      setNewFact('');
      await loadFacts();
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEdit = async (fact: Fact) => {
    const text = editingText.trim();
    if (!text) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/facts/${fact.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fact: text, sort_order: fact.sort_order }),
      });
      if (!res.ok) {
        setError(await readApiError(res));
        return;
      }
      setEditingId(null);
      setEditingText('');
      await loadFacts();
    } finally {
      setBusy(false);
    }
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= facts.length) return;
    const a = facts[index];
    const b = facts[target];
    setBusy(true);
    setError(null);
    try {
      const orderA = b.sort_order === a.sort_order ? target : b.sort_order;
      const orderB = b.sort_order === a.sort_order ? index : a.sort_order;
      const [r1, r2] = await Promise.all([
        fetch(`/api/facts/${a.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fact: a.fact, sort_order: orderA }),
        }),
        fetch(`/api/facts/${b.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fact: b.fact, sort_order: orderB }),
        }),
      ]);
      if (!r1.ok || !r2.ok) {
        setError('Failed to reorder facts.');
        return;
      }
      await loadFacts();
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteFact = async (factId: number) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/facts/${factId}`, { method: 'DELETE' });
      if (!res.ok) {
        setError(await readApiError(res));
        return;
      }
      await loadFacts();
    } finally {
      setBusy(false);
    }
  };

  const handleClearFacts = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/facts', { method: 'DELETE' });
      if (!res.ok) {
        setError(await readApiError(res));
        return;
      }
      await loadFacts();
      setNotice('All facts cleared.');
      setConfirmAction(null);
    } finally {
      setBusy(false);
    }
  };

  const handleClearHistory = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/messages', { method: 'DELETE' });
      if (!res.ok) {
        setError(await readApiError(res));
        return;
      }
      onHistoryCleared();
      setNotice('Chat history cleared (facts kept).');
      setConfirmAction(null);
    } finally {
      setBusy(false);
    }
  };

  const handleExport = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/export');
      if (!res.ok) {
        setError(await readApiError(res));
        return;
      }
      const data: unknown = await res.json();
      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `aria-export-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice('Exported JSON download.');
    } finally {
      setBusy(false);
    }
  };

  const effectiveTokens = Math.max(tokenUsage, estimateFactListTokens(facts));
  const pct = Math.min(100, Math.round((effectiveTokens / Math.max(1, tokenBudget)) * 100));
  const excludedCount = countExcludedFacts(facts, tokenBudget);
  const overBudget = effectiveTokens > tokenBudget;

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="facts-drawer-title"
      onClose={() => {
        if (open) onClose();
      }}
      className="facts-drawer m-0 ml-auto h-dvh max-h-dvh w-full max-w-md border-l border-white/10 bg-zinc-950/85 p-0 text-zinc-100 shadow-2xl backdrop-blur-xl"
    >
      <div className="flex h-full flex-col">
        {/* Header */}
        <header className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <h1
            id="facts-drawer-title"
            className="text-[15px] font-semibold tracking-tight text-zinc-100"
          >
            Settings &amp; Memory
          </h1>
          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
            aria-label="Close settings drawer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </header>

        {/* Tabs */}
        <div
          role="tablist"
          aria-label="Settings sections"
          className="grid grid-cols-3 gap-1 border-b border-white/10 px-4 py-2"
        >
          {DRAWER_TABS.map((tab) => {
            const selected = activeTab === tab.id;
            const Icon =
              tab.id === 'persona' ? Sparkles : tab.id === 'memory' ? Brain : SlidersHorizontal;
            return (
              <button
                key={tab.id}
                id={`settings-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`settings-panel-${tab.id}`}
                onClick={() => {
                  setActiveTab(tab.id);
                  setConfirmAction(null);
                }}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] font-medium transition ${
                  selected
                    ? 'bg-white/12 text-white shadow-sm'
                    : 'text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Scrollable tab panel */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {activeTab === 'persona' && (
            <div role="tabpanel" id="settings-panel-persona" aria-labelledby="settings-tab-persona">
              {/* Persona & Voice */}
              <form
                onSubmit={(e) => void handleSaveSettings(e)}
                aria-label="Persona and voice settings"
                className="space-y-3 px-5 py-4"
              >
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold tracking-wider text-zinc-400 uppercase">
                    Persona &amp; Voice
                  </p>
                  <button
                    type="submit"
                    disabled={settingsSaving || !companionName.trim() || !userName.trim()}
                    className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition hover:bg-[var(--accent-hover)] disabled:opacity-40"
                  >
                    {settingsSaving ? 'Saving…' : 'Save'}
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <label className="block space-y-1">
                    <span className="text-xs text-zinc-400">Companion name</span>
                    <input
                      type="text"
                      maxLength={40}
                      value={companionName}
                      onChange={(e) => {
                        setCompanionName(e.target.value);
                        setSettingsNotice(null);
                      }}
                      className="w-full rounded-lg border border-white/12 bg-white/[0.05] px-2.5 py-1.5 text-[13.5px] text-zinc-100 focus:border-[var(--accent-border)] focus:outline-none"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs text-zinc-400">Your name</span>
                    <input
                      type="text"
                      maxLength={40}
                      value={userName}
                      onChange={(e) => {
                        setUserName(e.target.value);
                        setSettingsNotice(null);
                      }}
                      className="w-full rounded-lg border border-white/12 bg-white/[0.05] px-2.5 py-1.5 text-[13.5px] text-zinc-100 focus:border-[var(--accent-border)] focus:outline-none"
                    />
                  </label>
                </div>

                <div className="space-y-1">
                  <span className="block text-xs text-zinc-400">Kokoro voice</span>
                  <div className="flex items-center gap-2">
                    <select
                      aria-label="Kokoro voice"
                      value={ttsVoice}
                      onChange={(e) => {
                        stopPreview();
                        setPreviewError(null);
                        setTtsVoice(e.target.value);
                        setSettingsNotice(null);
                      }}
                      className="min-w-0 flex-1 rounded-lg border border-white/12 bg-white/[0.05] px-2.5 py-1.5 text-[13.5px] text-zinc-100 focus:border-[var(--accent-border)] focus:outline-none"
                    >
                      {availableVoices.map((v) => (
                        <option key={v.id} value={v.id} className="bg-zinc-900 text-zinc-100">
                          {v.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => void handlePreviewVoice()}
                      aria-label={
                        previewState === 'playing' ? 'Stop voice preview' : 'Preview voice'
                      }
                      title={previewState === 'playing' ? 'Stop preview' : 'Preview voice'}
                      className="inline-flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-lg border border-white/12 bg-white/[0.05] text-zinc-200 transition hover:bg-white/[0.12] hover:text-white"
                    >
                      {previewState === 'loading' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      ) : previewState === 'playing' ? (
                        <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                      ) : (
                        <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                  {previewError ? <p className="text-xs text-rose-400">{previewError}</p> : null}
                </div>

                {/* Reply length */}
                <div className="space-y-1.5">
                  <span className="block text-xs text-zinc-400">Reply length</span>
                  <div
                    role="group"
                    aria-label="Reply length"
                    className="grid grid-cols-3 gap-1 rounded-lg border border-white/10 bg-white/[0.03] p-1"
                  >
                    {REPLY_LENGTH_PRESETS.map((preset) => {
                      const active = replyLength === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            setReplyLength(preset.id);
                            setSettingsNotice(null);
                          }}
                          className={`rounded-md px-2 py-1 text-xs font-medium transition ${
                            active
                              ? 'bg-[var(--accent)] text-white shadow-sm'
                              : 'text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200'
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Away greeting threshold */}
                <label className="block space-y-1">
                  <span className="text-xs text-zinc-400">Away greeting threshold (hours)</span>
                  <input
                    type="number"
                    min={0.5}
                    max={72}
                    step={0.5}
                    value={greetingAwayHours}
                    onChange={(e) => {
                      setGreetingAwayHours(Number(e.target.value));
                      setSettingsNotice(null);
                    }}
                    className="w-full rounded-lg border border-white/12 bg-white/[0.05] px-2.5 py-1.5 text-[13.5px] text-zinc-100 focus:border-[var(--accent-border)] focus:outline-none"
                  />
                </label>

                {/* Proactive check-ins */}
                <div className="space-y-2.5 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[13.5px] font-medium text-zinc-100">Proactive check-ins</p>
                      <p className="text-xs text-zinc-400">Start a conversation when idle</p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={proactiveEnabled}
                      onClick={() => {
                        onToggleProactive();
                        setSettingsNotice(null);
                      }}
                      aria-label="Toggle proactive check-ins"
                      className={`relative h-6 w-11 shrink-0 rounded-full border transition ${
                        proactiveEnabled
                          ? 'border-[var(--accent-border)] bg-[var(--accent)]'
                          : 'border-white/15 bg-white/10'
                      }`}
                    >
                      <span
                        className={`block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                          proactiveEnabled ? 'translate-x-5' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>
                  <label
                    className={`flex items-center justify-between gap-3 text-xs ${
                      proactiveEnabled ? 'text-zinc-300' : 'text-zinc-500'
                    }`}
                  >
                    <span>Idle delay (minutes)</span>
                    <input
                      type="number"
                      min={1}
                      max={120}
                      step={1}
                      disabled={!proactiveEnabled}
                      value={idleMinutesDraft}
                      onChange={(e) => {
                        setIdleMinutesDraft(Number(e.target.value));
                        setSettingsNotice(null);
                      }}
                      className="w-20 rounded-lg border border-white/12 bg-white/[0.05] px-2 py-1 text-right text-[13px] text-zinc-100 focus:border-[var(--accent-border)] focus:outline-none disabled:opacity-40"
                    />
                  </label>
                </div>

                {settingsError ? <p className="text-xs text-rose-400">{settingsError}</p> : null}
                {settingsNotice ? (
                  <p className="text-xs text-emerald-400">{settingsNotice}</p>
                ) : null}
              </form>
            </div>
          )}

          {activeTab === 'scene' && (
            <div
              role="tabpanel"
              id="settings-panel-scene"
              aria-labelledby="settings-tab-scene"
              className="space-y-4 px-5 py-4"
            >
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold tracking-wider text-zinc-400 uppercase">
                    Background scene
                  </p>
                  <span
                    className={`text-xs ${
                      sceneStatus === 'saved'
                        ? 'text-emerald-400'
                        : sceneStatus === 'error'
                          ? 'text-amber-400'
                          : 'text-zinc-400'
                    }`}
                  >
                    {sceneStatus === 'saving'
                      ? 'Saving…'
                      : sceneStatus === 'saved'
                        ? 'Saved'
                        : sceneStatus === 'error'
                          ? 'Local only'
                          : 'Applies immediately'}
                  </span>
                </div>
                <div
                  className="flex flex-wrap gap-1 rounded-xl border border-white/10 bg-white/[0.04] p-1"
                  role="group"
                  aria-label="Background scene"
                >
                  {(['auto', ...SCENE_LIST] as SceneOverride[]).map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => void handleSelectScene(opt)}
                      aria-pressed={sceneOverride === opt}
                      className={`flex-1 rounded-lg px-2 py-1.5 text-xs font-medium transition ${
                        sceneOverride === opt
                          ? 'bg-[var(--accent-solid-85)] text-white shadow-sm'
                          : 'text-zinc-300 hover:bg-white/[0.08] hover:text-white'
                      }`}
                    >
                      {SCENE_LABEL[opt]}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-zinc-400">
                  {sceneStatus === 'error'
                    ? 'Applied locally — could not sync to server.'
                    : 'Scene changes take effect and save immediately.'}
                </p>
              </div>

              <div className="space-y-1.5 border-t border-white/10 pt-4">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="avatar-model-select"
                    className="text-xs font-semibold tracking-wider text-zinc-400 uppercase"
                  >
                    Avatar model
                  </label>
                  <span
                    className={`text-xs ${
                      modelStatus === 'saved'
                        ? 'text-emerald-400'
                        : modelStatus === 'error'
                          ? 'text-amber-400'
                          : 'text-zinc-400'
                    }`}
                  >
                    {modelStatus === 'saving'
                      ? 'Saving…'
                      : modelStatus === 'saved'
                        ? 'Saved'
                        : modelStatus === 'error'
                          ? 'Local only'
                          : 'Applies immediately'}
                  </span>
                </div>
                <select
                  id="avatar-model-select"
                  value={avatarModelUrl}
                  onChange={(e) => void handleSelectModel(e.target.value)}
                  className="w-full rounded-lg border border-white/12 bg-white/[0.05] px-2.5 py-2 text-[13.5px] text-zinc-100 focus:border-[var(--accent-border)] focus:outline-none"
                >
                  {(availableModels.length > 0
                    ? availableModels
                    : [
                        {
                          id: 'current',
                          label: avatarModelUrl.split('/').slice(-2, -1)[0] || 'Default',
                          url: avatarModelUrl,
                        },
                      ]
                  ).map((m) => (
                    <option key={m.url} value={m.url} className="bg-zinc-900 text-zinc-100">
                      {m.label}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-zinc-400">
                  {modelStatus === 'error'
                    ? 'Applied locally — could not sync to server.'
                    : 'Switch between installed Live2D models to test them.'}
                </p>
              </div>

              {/* Preferences */}
              <section
                aria-label="Companion preferences"
                className="space-y-2 border-t border-white/10 pt-4"
              >
                <p className="text-xs font-semibold tracking-wider text-zinc-400 uppercase">
                  Companion
                </p>
                <div className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-3">
                  <div className="min-w-0">
                    <p className="text-[13.5px] font-medium text-zinc-100">Thinking cues</p>
                    <p className="text-xs text-zinc-400">
                      Subtle mm/hmm sounds while thinking (never overlaps voice)
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={backchannelEnabled}
                    onClick={onToggleBackchannel}
                    className={`relative h-6 w-11 shrink-0 rounded-full border transition ${
                      backchannelEnabled
                        ? 'border-[var(--accent-border)] bg-[var(--accent)]'
                        : 'border-white/15 bg-white/10'
                    }`}
                    aria-label="Toggle thinking cues"
                  >
                    <span
                      className={`block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                        backchannelEnabled ? 'translate-x-5' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>
                <div className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-3">
                  <div className="min-w-0">
                    <p className="text-[13.5px] font-medium text-zinc-100">Proactive check-ins</p>
                    <p className="text-xs text-zinc-400">
                      Check in after {proactiveIdleMinutes} min idle
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={proactiveEnabled}
                    onClick={onToggleProactive}
                    className={`relative h-6 w-11 shrink-0 rounded-full border transition ${
                      proactiveEnabled
                        ? 'border-[var(--accent-border)] bg-[var(--accent)]'
                        : 'border-white/15 bg-white/10'
                    }`}
                    aria-label="Toggle proactive check-ins"
                  >
                    <span
                      className={`block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                        proactiveEnabled ? 'translate-x-5' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>
              </section>
            </div>
          )}

          {activeTab === 'memory' && (
            <div role="tabpanel" id="settings-panel-memory" aria-labelledby="settings-tab-memory">
              {/* Token budget bar */}
              <div className="border-b border-white/10 px-5 py-3.5">
                <p className="mb-2 text-xs text-zinc-400">
                  Aria automatically extracts facts and session summaries in the background when
                  idle.
                </p>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-zinc-400">Token budget</span>
                  <span className={overBudget ? 'font-medium text-amber-400' : 'text-zinc-300'}>
                    {effectiveTokens} / {tokenBudget} tokens ({facts.length}/50 facts)
                  </span>
                </div>
                <div className="mt-2 h-2 overflow-hidden rounded-full bg-white/10">
                  <div
                    className={`h-full transition-all ${overBudget ? 'bg-amber-500' : 'bg-[var(--accent)]'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                {summaries.length > 0 && (
                  <div className="mt-3 rounded-xl border border-white/10 bg-white/[0.04] p-3">
                    <p className="text-xs font-medium text-zinc-200">Recent sessions</p>
                    <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-zinc-400">
                      {summaries.slice(0, 3).map((s) => (
                        <li key={s.session_id} className="leading-snug">
                          {s.summary}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {overBudget ? (
                  <p className="mt-2 text-xs text-amber-300">
                    Over budget: {excludedCount} lowest-priority fact
                    {excludedCount === 1 ? '' : 's'} will be excluded from prompts. Reorder or
                    shorten facts to include all.
                  </p>
                ) : null}
              </div>

              {/* Add fact */}
              <form
                onSubmit={(e) => {
                  void handleAddFact(e);
                }}
                className="border-b border-white/10 px-5 py-3"
              >
                <label htmlFor="new-fact-input" className="sr-only">
                  Add a fact about you
                </label>
                <div className="flex gap-2">
                  <input
                    id="new-fact-input"
                    type="text"
                    maxLength={200}
                    value={newFact}
                    onChange={(e) => setNewFact(e.target.value)}
                    placeholder="e.g., Lives in Ranchi, drinks black coffee"
                    className="flex-1 rounded-lg border border-white/12 bg-white/[0.05] px-3 py-1.5 text-[13.5px] text-zinc-100 placeholder:text-zinc-400/75 focus:border-[var(--accent-border)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busy || !newFact.trim()}
                    className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[var(--accent-hover)] disabled:opacity-40"
                  >
                    Add
                  </button>
                </div>
                {error ? <p className="mt-2 text-xs text-rose-400">{error}</p> : null}
                {notice ? <p className="mt-2 text-xs text-emerald-400">{notice}</p> : null}
              </form>

              {/* Facts list */}
              <div className="space-y-2 px-5 py-3">
                {facts.length === 0 ? (
                  <p className="py-8 text-center text-xs text-zinc-400">
                    No saved facts yet. Add facts above so Aria knows them naturally.
                  </p>
                ) : (
                  facts.map((fact, idx) => (
                    <div
                      key={fact.id}
                      className="rounded-xl border border-white/10 bg-white/[0.04] p-3 text-[13.5px]"
                    >
                      {editingId === fact.id ? (
                        <div className="space-y-2">
                          <input
                            type="text"
                            maxLength={200}
                            value={editingText}
                            onChange={(e) => setEditingText(e.target.value)}
                            className="w-full rounded-lg border border-white/12 bg-white/[0.06] px-2.5 py-1.5 text-[13.5px] text-zinc-100 focus:border-[var(--accent-border)] focus:outline-none"
                          />
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingId(null);
                                setEditingText('');
                              }}
                              className="rounded-md px-2.5 py-1 text-xs text-zinc-300 transition hover:bg-white/10 hover:text-white"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={busy || !editingText.trim()}
                              onClick={() => void handleSaveEdit(fact)}
                              className="rounded-md bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-white transition hover:bg-[var(--accent-hover)] disabled:opacity-40"
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-start justify-between gap-2">
                          <p className="break-words text-zinc-100">{fact.fact}</p>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={busy || idx === 0}
                              onClick={() => void handleMove(idx, -1)}
                              className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100 disabled:opacity-30"
                              title="Move up (higher priority)"
                              aria-label="Move fact up"
                            >
                              <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              disabled={busy || idx === facts.length - 1}
                              onClick={() => void handleMove(idx, 1)}
                              className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100 disabled:opacity-30"
                              title="Move down (lower priority)"
                              aria-label="Move fact down"
                            >
                              <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setEditingId(fact.id);
                                setEditingText(fact.fact);
                              }}
                              className="rounded p-1 text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100"
                              title="Edit fact"
                              aria-label="Edit fact"
                            >
                              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleDeleteFact(fact.id)}
                              className="rounded p-1 text-rose-400 transition hover:bg-rose-500/15"
                              aria-label="Delete fact"
                            >
                              <X className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer actions */}
        <footer className="border-t border-white/10 px-5 py-3">
          {confirmAction ? (
            <div className="space-y-2.5" role="alertdialog" aria-label="Confirm destructive action">
              <p className="text-xs text-zinc-200">
                {confirmAction === 'history'
                  ? 'Clear all chat history? Saved facts will be kept.'
                  : 'Delete all saved facts? This cannot be undone.'}
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmAction(null)}
                  className="rounded-lg border border-white/12 bg-white/[0.05] px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] disabled:opacity-40"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void (confirmAction === 'history' ? handleClearHistory() : handleClearFacts())
                  }
                  className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-rose-500 disabled:opacity-40"
                >
                  {confirmAction === 'history' ? 'Confirm Clear History' : 'Confirm Clear Facts'}
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleExport()}
                className="rounded-lg border border-white/12 bg-white/[0.04] px-2.5 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.09] disabled:opacity-40"
              >
                Export JSON
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmAction('history')}
                className="rounded-lg border border-white/12 bg-white/[0.04] px-2.5 py-2 text-xs font-medium text-rose-300/90 transition hover:border-rose-500/40 hover:bg-rose-500/15 disabled:opacity-40"
              >
                Clear History
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmAction('facts')}
                className="rounded-lg border border-rose-500/35 bg-rose-500/12 px-2.5 py-2 text-xs font-medium text-rose-300 transition hover:bg-rose-500/22 disabled:opacity-40"
              >
                Clear Facts
              </button>
            </div>
          )}
        </footer>
      </div>
    </dialog>
  );
}
