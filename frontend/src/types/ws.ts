export type InteractionMode = 'text2text' | 'text2speech' | 'speech2speech';
export type ComponentStatus = 'loading' | 'ready' | 'error';
export type ErrorCode =
  | 'stt_failed'
  | 'stt_empty'
  | 'utterance_too_long'
  | 'ollama_unavailable'
  | 'ollama_timeout'
  | 'tts_failed'
  | 'worker_crashed'
  | 'invalid_message';

export type ClientMessage =
  | { type: 'hello'; sessionId: string }
  | {
      type: 'utterance_start';
      sessionId: string;
      turnId: number;
      mode: 'speech2speech';
      lastSpeechFrameTs: number;
    }
  | {
      type: 'text_input';
      sessionId: string;
      turnId: number;
      text: string;
      mode: 'text2text' | 'text2speech';
    }
  | { type: 'cancel'; sessionId: string; turnId: number }
  | { type: 'audio_ack'; sessionId: string; turnId: number; seq: number }
  | {
      type: 'proactive_request';
      sessionId: string;
      mode: 'text2text' | 'text2speech';
    }
  | { type: 'pong' };

export type ServerMessage =
  | {
      type: 'status';
      protocolVersion: 1;
      ollama: ComponentStatus;
      stt: ComponentStatus;
      tts: ComponentStatus;
    }
  | { type: 'transcript'; sessionId: string; turnId: number; text: string }
  | { type: 'text_delta'; sessionId: string; turnId: number; text: string }
  | {
      type: 'emotion';
      sessionId: string;
      turnId: number;
      tag: string;
      seq: number | null;
    }
  | { type: 'llm_done'; sessionId: string; turnId: number }
  | { type: 'audio_done'; sessionId: string; turnId: number }
  | {
      type: 'done';
      sessionId: string;
      turnId: number;
      status: 'completed' | 'cancelled';
    }
  | {
      type: 'error';
      sessionId: string | null;
      turnId: number | null;
      code: ErrorCode;
      message: string;
    }
  | { type: 'ping' };

export interface Fact {
  id: number;
  fact: string;
  sort_order: number;
  updated_at: number; // unix ms UTC
}

export interface FactsResponse {
  facts: Fact[];
  token_usage: number;
  token_budget: number;
}

export interface HealthResponse {
  ollama: ComponentStatus;
  stt: ComponentStatus;
  tts: ComponentStatus;
  detail: Record<'ollama' | 'stt' | 'tts', string | null>;
}

export interface SessionSummary {
  session_id: string;
  summary: string;
  updated_at: number;
}

export interface SummariesResponse {
  summaries: SessionSummary[];
}

export interface ProactiveSettingsResponse {
  enabled: boolean;
  idle_timeout_minutes: number;
  used_today: string[];
  day_key: string;
}

export interface KokoroVoiceOption {
  id: string;
  label: string;
  accent: string;
}

export interface AvatarModelOption {
  id: string;
  label: string;
  url: string;
}

export interface AppSettingsResponse {
  companion_name: string;
  user_name: string;
  greeting_away_hours: number;
  num_predict_voice: number;
  num_predict_text: number;
  proactive_enabled: boolean;
  proactive_idle_minutes: number;
  tts_voice: string;
  scene_override: 'auto' | 'morning' | 'afternoon' | 'evening' | 'night';
  avatar_model_url: string;
  available_voices: KokoroVoiceOption[];
  available_models: AvatarModelOption[];
}

export interface AppSettingsUpdatePayload {
  companion_name: string;
  user_name: string;
  greeting_away_hours?: number;
  num_predict_voice?: number;
  num_predict_text?: number;
  proactive_enabled?: boolean;
  proactive_idle_minutes?: number;
  tts_voice: string;
  scene_override: 'auto' | 'morning' | 'afternoon' | 'evening' | 'night';
  avatar_model_url?: string;
}
