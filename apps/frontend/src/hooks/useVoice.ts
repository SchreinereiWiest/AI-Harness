import { useEffect, useRef, useState } from 'react'
import type { VoiceStatus } from '@ai-harness/shared'
import { api } from '../api'

function wave(chunks: Float32Array[], rate: number) {
  const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const signal = new Float32Array(size)
  let offset = 0
  for (const chunk of chunks) { signal.set(chunk, offset); offset += chunk.length }
  const stride = rate / 16000
  const frames = Math.floor(size / stride)
  const buffer = new ArrayBuffer(44 + frames * 2)
  const view = new DataView(buffer)
  const ascii = (at: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i))
  }
  ascii(0, 'RIFF'); view.setUint32(4, buffer.byteLength - 8, true); ascii(8, 'WAVEfmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true)
  view.setUint16(32, 2, true); view.setUint16(34, 16, true)
  ascii(36, 'data'); view.setUint32(40, frames * 2, true)
  for (let frame = 0; frame < frames; frame++) {
    const begin = Math.floor(frame * stride)
    const end = Math.max(begin + 1, Math.floor((frame + 1) * stride))
    let total = 0
    for (let i = begin; i < end; i++) total += signal[i]
    view.setInt16(44 + frame * 2, Math.max(-1, Math.min(1, total / (end - begin))) * 32767, true)
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

type Capture = {
  context: AudioContext; stream: MediaStream; node: AudioWorkletNode; chunks: Float32Array[];
  timer: ReturnType<typeof setTimeout>; rate: number;
}

export function useVoice(chat: string, capability?: VoiceStatus) {
  const [stage, setStage] = useState<'idle' | 'permission' | 'recording' | 'transcribing' | 'loading' | 'speaking' | 'stopped'>('idle')
  const [level, setLevel] = useState(0)
  const [error, setError] = useState<unknown>()
  const [message, setMessage] = useState<string>()
  const [volume, setVolume] = useState(1)
  const volumeRef = useRef(1)
  const audio = useRef<HTMLAudioElement>(null)
  const operation = useRef<AbortController>(null)
  const recording = useRef<Capture>(null)
  const objectUrl = useRef<string>(null)

  function releaseCapture() {
    const current = recording.current
    if (!current) return null
    recording.current = null
    clearTimeout(current.timer)
    current.node.port.onmessage = null
    current.node.disconnect()
    current.stream.getTracks().forEach((track) => track.stop())
    void current.context.close().catch(() => undefined)
    return current
  }

  function clearAudio() {
    const player = audio.current
    if (player) { player.pause(); player.removeAttribute('src'); player.load() }
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current)
    objectUrl.current = null
  }

  function clean() {
    operation.current?.abort()
    operation.current = null
    releaseCapture()
    clearAudio()
  }

  function stop() {
    clean()
    setStage('stopped')
    setLevel(0)
  }

  const cleanup = useRef(clean)
  useEffect(() => {
    const dispose = cleanup.current
    const stopUnsafe = () => { dispose(); setStage('stopped'); setLevel(0) }
    const hide = () => { if (document.visibilityState === 'hidden') stopUnsafe() }
    window.addEventListener('offline', stopUnsafe)
    window.addEventListener('pagehide', stopUnsafe)
    document.addEventListener('visibilitychange', hide)
    return () => {
      dispose()
      window.removeEventListener('offline', stopUnsafe)
      window.removeEventListener('pagehide', stopUnsafe)
      document.removeEventListener('visibilitychange', hide)
    }
  }, [])

  useEffect(() => {
    if (stage !== 'recording' && stage !== 'transcribing') return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [stage])

  async function finish(receive: (value: string, id: string) => void) {
    const capture = releaseCapture()
    const active = operation.current
    if (!capture || !active) return
    setLevel(0)
    setStage('transcribing')
    try {
      const result = await api.transcribe(chat, crypto.randomUUID(), wave(capture.chunks, capture.rate), active.signal)
      if (!active.signal.aborted) { receive(result.text, result.voiceId); setStage('idle') }
    } catch (cause) {
      if (!active.signal.aborted) { setError(cause); setStage('stopped') }
    } finally { if (operation.current === active) operation.current = null }
  }

  async function record(receive: (value: string, id: string) => void) {
    if (!capability?.stt || !navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
      setMessage('Das Mikrofon ist in diesem Browser oder auf dieser Verbindung nicht verfügbar.')
      return
    }
    clean()
    setError(undefined)
    setMessage(undefined)
    setStage('permission')
    const controller = new AbortController()
    operation.current = controller
    let stream: MediaStream | undefined
    let context: AudioContext | undefined
    try {
      context = new AudioContext()
      void context.resume().catch(() => undefined)
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true }, video: false })
      if (controller.signal.aborted) {
        stream.getTracks().forEach((track) => track.stop())
        await context.close()
        return
      }
      await context.audioWorklet.addModule('/pcm-capture.js')
      controller.signal.throwIfAborted()
      await context.resume()
      controller.signal.throwIfAborted()
      const node = new AudioWorkletNode(context, 'harness-pcm-capture', { numberOfOutputs: 0 })
      const chunks: Float32Array[] = []
      const bound = Math.min(capability.maxSeconds, (capability.maxBytes - 44) / 32000)
      const rate = context.sampleRate
      let length = 0
      let lastLevel = 0
      node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (controller.signal.aborted || !recording.current) return
        const packet = event.data.slice(0, Math.max(0, Math.floor(rate * bound) - length))
        if (packet.length) chunks.push(packet)
        length += packet.length
        if (performance.now() - lastLevel >= 90) {
          setLevel(Math.min(1, Math.max(0, ...packet.map(Math.abs)) * 2))
          lastLevel = performance.now()
        }
        if (length >= Math.floor(rate * bound)) void finish(receive)
      }
      recording.current = { node, context, stream, chunks, rate, timer: setTimeout(() => void finish(receive), bound * 1000) }
      context.createMediaStreamSource(stream).connect(node)
      setStage('recording')
    } catch (cause) {
      stream?.getTracks().forEach((track) => track.stop())
      if (context?.state !== 'closed') await context?.close().catch(() => undefined)
      if (!controller.signal.aborted) {
        setMessage(cause instanceof DOMException && cause.name === 'NotAllowedError' ? 'Mikrofonzugriff wurde verweigert.' :
          'Das Mikrofon konnte nicht geöffnet werden.')
        setStage('stopped')
      }
    }
  }

  async function play(turn: string, preferred?: string) {
    if (!capability?.tts || !audio.current || !navigator.onLine) return
    clean()
    setError(undefined)
    setMessage(undefined)
    setStage('loading')
    const controller = new AbortController()
    operation.current = controller
    const signal = controller.signal
    try {
      const { count, voice } = await api.speechPhrases(turn, signal)
      for (let part = 0; part < count; part++) {
        const sound = await api.speechPhrase(turn, part, preferred === voice ? preferred : voice, signal)
        signal.throwIfAborted()
        const player = audio.current
        if (!player) return
        clearAudio()
        objectUrl.current = URL.createObjectURL(sound)
        player.src = objectUrl.current
        player.volume = volumeRef.current
        setStage('speaking')
        await new Promise<void>((resolve, reject) => {
          const abort = () => complete(signal.reason)
          const ended = () => complete()
          const failed = () => complete(player.error ?? new Error('Audio playback failed.'))
          function complete(error?: unknown) {
            signal.removeEventListener('abort', abort)
            player!.removeEventListener('ended', ended)
            player!.removeEventListener('error', failed)
            if (error) reject(error); else resolve()
          }
          signal.addEventListener('abort', abort, { once: true })
          player.addEventListener('ended', ended)
          player.addEventListener('error', failed)
          void player.play().catch(complete)
        })
      }
      setStage('idle')
    } catch (cause) {
      if (!signal.aborted) {
        if (cause instanceof DOMException && cause.name === 'NotAllowedError') setMessage('Der Browser hat die Wiedergabe blockiert. Starte sie über „Vorlesen“.')
        else setError(cause)
        setStage('stopped')
      }
    } finally {
      if (operation.current === controller) { operation.current = null; clearAudio() }
    }
  }

  return { audio, stage, level, volume, error, message, record, finish, stop, play, setVolume(value: number) {
    volumeRef.current = value
    setVolume(value)
    if (audio.current) audio.current.volume = value
  } }
}
