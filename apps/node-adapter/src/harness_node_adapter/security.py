import hashlib
import hmac
import ipaddress
import json
import re
import ssl
import uuid
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp.abc import AbstractResolver

MAX_INPUT = 32 * 1024
MAX_REQUEST = 128 * 1024
MAX_REPLY = 512 * 1024
MODEL_PATH = "/api/agent-gateway/v1/chat/completions"
TOOL_PATH = "/api/agent-gateway/tools/"
DEMO_TOOLS = frozenset({"demo_status", "demo_draft"})
APP_TOOLS = frozenset({"cp_daily_briefing", "cp_project_status", "cp_customer_search", "cp_own_tasks", "cp_team_tasks",
                       "cp_own_calendar", "cp_company_calendar", "cp_projects", "cp_customer_draft", "cp_project_draft", "cp_task_draft", "cp_measurement_draft", "cp_project_commit",
                       "design_search", "design_tags", "design_image", "design_similar", "design_briefing",
                       "design_import_prepare", "design_import_review", "home_state", "home_forecast", "home_light_draft", "home_light_set",
                       "design_library_metadata", "design_library_search", "design_tag_draft", "design_import_manifest",
                       "trading_watchlists", "trading_watchlist_entries", "trading_instruments", "trading_reference_quote",
                       "trading_portfolios", "trading_portfolio_positions", "trading_analysis", "trading_strategies", "trading_notes"})
TOOLS = DEMO_TOOLS | APP_TOOLS
APP_APPROVALS = frozenset({"cp_customer_draft", "cp_project_draft", "cp_task_draft", "cp_measurement_draft", "cp_project_commit", "design_tag_draft", "design_import_manifest", "design_import_review", "home_light_draft", "home_light_set"})
TERMINAL = frozenset({"completed", "failed", "cancelled", "interrupted", "unknown"})
ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
ALIAS = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
HEX = re.compile(r"[a-f0-9]{64}")


class Refusal(Exception):
    def __init__(self, status=400, code="invalid_request"):
        self.status = status
        self.code = code
        super().__init__(code)


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def fingerprint(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def strict_json(data):
    def object_pairs(values):
        result = dict(values)
        if len(result) != len(values):
            raise ValueError("duplicate key")
        return result

    def reject_constant(_value):
        raise ValueError("invalid number")

    try:
        # Validate UTF-8 before JSON decoding, then reject unpaired Unicode escapes.
        value = json.loads(data.decode("utf-8") if isinstance(data, bytes) else data,
                           object_pairs_hook=object_pairs, parse_constant=reject_constant)
        canonical(value)
        return value
    except (ValueError, UnicodeError, RecursionError, TypeError):
        raise Refusal() from None


def bearer(headers, expected):
    value = single(headers, "Authorization")
    if not value or not hmac.compare_digest(value.encode(), ("Bearer " + expected).encode()):
        raise Refusal(403, "forbidden")


def single(headers, name):
    values = headers.getall(name, [])
    if len(values) != 1 or len(values[0]) > 512:
        return None
    return values[0]


def run_key(value):
    try:
        parsed = uuid.UUID(value)
        if parsed.variant == uuid.RFC_4122 and str(parsed) == value:
            return value
    except (ValueError, TypeError, AttributeError):
        pass
    raise Refusal()


def valid_id(value):
    return isinstance(value, str) and ID.fullmatch(value) is not None


def token_from(path):
    value = path.read_text(encoding="ascii").strip()
    if not HEX.fullmatch(value):
        raise ValueError("invalid service credential")
    return value


class PinnedResolver(AbstractResolver):
    def __init__(self, host, address):
        self.host = host
        self.address = address

    async def resolve(self, host, port=0, family=0):
        import socket
        if host != self.host:
            raise OSError("unapproved host")
        return [{"hostname": host, "host": self.address, "port": port, "family": socket.AF_INET,
                 "proto": socket.IPPROTO_TCP, "flags": socket.AI_NUMERICHOST}]

    async def close(self):
        pass


@dataclass(frozen=True)
class Settings:
    alias: str
    gateway_url: str
    gateway_ip: str
    tools: tuple[str, ...]
    timeout: int
    context: int
    output: int
    model_calls: int
    tool_calls: int
    listen: str
    port: int
    state: Path
    run_dir: Path
    ca: Path
    text_approved: bool
    tools_approved: bool
    manifest_key: Path | None = None
    signed_application_tools: bool = False

    @classmethod
    def load(cls, path):
        data = strict_json(path.read_bytes())
        optional = {"manifest_key", "signed_application_tools"}
        expected = set(cls.__dataclass_fields__) - optional
        if not isinstance(data, dict) or not expected <= set(data) <= expected | optional:
            raise ValueError("invalid adapter configuration")
        parsed = urlsplit(data["gateway_url"])
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or
                parsed.path or parsed.query or parsed.fragment or not parsed.port):
            raise ValueError("gateway must be an HTTPS origin with an explicit port")
        ip = ipaddress.IPv4Address(data["gateway_ip"])
        if ip != ipaddress.IPv4Address("127.0.0.1"):
            raise ValueError("gateway must use IPv4 loopback")
        try:
            numeric = ipaddress.ip_address(parsed.hostname)
        except ValueError:
            numeric = None
        if numeric is not None and numeric != ip:
            raise ValueError("gateway IP does not match the origin")
        tools = tuple(data["tools"])
        signed_tools = data.get("signed_application_tools", False)
        listen = data["listen"]
        if (not ALIAS.fullmatch(data["alias"]) or listen not in ("127.0.0.1", "::1") or
                not set(tools) <= TOOLS or len(tools) != len(set(tools)) or
                type(data["text_approved"]) is not bool or type(data["tools_approved"]) is not bool or
                type(signed_tools) is not bool or
                (signed_tools and not data.get("manifest_key")) or
                ((tools or signed_tools) and not (data["text_approved"] and data["tools_approved"]))):
            raise ValueError("invalid model or tool policy")
        for field, low, high in (("port", 1024, 65535), ("timeout", 30, 900), ("context", 64000, 65536),
                                 ("output", 64, 8192), ("model_calls", 1, 12), ("tool_calls", 0, 8)):
            if type(data[field]) is not int or not low <= data[field] <= high:
                raise ValueError("invalid adapter limit")
        if data["output"] >= data["context"] or bool(tools or signed_tools) != bool(data["tool_calls"]):
            raise ValueError("invalid context or tool budget")
        data["tools"] = tools
        for key in ("state", "run_dir", "ca"):
            data[key] = Path(data[key])
            if not data[key].is_absolute():
                raise ValueError("invalid path")
        if data.get("manifest_key") is not None:
            data["manifest_key"] = Path(data["manifest_key"])
            if not data["manifest_key"].is_absolute() or not data["manifest_key"].is_file():
                raise ValueError("invalid manifest verification key")
        return cls(**data)

    def tls(self):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_verify_locations(cafile=self.ca)
        return context


async def read_bounded(source, limit=MAX_REPLY):
    data = bytearray()
    async for chunk in source.iter_chunked(16384):
        if len(data) + len(chunk) > limit:
            raise Refusal(502, "body_limit")
        data.extend(chunk)
    return bytes(data)
