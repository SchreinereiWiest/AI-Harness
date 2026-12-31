import base64
import hashlib
from pathlib import Path
import re
import subprocess
import tempfile
import time
import asyncio
import ssl
from urllib.parse import urlsplit

from aiohttp import ClientError, ClientSession, ClientTimeout, TCPConnector, web

from .security import (APP_APPROVALS, APP_TOOLS, DEMO_TOOLS, MAX_REQUEST, MODEL_PATH, TOOL_PATH, PinnedResolver, Refusal,
                       canonical, read_bounded, single, strict_json, valid_id)
from .run_context import Binding

BINDING = web.AppKey("binding", Binding)


def arguments(value, name="demo_status"):
    if not isinstance(value, dict) or len(canonical(value)) > 4096:
        raise Refusal()
    if name in DEMO_TOOLS:
        if set(value) != {"reference"} or value["reference"] not in ("demo-a", "demo-b"):
            raise Refusal()
    elif name in APP_TOOLS:
        def simple(item):
            return ((isinstance(item, str) and len(item) <= 512) or type(item) in (int, float, bool) or
                    (isinstance(item, list) and len(item) <= 15 and
                     all(isinstance(part, str) and len(part) <= 200 for part in item)))
        def import_items(item):
            return isinstance(item, list) and 1 <= len(item) <= 12 and all(
                isinstance(part, dict) and set(part) == {"name", "contentHash", "byteSize", "mimeType"} and
                isinstance(part["name"], str) and len(part["name"]) <= 100 and
                isinstance(part["contentHash"], str) and re.fullmatch(r"[a-f0-9]{64}", part["contentHash"]) and
                type(part["byteSize"]) is int and part["byteSize"] > 0 and
                part["mimeType"] in ("image/avif", "image/jpeg", "image/png", "image/webp") for part in item)

        if len(value) > 8 or any(len(key) > 64 or not (
                import_items(item) if name == "design_import_manifest" and key == "items" else simple(item))
                for key, item in value.items()):
            raise Refusal()
    else:
        raise Refusal()
    return value


def validate_manifest(raw, allowed):
    if (not isinstance(raw, dict) or set(raw) != {"version", "tools"} or type(raw["version"]) is not int or
            raw["version"] != 1 or not isinstance(raw["tools"], list) or len(raw["tools"]) > min(8, len(allowed)) or
            len(canonical(raw)) > 12288):
        raise Refusal(400, "manifest_invalid")
    tools = {}
    for value in raw["tools"]:
        if not isinstance(value, dict) or set(value) != {"type", "function"} or value["type"] != "function":
            raise Refusal(400, "manifest_invalid")
        spec = value["function"]
        if (not isinstance(spec, dict) or set(spec) != {"name", "description", "parameters"} or
                not isinstance(spec["name"], str) or spec["name"] not in allowed or spec["name"] in tools or
                not isinstance(spec["description"], str) or len(spec["description"]) > 300 or
                not isinstance(spec["parameters"], dict) or spec["parameters"].get("type") != "object" or
                spec["parameters"].get("additionalProperties") is not False):
            raise Refusal(400, "manifest_invalid")
        tools[spec["name"]] = spec
    return tools


def signed_manifest(raw, allowed, key, run, proof):
    def decode(text):
        if not isinstance(text, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", text):
            raise ValueError()
        return base64.b64decode(text + "=" * (-len(text) % 4), altchars=b"-_", validate=True)

    try:
        if (not isinstance(raw, dict) or set(raw) != {"version", "payload", "signature"} or raw["version"] != 2 or
                len(raw["payload"]) > 23500 or len(raw["signature"]) != 86):
            raise ValueError()
        payload = decode(raw["payload"])
        with tempfile.TemporaryDirectory() as work:
            message, signature = Path(work) / "manifest", Path(work) / "signature"
            message.write_bytes(payload)
            signature.write_bytes(decode(raw["signature"]))
            subprocess.run(("openssl", "pkeyutl", "-verify", "-pubin", "-inkey", str(key), "-rawin", "-in",
                            str(message), "-sigfile", str(signature)), check=True, capture_output=True, timeout=3)
        doc = strict_json(payload)
        if (set(doc) != {"version", "purpose", "run", "delegation", "expires", "catalog", "digest", "tools"} or
                doc["version"] != 2 or doc["purpose"] != "harness-tools" or doc["run"] != run or
                doc["delegation"] != hashlib.sha256(proof.encode("ascii")).hexdigest() or
                type(doc["expires"]) is not int or not time.time() < doc["expires"] < time.time() + 130 or
                not re.fullmatch(r"[a-f0-9]{64}", doc["catalog"])):
            raise ValueError()
        tools = decode(doc["tools"])
        if len(tools) > 12288 or hashlib.sha256(tools).hexdigest() != doc["digest"]:
            raise ValueError()
        return validate_manifest({"version": 1, "tools": strict_json(tools)}, allowed)
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        raise Refusal(400, "manifest_invalid") from None


def offered(call, allowed):
    if (not isinstance(call, dict) or set(call) - {"index", "type", "id", "function"} or
            not valid_id(call.get("id")) or call.get("type") != "function"):
        raise Refusal()
    fn = call["function"]
    if not isinstance(fn, dict) or set(fn) != {"name", "arguments"} or fn["name"] not in allowed:
        raise Refusal()
    if not isinstance(fn["arguments"], str) or len(fn["arguments"]) > 4096:
        raise Refusal()
    return call["id"], fn["name"], arguments(strict_json(fn["arguments"]), fn["name"])


def chat_payload(data, settings, manifest=None):
    allowed = settings.tools if manifest is None else manifest
    supported = {"model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens",
                 "tools", "tool_choice", "reasoning_effort"}
    if not isinstance(data, dict) or set(data) - supported or data.get("model") != settings.alias:
        raise Refusal(400, "model_contract")
    messages = data.get("messages")
    if not isinstance(messages, list) or not 1 <= len(messages) <= 48:
        raise Refusal()
    if type(data.get("stream", False)) is not bool:
        raise Refusal()
    if "stream_options" in data and (
            not isinstance(data["stream_options"], dict) or set(data["stream_options"]) != {"include_usage"} or
            type(data["stream_options"]["include_usage"]) is not bool or not data.get("stream")):
        raise Refusal()
    limits = set(data) & {"max_tokens", "max_completion_tokens"}
    if len(limits) > 1:
        raise Refusal()
    for key in limits:
        if type(data[key]) is not int or not 1 <= data[key] <= settings.output:
            raise Refusal(400, "output_budget")
    # This pinned custom-provider client sends an explicit neutral setting. M2 owns
    # the reasoning policy, so only this equivalent wire representation is accepted.
    if "reasoning_effort" in data and data.pop("reasoning_effort") != "none":
        raise Refusal(400, "reasoning_disabled")
    if not limits:
        data["max_tokens"] = settings.output
    if data.get("tool_choice", "auto") not in ("auto", "none"):
        raise Refusal()
    specs = data.get("tools", [])
    if not isinstance(specs, list) or len(specs) > len(allowed):
        raise Refusal()
    names = set()
    for entry in specs:
        if not isinstance(entry, dict) or set(entry) != {"type", "function"} or entry["type"] != "function":
            raise Refusal()
        fn = entry["function"]
        if (not isinstance(fn, dict) or set(fn) - {"name", "description", "parameters"} or
                fn.get("name") not in allowed or fn["name"] in names):
            raise Refusal()
        # The Harness sends its own registered schemas to M2.
        if fn.get("parameters") != (tool_parameters() if manifest is None else manifest[fn["name"]]["parameters"]):
            raise Refusal()
        names.add(fn["name"])
    for message in messages:
        if (not isinstance(message, dict) or set(message) - {"role", "content", "tool_calls", "tool_call_id", "name"} or
                message.get("role") not in ("system", "user", "assistant", "tool") or "content" not in message):
            raise Refusal()
        role = message["role"]
        content = message["content"]
        if content is None and (role != "assistant" or not message.get("tool_calls")):
            raise Refusal()
        if content is not None and (not isinstance(content, str) or len(content.encode("utf-8")) > 49152):
            raise Refusal()
        if "tool_calls" in message:
            if role != "assistant" or not allowed or not isinstance(message["tool_calls"], list) or not 1 <= len(message["tool_calls"]) <= 4:
                raise Refusal()
            for call in message["tool_calls"]:
                offered(call, allowed)
        if role == "tool":
            if not allowed or not valid_id(message.get("tool_call_id")):
                raise Refusal()
            # Hermes tool messages include the name; the Harness derives it from the stored step.
            if "name" in message and message.pop("name") not in allowed:
                raise Refusal()
        elif "name" in message or "tool_call_id" in message:
            raise Refusal()
    output = data.get("max_tokens", data.get("max_completion_tokens", settings.output))
    if len(canonical(messages)) + len(canonical(specs)) + output > settings.context:
        raise Refusal(400, "context_budget")
    return data


def tool_parameters():
    return {"type": "object", "properties": {"reference": {"type": "string", "enum": ["demo-a", "demo-b"]}},
            "required": ["reference"], "additionalProperties": False}


def clean_completion(value, binding, ordinal, enabled):
    if not isinstance(value, dict) or not isinstance(value.get("choices"), list) or len(value["choices"]) > 1:
        raise Refusal(502, "model_response_invalid")
    cleaned = {key: value[key] for key in ("id", "object", "created", "model") if key in value}
    usage = value.get("usage")
    if isinstance(usage, dict):
        cleaned["usage"] = {key: usage[key] for key in ("prompt_tokens", "completion_tokens", "total_tokens")
                            if type(usage.get(key)) is int and usage[key] >= 0}
    choices = []
    for item in value["choices"]:
        finish = item.get("finish_reason")
        if finish not in (None, "stop", "length", "tool_calls") or item.get("index") != 0:
            raise Refusal(502, "model_response_invalid")
        kind = "delta" if "delta" in item else "message"
        message = item[kind]
        if not isinstance(message, dict):
            raise Refusal(502, "model_response_invalid")
        safe = {}
        if message.get("role") == "assistant":
            safe["role"] = "assistant"
        content = message.get("content")
        if isinstance(content, str) or "content" in message and content is None:
            safe["content"] = content
        if "tool_calls" in message:
            calls = message["tool_calls"]
            if not isinstance(calls, list) or len(calls) > 4:
                raise Refusal(502, "model_response_invalid")
            for call in calls:
                identifier, name, args = offered(call, enabled)
                binding.offer_tool(identifier, name, args, ordinal)
            safe["tool_calls"] = calls
        choices.append({"index": 0, "finish_reason": finish, kind: safe})
    cleaned["choices"] = choices
    return cleaned


def sanitize_tool_reply(value, name, args):
    if name in APP_TOOLS:
        if (not isinstance(value, dict) or type(value.get("synthetic")) is not bool or
                not isinstance(value.get("retrievedAt"), str) or len(canonical(value)) > 16384 or
                (name in {"design_import_review", "home_light_draft"} and not value["synthetic"])):
            raise Refusal(502, "tool_response_invalid")
        return value
    allowed = {"offen", "fertig"} if name == "demo_status" else {"entwurf", "abgelehnt"}
    if (not isinstance(value, dict) or set(value) != {"reference", "status", "synthetic"} or
            value["reference"] != args["reference"] or value["status"] not in allowed or value["synthetic"] is not True):
        raise Refusal(502, "tool_response_invalid")
    return value


class ModelGateway:
    def __init__(self, settings, token, session):
        self.settings = settings
        self.token = token
        self.session = session

    @staticmethod
    def connector(settings):
        host = urlsplit(settings.gateway_url).hostname
        return TCPConnector(resolver=PinnedResolver(host, settings.gateway_ip), ssl=settings.tls(), limit=8,
                            use_dns_cache=False)

    def app(self, binding):
        @web.middleware
        async def error_boundary(request, handler):
            try:
                binding.remaining()
                if request.query_string:
                    raise Refusal()
                return await handler(request)
            except Refusal as error:
                return web.json_response({"error": {"code": error.code, "message": error.code}}, status=error.status)
            except (ClientError, OSError, ssl.SSLError, asyncio.TimeoutError):
                return web.json_response({"error": {"code": "gateway_unavailable"}}, status=502)
            except (KeyError, AttributeError, TypeError, ValueError):
                return web.json_response({"error": {"code": "invalid_contract"}}, status=400)

        app = web.Application(client_max_size=MAX_REQUEST, middlewares=[error_boundary])
        app.router.add_post("/v1/chat/completions", self.chat)
        app.router.add_post("/tools/{name}", self.tool)
        app[BINDING] = binding
        return app

    def request(self, binding, path, key, payload):
        remaining = binding.remaining()
        return self.session.post(self.settings.gateway_url + path, data=canonical(payload), allow_redirects=False,
                                 headers={"Authorization": "Bearer " + self.token, "Content-Type": "application/json",
                                          "X-Harness-Run": binding.run_id, "X-Harness-Delegation": binding.proof,
                                          "Idempotency-Key": key},
                                 timeout=ClientTimeout(total=remaining, connect=min(5, remaining)))

    async def chat(self, request):
        binding = request.app[BINDING]
        data = chat_payload(strict_json(await request.read()), self.settings, binding.manifest)
        if binding.model_active:
            raise Refusal(429, "model_busy")
        ordinal, key = binding.model_key(data)
        if ordinal != binding.ordinal:
            raise Refusal(409, "model_call_stale")
        enabled = {tool["function"]["name"] for tool in data.get("tools", [])}
        if data.get("tool_choice") == "none":
            enabled.clear()
        binding.model_active = True
        try:
            async with self.request(binding, MODEL_PATH, key, data) as response:
                if response.status != 200:
                    raise Refusal(response.status if response.status in (403, 409, 429) else 502, "model_refused")
                if not data.get("stream"):
                    if response.content_type != "application/json":
                        raise Refusal(502, "model_response_invalid")
                    raw = strict_json(await read_bounded(response.content))
                    return web.json_response(clean_completion(raw, binding, ordinal, enabled))
                if response.content_type != "text/event-stream":
                    raise Refusal(502, "model_response_invalid")
                out = web.StreamResponse(headers={"Content-Type": "text/event-stream", "Cache-Control": "no-store"})
                await out.prepare(request)
                try:
                    size = 0
                    done = False
                    async for line in response.content:
                        binding.remaining()
                        size += len(line)
                        if size > 2 * 1024 * 1024:
                            raise Refusal(502, "body_limit")
                        if line.rstrip(b"\r\n") == b": keepalive":
                            await out.write(b": keepalive\n\n")
                            continue
                        if not line.startswith(b"data:"):
                            continue
                        value = line[5:].strip()
                        if value == b"[DONE]":
                            done = True
                            await out.write(b"data: [DONE]\n\n")
                            break
                        safe = clean_completion(strict_json(value), binding, ordinal, enabled)
                        await out.write(b"data: " + canonical(safe) + b"\n\n")
                    if not done:
                        raise Refusal(502, "model_stream_incomplete")
                except (Refusal, ClientError, OSError, asyncio.TimeoutError, ValueError, TypeError, KeyError):
                    if request.transport is not None and not request.transport.is_closing():
                        # Closing with no DONE is intentional. A partial response is never a successful call.
                        request.transport.close()
                return out
        finally:
            binding.model_active = False

    async def tool(self, request):
        binding = request.app[BINDING]
        name = request.match_info["name"]
        call_id = single(request.headers, "Idempotency-Key")
        if name not in (self.settings.tools if binding.manifest is None else binding.manifest) or not valid_id(call_id):
            raise Refusal(403, "tool_not_offered")
        args = arguments(strict_json(await request.read()), name)
        backoff = 0.25
        while True:
            binding.check_tool(call_id, name, args)
            async with self.request(binding, TOOL_PATH + name, call_id, args) as response:
                if response.status == 200 and response.content_type == "application/json":
                    return web.json_response(sanitize_tool_reply(strict_json(await read_bounded(response.content)), name, args))
                if response.status != 202 or name not in APP_APPROVALS | {"demo_draft"}:
                    raise Refusal(response.status if response.status in (403, 409, 429) else 502, "tool_refused")
                await read_bounded(response.content, 4096)
            if request.transport is None or request.transport.is_closing():
                raise Refusal(409, "tool_interrupted")
            await asyncio.sleep(min(backoff, binding.remaining()))
            backoff = min(backoff * 1.7, 3.0)
