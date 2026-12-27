import asyncio
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
import json
import re

from .security import BridgeError, strict_json

HEADER_BYTES = 2048
DATA_BYTES = 128 * 1024
PAYLOAD_BYTES = 128 * 1024
EVENT_TYPE = re.compile(r"[a-z][a-z0-9-]{0,63}")


class ProtocolError(BridgeError):
    def __init__(self, code="provider_protocol"):
        super().__init__(502, code)


@dataclass(frozen=True)
class Event:
    type: str
    data: dict = field(default_factory=dict)
    payload: bytes = b""


async def read_event(reader, *, data_limit=DATA_BYTES, payload_limit=PAYLOAD_BYTES):
    try:
        line = await reader.readuntil(b"\n")
        header = strict_json(line)
        if not isinstance(header, dict) or not EVENT_TYPE.fullmatch(header.get("type", "")):
            raise ValueError("invalid event type")
        data = header.get("data", {})
        if not isinstance(data, dict):
            raise ValueError("invalid inline data")
        data_length = header.get("data_length", 0)
        payload_length = header.get("payload_length", 0)
        for size, limit in ((data_length, data_limit), (payload_length, payload_limit)):
            if type(size) is not int or not 0 <= size <= limit:
                raise ValueError("invalid frame size")
        if data_length:
            extra_data = strict_json(await reader.readexactly(data_length))
            if not isinstance(extra_data, dict) or data.keys() & extra_data.keys():
                raise ValueError("ambiguous event data")
            data.update(extra_data)
        payload = await reader.readexactly(payload_length)
        return Event(header["type"], data, payload)
    except asyncio.IncompleteReadError:
        raise ProtocolError("provider_incomplete") from None
    except (ValueError, TypeError, RecursionError, asyncio.LimitOverrunError):
        raise ProtocolError() from None


async def write_event(writer, event):
    header = {"type": event.type}
    data = b""
    if event.data:
        data = json.dumps(event.data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        header["data_length"] = len(data)
    if event.payload:
        header["payload_length"] = len(event.payload)
    writer.writelines((json.dumps(header).encode("ascii") + b"\n", data, event.payload))
    await writer.drain()


@asynccontextmanager
async def connection(endpoint, timeout_ms):
    try:
        async with asyncio.timeout(timeout_ms / 1000):
            reader, writer = await asyncio.open_connection(endpoint.host, endpoint.port, limit=HEADER_BYTES)
    except OSError:
        raise BridgeError(503, "provider_unavailable") from None
    try:
        yield reader, writer
    except OSError:
        raise ProtocolError("provider_incomplete") from None
    finally:
        # Abort drops any queued output and closes even when the peer stopped reading.
        writer.transport.abort()
        with suppress(OSError):
            await writer.wait_closed()
