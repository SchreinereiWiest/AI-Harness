import asyncio
import json
from dataclasses import dataclass


@dataclass
class Frame:
    type: str
    data: dict
    payload: bytes


def frame(event_type, data=None, pcm=b""):
    # Deliberately independent of the bridge codec.
    data = json.dumps(data, ensure_ascii=False).encode() if data is not None else b""
    header = {"type": event_type, "data_length": len(data), "payload_length": len(pcm)}
    return json.dumps(header).encode() + b"\n" + data + pcm


async def read_frame(reader):
    header = json.loads(await reader.readline())
    data = json.loads(await reader.readexactly(header["data_length"])) if header.get("data_length") else {}
    return Frame(header["type"], data, await reader.readexactly(header.get("payload_length", 0)))


class MockWyoming:
    def __init__(self, kind):
        self.kind = kind
        self.server = None
        self.jobs = 0
        self.discoveries = 0
        self.connections = set()
        self.started = asyncio.Event()
        self.disconnected = asyncio.Event()
        self.behavior = "normal"
        self.requests = []
        self.audio_format = {"rate": 22050, "width": 2, "channels": 1}
        self.transcript = {"text": "Grüße aus dem Test.", "language": "de"}
        if kind == "stt":
            self.info = {"asr": [{"name": "faster-whisper", "installed": True, "version": "1.2.3",
                                 "supports_transcript_streaming": False,
                                 "models": [{"name": "small-int8", "installed": True, "languages": ["de", "en"]}]}]}
        else:
            self.info = {"tts": [{"name": "piper", "installed": True, "version": "4.5.6",
                                 "supports_synthesize_streaming": True,
                                 "voices": [{"name": "de_DE-thorsten-medium", "installed": True, "languages": ["de_DE"]},
                                            {"name": "another-voice", "installed": True, "languages": ["de"],
                                             "speakers": [{"name": "private-profile"}]}]}]}

    async def start(self):
        self.server = await asyncio.start_server(self.handle, "127.0.0.1", 0)
        return self.server.sockets[0].getsockname()[1]

    async def stop(self):
        self.server.close()
        await self.server.wait_closed()
        for writer in tuple(self.connections):
            writer.transport.abort()
        while self.connections:
            await asyncio.sleep(0)

    async def handle(self, reader, writer):
        self.connections.add(writer)
        try:
            request = await read_frame(reader)
            if request.type == "describe":
                self.discoveries += 1
                info = frame("info", self.info)
                for offset in range(0, len(info), 31):
                    writer.write(info[offset:offset + 31])
                    await writer.drain()
                    await asyncio.sleep(0)
                return
            self.jobs += 1
            self.requests.append(request)
            if self.kind == "stt":
                while True:
                    event = await read_frame(reader)
                    self.requests.append(event)
                    if event.type == "audio-stop":
                        break
            self.started.set()
            if self.behavior == "wait":
                await reader.read(1)
                self.disconnected.set()
                return
            if self.behavior == "unexpected":
                writer.write(frame("transcript-chunk", {"text": "nur ein Teil"}))
            elif self.behavior == "error":
                writer.write(frame("error", {"text": "provider-private-content"}))
            elif self.kind == "stt":
                if self.behavior != "incomplete":
                    writer.write(frame("transcript", self.transcript))
            else:
                self.write_audio(writer)
            await writer.drain()
        except (json.JSONDecodeError, ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except ConnectionError:
                pass
            self.connections.discard(writer)

    def write_audio(self, writer):
        pcm = b"\x05\x01" * (22050 if self.behavior == "too_long" else 2205)
        chunk_format = self.audio_format | {"rate": 16000} if self.behavior == "mismatch" else self.audio_format
        writer.write(frame("audio-start", self.audio_format)
                     + frame("audio-chunk", self.audio_format, pcm)
                     + frame("audio-chunk", chunk_format, pcm))
        if self.behavior != "incomplete":
            writer.write(frame("audio-stop"))
