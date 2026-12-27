import asyncio
from contextlib import suppress
from dataclasses import dataclass
import struct
import time

from .security import BridgeError

WAV_HEADER = struct.Struct("<4sI4s4sIHHIIHH4sI")
PCM_RATES = frozenset((8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000))
STT_RATE = 16000
STT_FRAME_BYTES = 2


@dataclass(frozen=True)
class PCM:
    rate: int
    channels: int

    @property
    def frame_bytes(self):
        return self.channels * 2

    def duration_ms(self, size):
        return round(size * 1000 / (self.rate * self.frame_bytes))


def wav_pcm(body, max_seconds):
    if len(body) < WAV_HEADER.size:
        raise BridgeError(415, "invalid_wav")
    riff, size, wave, fmt, fmt_size, encoding, channels, rate, byte_rate, align, bits, data, length = (
        WAV_HEADER.unpack_from(body)
    )
    if ((riff, wave, fmt, data) != (b"RIFF", b"WAVE", b"fmt ", b"data")
            or (fmt_size, encoding, bits) != (16, 1, 16)
            or rate not in PCM_RATES or channels not in (1, 2)):
        raise BridgeError(415, "invalid_wav")
    audio_format = PCM(rate, channels)
    if (size != len(body) - 8 or length != len(body) - WAV_HEADER.size or not length
            or align != audio_format.frame_bytes or byte_rate != rate * align or length % align):
        raise BridgeError(415, "invalid_wav")
    if length > max_seconds * byte_rate:
        raise BridgeError(413, "audio_too_long")
    return audio_format, memoryview(body)[WAV_HEADER.size:]


def wav_response(audio_format, data):
    rate, channels, align = audio_format.rate, audio_format.channels, audio_format.frame_bytes
    return WAV_HEADER.pack(
        b"RIFF", 36 + len(data), b"WAVE", b"fmt ", 16, 1, channels, rate, rate * align, align, 16,
        b"data", len(data),
    ) + data


def elapsed_ms(start):
    return round((time.monotonic() - start) * 1000, 2)


async def normalize(ffmpeg, audio_format, pcm, max_seconds):
    # The validated RIFF header stays in Python. FFmpeg only receives raw PCM through a pipe.
    spawn = asyncio.create_task(asyncio.create_subprocess_exec(
        ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-max_alloc", "16777216",
        "-protocol_whitelist", "pipe", "-threads", "1", "-filter_threads", "1",
        "-f", "s16le", "-ar", str(audio_format.rate), "-ac", str(audio_format.channels), "-i", "pipe:0",
        "-map", "0:a:0", "-c:a", "pcm_s16le", "-ar", str(STT_RATE), "-ac", "1", "-f", "s16le", "pipe:1",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        env={"LC_ALL": "C"}, limit=65536,
    ))
    process = None
    feed = None
    output = bytearray()
    limit = max_seconds * STT_RATE * STT_FRAME_BYTES

    async def write_pcm():
        for start in range(0, len(pcm), 65536):
            process.stdin.write(pcm[start:start + 65536])
            await process.stdin.drain()
        process.stdin.close()

    try:
        # If cancellation races creation, the finally block still gets the child's handle.
        process = await asyncio.shield(spawn)
        feed = asyncio.create_task(write_pcm())
        while chunk := await process.stdout.read(65536):
            if len(output) + len(chunk) > limit:
                raise BridgeError(413, "audio_too_long")
            output.extend(chunk)
        await feed
        if await process.wait() or not output or len(output) % STT_FRAME_BYTES:
            raise BridgeError(502, "decoder_failed")
        return output
    except OSError:
        raise BridgeError(502, "decoder_failed") from None
    finally:
        if process is None:
            with suppress(OSError):
                process = await spawn
        if process is not None:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            if feed is not None:
                feed.cancel()
                await asyncio.gather(feed, return_exceptions=True)
            process.stdin.close()
            while await process.stdout.read(65536):
                pass
            await process.wait()
