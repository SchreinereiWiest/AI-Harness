from dataclasses import dataclass, fields
from pathlib import Path
import re

from .security import read_file, strict_json

LOOPBACK = ("127.0.0.1", "::1")
ARTIFACT = re.compile(r"[A-Za-z0-9_.-]{1,128}")
VERSION_ID = re.compile(r"[A-Za-z0-9_.+-]{1,128}")


def bounded_int(value, lower, upper):
    if type(value) is not int or not lower <= value <= upper:
        raise ValueError("integer outside configured bounds")


@dataclass(frozen=True)
class Endpoint:
    host: str
    port: int

    def __post_init__(self):
        if self.host not in LOOPBACK:
            raise ValueError("loopback required")
        bounded_int(self.port, 1024, 65535)

    @property
    def authority(self):
        host = f"[{self.host}]" if ":" in self.host else self.host
        return f"{host}:{self.port}"


@dataclass(frozen=True)
class Limits:
    stt_upload_bytes: int = 8 * 1024 * 1024
    stt_audio_seconds: int = 30
    tts_text_chars: int = 1000
    tts_audio_seconds: int = 30
    stt_concurrency: int = 1
    tts_concurrency: int = 1
    request_timeout_seconds: int = 30
    connect_timeout_ms: int = 1000
    discovery_timeout_ms: int = 2000
    discovery_cache_seconds: int = 15

    def __post_init__(self):
        bounds = (
            (44, 8 * 1024 * 1024), (1, 30), (1, 1000), (1, 30), (1, 4), (1, 4),
            (1, 60), (50, 5000), (50, 5000), (1, 60),
        )
        for field, (lower, upper) in zip(fields(self), bounds, strict=True):
            bounded_int(getattr(self, field.name), lower, upper)
        if self.connect_timeout_ms > self.discovery_timeout_ms:
            raise ValueError("connect timeout exceeds discovery budget")


@dataclass(frozen=True)
class Settings:
    listener: Endpoint
    stt: Endpoint
    tts: Endpoint
    runtime_dir: Path
    model: str = "small-int8"
    voice: str = "de_DE-thorsten-medium"
    language: str = "de"
    stt_version: str | None = None
    tts_version: str | None = None
    limits: Limits = Limits()

    def __post_init__(self):
        if len({self.listener.port, self.stt.port, self.tts.port}) != 3:
            raise ValueError("ports must be distinct")
        if self.language != "de" or not self.runtime_dir.is_absolute():
            raise ValueError("German and an absolute runtime path are required")
        if not all(isinstance(item, str) and ARTIFACT.fullmatch(item) for item in (self.model, self.voice)):
            raise ValueError("invalid model or voice")
        for pin in (self.stt_version, self.tts_version):
            if pin is not None and (not isinstance(pin, str) or not VERSION_ID.fullmatch(pin)):
                raise ValueError("invalid provider version")

    @classmethod
    def load(cls, path):
        raw = strict_json(read_file(path, 8192))
        for key in ("listener", "stt", "tts"):
            raw[key] = Endpoint(**raw[key])
        raw["runtime_dir"] = Path(raw["runtime_dir"])
        raw["limits"] = Limits(**raw.get("limits", {}))
        return cls(**raw)
