import time

from .audio import STT_RATE, elapsed_ms
from .protocol import Event, ProtocolError, read_event, write_event
from .security import BridgeError
from .provider import german


async def transcribe(provider, language, pcm, timings):
    audio = {"rate": STT_RATE, "width": 2, "channels": 1}
    async with provider.operation() as (reader, writer, complete):
        await write_event(writer, Event("transcribe", {"name": provider.profile, "language": language}))
        await write_event(writer, Event("audio-start", audio))
        for offset in range(0, len(pcm), 3200):
            await write_event(writer, Event("audio-chunk", audio, pcm[offset:offset + 3200]))
        await write_event(writer, Event("audio-stop"))
        start = time.monotonic()
        event = await read_event(reader, data_limit=16384, payload_limit=0)
        if event.type != "transcript":
            raise ProtocolError("provider_rejected" if event.type == "error" else "provider_protocol")
        complete()
        timings["transcriptMs"] = elapsed_ms(start)
        text = event.data.get("text")
        detected = event.data.get("language")
        if not isinstance(text, str) or (detected is not None and not german(detected)):
            raise ProtocolError()
        try:
            text.encode("utf-8")
        except UnicodeError:
            raise ProtocolError() from None
        text = text.strip()
        if not text:
            raise BridgeError(422, "empty_transcript")
        result = {"text": text, "final": True}
        if detected is not None:
            result["language"] = language
        return result
