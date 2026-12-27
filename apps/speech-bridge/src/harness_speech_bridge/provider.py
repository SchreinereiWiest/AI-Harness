import asyncio
from contextlib import asynccontextmanager
import os
import tempfile
import time

from .config import VERSION_ID
from .protocol import Event, ProtocolError, connection, read_event, write_event
from .security import BridgeError


def german(code):
    return isinstance(code, str) and code.replace("_", "-").lower() in ("de", "de-de", "de-at", "de-ch")


def version(record):
    value = record.get("version")
    if value is not None and (not isinstance(value, str) or not VERSION_ID.fullmatch(value)):
        raise ProtocolError()
    return value


class Provider:
    def __init__(self, kind, settings):
        self.kind = kind
        self.endpoint = getattr(settings, kind)
        self.limits = settings.limits
        self.runtime_dir = settings.runtime_dir
        self.capacity = getattr(self.limits, f"{kind}_concurrency")
        self.pin = getattr(settings, f"{kind}_version")
        self.active = 0
        self.quarantined = any(self.runtime_dir.glob(f"{kind}-*"))
        self.discovery = asyncio.Lock()
        self.cache_until = 0
        self.cached = None
        self.domain, self.program, self.collection, self.profile = (
            ("asr", "faster-whisper", "models", settings.model) if kind == "stt"
            else ("tts", "piper", "voices", settings.voice)
        )
        self.streaming_flag = "supports_transcript_streaming" if kind == "stt" else "supports_synthesize_streaming"

    def admit(self):
        if self.quarantined:
            raise BridgeError(503, "provider_quarantined")
        if self.active >= self.capacity:
            raise BridgeError(429, "capacity_exceeded")
        self.active += 1

    async def readiness(self):
        # Callers are bounded by the HTTP admission limits. Only one discovery runs per provider.
        async with self.discovery:
            if self.quarantined:
                return {"status": "unavailable", "reason": "provider_quarantined"}
            if time.monotonic() >= self.cache_until:
                try:
                    async with asyncio.timeout(self.limits.discovery_timeout_ms / 1000):
                        self.cached = await self.describe()
                except TimeoutError:
                    self.cached = {"status": "unavailable", "reason": "provider_timeout"}
                except BridgeError as error:
                    self.cached = {"status": "unavailable", "reason": error.code}
                self.cache_until = time.monotonic() + self.limits.discovery_cache_seconds
            return self.cached

    async def describe(self):
        async with connection(self.endpoint, self.limits.connect_timeout_ms) as (reader, writer):
            await write_event(writer, Event("describe"))
            info = await read_event(reader, payload_limit=0)
        programs = info.data.get(self.domain)
        if info.type != "info" or not isinstance(programs, list):
            raise ProtocolError()
        if not programs or not isinstance(programs[0], dict):
            raise BridgeError(503, "profile_unavailable")
        # Wyoming uses the first program of each domain unless a separate program is selected.
        program = programs[0]
        if program.get("name") != self.program or program.get("installed") is not True:
            raise BridgeError(503, "profile_unavailable")
        program_version = version(program)
        if self.pin is not None and self.pin != program_version:
            raise BridgeError(503, "profile_unavailable")
        profiles = program.get(self.collection)
        if not isinstance(profiles, list) or not all(isinstance(item, dict) for item in profiles):
            raise ProtocolError()
        matches = [item for item in profiles if item.get("name") == self.profile]
        if len(matches) != 1 or matches[0].get("installed") is not True:
            raise BridgeError(503, "profile_unavailable")
        profile = matches[0]
        languages = profile.get("languages")
        if not isinstance(languages, list) or not all(isinstance(code, str) for code in languages):
            raise ProtocolError()
        if not any(map(german, languages)):
            raise BridgeError(503, "profile_unavailable")
        streaming = program.get(self.streaming_flag)
        if self.streaming_flag in program and type(streaming) is not bool:
            raise ProtocolError()
        return {
            "status": "ready", "program": self.program, "programVersion": program_version,
            "profileVersion": version(profile), "providerAdvertisesStreaming": streaming,
        }

    @asynccontextmanager
    async def operation(self):
        readiness = await self.readiness()
        if readiness["status"] != "ready":
            reason = readiness["reason"]
            raise BridgeError(504 if reason == "provider_timeout" else 503, reason)
        try:
            async with connection(self.endpoint, self.limits.connect_timeout_ms) as (reader, writer):
                if self.quarantined:
                    raise BridgeError(503, "provider_quarantined")
                fd, marker = tempfile.mkstemp(prefix=f"{self.kind}-", dir=self.runtime_dir)
                os.close(fd)
                try:
                    yield reader, writer, lambda: os.unlink(marker)
                finally:
                    # No terminal acknowledgement means the model may still have work queued.
                    if os.path.exists(marker):
                        self.quarantined = True
        except (BridgeError, TimeoutError):
            self.cache_until = 0
            raise
