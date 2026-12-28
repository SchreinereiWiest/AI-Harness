export type SpeechContract = 'speech-bridge-v1'
export type SpeechLanguage = 'de'
export type SpeechAudioRate = 8000 | 11025 | 12000 | 16000 | 22050 | 24000 | 32000 | 44100 | 48000

export interface SpeechHealth {
  status: 'ok'
  service: 'harness-speech-bridge'
  contract: SpeechContract
}

export type SpeechUnavailableReason = 'provider_unavailable' | 'provider_quarantined' | 'provider_timeout'
  | 'profile_unavailable' | 'provider_protocol' | 'provider_incomplete'

interface SpeechProviderReady {
  status: 'ready'
  programVersion: string | null
  profileVersion: string | null
  providerAdvertisesStreaming: boolean | null
  language: SpeechLanguage
}

interface SpeechProviderUnavailable {
  status: 'unavailable'
  reason: SpeechUnavailableReason
  language: null
}

export interface SpeechWavFormat {
  contentType: 'audio/wav'
  encoding: 'pcm_s16le'
  sampleRatesHz: SpeechAudioRate[]
  channels: (1 | 2)[]
}

export interface SpeechLimits {
  stt_upload_bytes: number
  stt_audio_seconds: number
  tts_text_chars: number
  tts_audio_seconds: number
  stt_concurrency: number
  tts_concurrency: number
  request_timeout_seconds: number
  connect_timeout_ms: number
  discovery_timeout_ms: number
  discovery_cache_seconds: number
  tts_json_bytes: number
}

export interface SpeechCapabilities {
  contract: SpeechContract
  version: string
  status: 'ready' | 'degraded' | 'unavailable'
  stt: (SpeechProviderReady & { program: 'faster-whisper', model: string } | SpeechProviderUnavailable & { model: null })
    & { input: SpeechWavFormat, streaming: false }
  tts: (SpeechProviderReady & { program: 'piper', voice: string } | SpeechProviderUnavailable & { voice: null })
    & { output: SpeechWavFormat, streaming: false }
  limits: SpeechLimits
}

export interface SpeechTranscript {
  text: string
  final: true
  language?: SpeechLanguage
  audio: { durationMs: number, sampleRateHz: 16000, channels: 1, encoding: 'pcm_s16le' }
  timings: { decodeMs: number, transcriptMs: number, totalMs: number }
}

export interface SpeechSynthesisInput {
  text: string
  voice?: string
}

export type SpeechErrorCode = SpeechUnavailableReason | 'invalid_http' | 'invalid_body' | 'query_not_allowed'
  | 'unknown_operation' | 'method_not_allowed' | 'unauthorized' | 'unsupported_header' | 'unexpected_body'
  | 'unsupported_content_encoding' | 'unsupported_media_type' | 'invalid_wav' | 'invalid_tts_input'
  | 'voice_not_allowed' | 'body_too_large' | 'audio_too_long' | 'text_too_long' | 'silence' | 'empty_transcript'
  | 'capacity_exceeded' | 'provider_rejected' | 'decoder_failed' | 'request_timeout' | 'internal_error'

export interface SpeechErrorResponse {
  error: { code: SpeechErrorCode }
}

export interface VoiceStatus {
  stt: boolean
  tts: boolean
  voice: string | null
  maxSeconds: number
  maxBytes: number
  admin?: { version: string | null; state: string; latencyMs: number | null; sttSlots: number; ttsSlots: number; timings?: { sttP50: number | null; sttP95: number | null; ttsP50: number | null; ttsP95: number | null } }
}

export interface VoiceStage {
  id: string
  sttMs: number
  ttsMs: number | null
}
