import time

from .audio import PCM, PCM_RATES, elapsed_ms
from .protocol import Event, ProtocolError, read_event, write_event
from .security import BridgeError

MAX_TTS_EVENTS = 8192
MAX_DRAIN_BYTES = 8 * 1024 * 1024


def event_format(event):
    rate, width, channels = (event.data.get(key) for key in ("rate", "width", "channels"))
    if (any(type(value) is not int for value in (rate, width, channels))
            or rate not in PCM_RATES or width != 2 or channels not in (1, 2)):
        raise ProtocolError()
    return PCM(rate, channels)


async def synthesize(provider, text, timings):
    async with provider.operation() as (reader, writer, complete):
        start = time.monotonic()
        await write_event(writer, Event("synthesize", {"text": text, "voice": {"name": provider.profile}}))
        event = await read_event(reader, data_limit=2048, payload_limit=0)
        if event.type != "audio-start":
            if event.type == "audio-stop":
                complete()
            raise ProtocolError("provider_rejected" if event.type == "error" else "provider_protocol")
        audio_format = event_format(event)
        pcm = bytearray()
        total_bytes = 0
        max_bytes = provider.limits.tts_audio_seconds * audio_format.rate * audio_format.frame_bytes
        for _ in range(MAX_TTS_EVENTS):
            event = await read_event(reader, data_limit=2048)
            if event.type == "audio-stop" and not event.payload:
                complete()
                timings["synthesisMs"] = elapsed_ms(start)
                timings["audioDurationMs"] = audio_format.duration_ms(total_bytes)
                if total_bytes > max_bytes:
                    raise BridgeError(413, "audio_too_long")
                if not pcm:
                    raise ProtocolError("provider_incomplete")
                return audio_format, pcm
            if event.type != "audio-chunk":
                raise ProtocolError("provider_rejected" if event.type == "error" else "provider_protocol")
            if event_format(event) != audio_format or not event.payload or len(event.payload) % audio_format.frame_bytes:
                raise ProtocolError()
            if not total_bytes:
                timings["firstAudioChunkMs"] = elapsed_ms(start)
            total_bytes += len(event.payload)
            if total_bytes > MAX_DRAIN_BYTES:
                raise BridgeError(413, "audio_too_long")
            if total_bytes <= max_bytes:
                pcm.extend(event.payload)
        raise ProtocolError("provider_incomplete")
