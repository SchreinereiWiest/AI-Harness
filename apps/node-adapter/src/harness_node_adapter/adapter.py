from collections import OrderedDict, deque
from contextlib import ExitStack, suppress
from dataclasses import dataclass, field
import asyncio
import fcntl
import hmac
import sqlite3
import time

from aiohttp import ClientError, web

from . import BRIDGE_PIN
from .run_context import Binding
from .gateway import signed_manifest, validate_manifest
from .security import (APP_TOOLS, HEX, MAX_INPUT, TERMINAL, Refusal, bearer, canonical, fingerprint, run_key,
                       single, strict_json, valid_id)

STATE_SCHEMA = 1
REPLAY_SECONDS = 86400
MODEL_ID = "hermes-agent"


class Ledger:
    """Only nonsecret identifiers, hashes and dispatch markers survive a process restart."""

    def __init__(self, path):
        self.lock = (path / "adapter.lock").open("a")
        fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.db = sqlite3.connect(path / "dispatch.sqlite")
        version = self.db.execute("PRAGMA user_version").fetchone()[0]
        if version not in (0, STATE_SCHEMA):
            self.close()
            raise ValueError("incompatible dispatch ledger")
        with self.db:
            self.db.execute("""CREATE TABLE IF NOT EXISTS dispatch
              (id TEXT PRIMARY KEY, digest TEXT NOT NULL, proof TEXT NOT NULL, runtime TEXT UNIQUE, expires REAL NOT NULL)""")
            self.db.execute(f"PRAGMA user_version = {STATE_SCHEMA}")

    def get(self, key):
        return self.db.execute("SELECT digest, proof, runtime FROM dispatch WHERE id = ?", (key,)).fetchone()

    def by_runtime(self, route_id):
        return self.db.execute("SELECT 1 FROM dispatch WHERE runtime = ?", (route_id,)).fetchone() is not None

    def begin(self, key, digest, proof):
        with self.db:
            self.db.execute("DELETE FROM dispatch WHERE expires < ?", (time.time(),))
            if self.db.execute("SELECT count(*) FROM dispatch").fetchone()[0] >= 10000:
                raise Refusal(429, "replay_capacity")
            self.db.execute("INSERT INTO dispatch VALUES (?, ?, ?, NULL, ?)",
                            (key, digest, fingerprint(proof), time.time() + REPLAY_SECONDS))

    def accepted(self, key, runtime):
        with self.db:
            self.db.execute("UPDATE dispatch SET runtime = ? WHERE id = ?", (runtime, key))

    def refused(self, key):
        with self.db:
            self.db.execute("DELETE FROM dispatch WHERE id = ?", (key,))

    def close(self):
        self.db.close()
        self.lock.close()


@dataclass
class Observation:
    native_id: str
    status: dict
    events: deque = field(default_factory=lambda: deque(maxlen=128))
    signal: asyncio.Event = field(default_factory=asyncio.Event)
    stopped_at: float | None = None

    def notify(self):
        signal = self.signal
        self.signal = asyncio.Event()
        signal.set()


def safe_status(identifier, result):
    if not isinstance(result, dict):
        raise Refusal(502, "runtime_response_invalid")
    if result.get("run_id", identifier) != identifier:
        raise Refusal(502, "runtime_identity_invalid")
    state = result.get("status")
    if state == "stopping":
        state = "running"
    if state not in TERMINAL and state not in ("queued", "running", "waiting_for_approval", "waiting_for_tool"):
        state = "unknown"
    output = result.get("output")
    if state == "completed" and (not isinstance(output, str) or len(output.encode()) > 262144):
        state, output = "failed", None
    status = {"run_id": identifier, "status": state}
    if state == "completed":
        status["output"] = output
    for name in ("session_id", "admission_id"):
        if valid_id(result.get(name)):
            status[name] = result[name]
    if type(result.get("execution_generation")) is int and 0 <= result["execution_generation"] <= 2**31 - 1:
        status["execution_generation"] = result["execution_generation"]
    if result.get("pending_controls"):
        status["pending_controls"] = ["external_control"]
    runtime = result.get("runtime")
    if isinstance(runtime, dict):
        status["runtime"] = {key: (runtime[key] or None) if isinstance(runtime.get(key), str) and
                             len(runtime[key]) <= 128 else None for key in ("model", "provider")}
    usage = result.get("usage")
    if isinstance(usage, dict):
        status["usage"] = {key: usage[key] for key in ("input_tokens", "output_tokens")
                           if type(usage.get(key)) is int and 0 <= usage[key] <= 10_000_000}
    return status


class RunAdapter:
    def __init__(self, settings, runtime, gateway, token, ledger, verified=False, run_lock=None):
        self.settings = settings
        self.runtime = runtime
        self.gateway = gateway
        self.token = token
        self.ledger = ledger
        self.verified = verified
        self.run_lock = run_lock
        self.cache = OrderedDict()
        self.slot = asyncio.Lock()
        self.active = None
        self.observer = None
        self.streams = 0

    @property
    def ready(self):
        return self.verified and self.settings.text_approved

    def mount(self):
        @web.middleware
        async def boundary(request, handler):
            try:
                if request.query_string:
                    raise Refusal()
                if request.path not in ("/health", "/ready"):
                    bearer(request.headers, self.token)
                return await handler(request)
            except Refusal as error:
                return web.json_response({"error": error.code}, status=error.status)
            except (ClientError, OSError, TimeoutError, sqlite3.Error):
                return web.json_response({"error": "runtime_unavailable"}, status=503)

        app = web.Application(client_max_size=MAX_INPUT, middlewares=[boundary])
        app.router.add_get("/health", self.health, allow_head=False)
        app.router.add_get("/ready", self.readiness, allow_head=False)
        app.router.add_get("/v1/models", self.models, allow_head=False)
        app.router.add_get("/v1/capabilities", self.capabilities, allow_head=False)
        app.router.add_get("/v1/toolsets", self.toolsets, allow_head=False)
        app.router.add_post("/v1/runs", self.submit)
        app.router.add_get(r"/v1/runs/{id:[A-Za-z0-9_-]{1,128}}", self.status, allow_head=False)
        app.router.add_get(r"/v1/runs/{id:[A-Za-z0-9_-]{1,128}}/events", self.events, allow_head=False)
        app.router.add_post(r"/v1/runs/{id:[A-Za-z0-9_-]{1,128}}/{operation:stop|cancel}", self.stop)
        app.on_shutdown.append(self.shutdown)
        return app

    async def health(self, _request):
        return web.json_response({"status": "ok"})

    async def readiness(self, _request):
        return web.json_response({"ready": self.ready}, status=200 if self.ready else 503)

    async def models(self, _request):
        return web.json_response({"object": "list", "data": [{"id": MODEL_ID, "object": "model"}]})

    async def capabilities(self, _request):
        caps = {"object": "hermes.api_server.capabilities", "platform": "hermes-agent", "model": MODEL_ID,
                "auth": {"type": "bearer", "required": True}, "runtime": {"mode": "server_agent"},
                "features": {"run_submission": self.ready, "run_cancel": self.ready,
                             "runs_idempotency": {"supported": True, "retention_seconds": REPLAY_SECONDS}}}
        if self.ready:
            caps["harness_bridge"] = {"contract": "run-bound-v1", "pin": BRIDGE_PIN, "model_gateway_only": True,
                                       "effective_tools": self.settings.tools, "autonomous_jobs": False,
                                       "run_timeout_seconds": self.settings.timeout, "max_output_tokens": self.settings.output,
                                       "profile_instructions": True, "tool_manifest": 2 if self.settings.manifest_key else 1}
        return web.json_response(caps)

    async def toolsets(self, _request):
        return web.json_response({"object": "list", "data": [{
            "name": "harness_synthetic", "enabled": True, "tools": self.settings.tools,
        }] if self.ready and self.settings.tools else []})

    async def submit(self, request):
        key = run_key(single(request.headers, "Idempotency-Key"))
        proof = single(request.headers, "X-Harness-Delegation")
        if not proof or not HEX.fullmatch(proof):
            raise Refusal(403, "invalid_delegation")
        if request.content_type != "application/json":
            raise Refusal()
        data = strict_json(await request.read())
        if (not isinstance(data, dict) or set(data) - {"input", "instructions", "tool_manifest"} or not isinstance(data.get("input"), str) or
                not data["input"].strip() or len(data["input"].encode("utf-8")) > 8192):
            raise Refusal()
        if "instructions" in data and (not isinstance(data["instructions"], str) or
                                       not data["instructions"].strip() or
                                       len(data["instructions"]) > 4096 or len(data["instructions"].encode("utf-8")) > 8192):
            raise Refusal()
        manifest = None
        if self.settings.manifest_key:
            allowed = set(self.settings.tools)
            if self.settings.signed_application_tools:
                allowed.update(APP_TOOLS)
            manifest = signed_manifest(data.get("tool_manifest"), allowed, self.settings.manifest_key, key, proof)
        elif "tool_manifest" in data:
            manifest = validate_manifest(data["tool_manifest"], self.settings.tools)
        elif APP_TOOLS.intersection(self.settings.tools):
            raise Refusal(400, "manifest_required")
        digest = fingerprint(data)
        async with self.slot:
            prior = self.ledger.get(key)
            if prior:
                if prior[0] != digest or not hmac.compare_digest(prior[1], fingerprint(proof)) or not prior[2]:
                    raise Refusal(409, "dispatch_conflict")
                state = self.lookup(prior[2]).status["status"]
                return web.json_response({"run_id": prior[2], "status": state, "replayed": True}, status=202,
                                         headers={"Idempotency-Replayed": "true"})
            if not self.ready:
                raise Refusal(503, "sandbox_unavailable")
            if self.active is not None:
                raise Refusal(429, "runtime_busy")
            with ExitStack() as guard:
                if self.run_lock is not None:
                    lock = guard.enter_context(self.run_lock.open("rb"))
                    try:
                        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
                    except BlockingIOError:
                        raise Refusal(503, "adapter_maintenance") from None
                self.ledger.begin(key, digest, proof)
                binding = Binding(key, proof, time.monotonic() + self.settings.timeout,
                                  self.settings.model_calls, self.settings.tool_calls, manifest=manifest)
                child = None
                try:
                    child = await self.runtime.start(self.gateway.app(binding))
                    code, result, _ = await child.json("POST", "/v1/runs", payload={k: v for k, v in data.items() if k != "tool_manifest" or not self.settings.manifest_key}, key=key)
                    if code == 429:
                        self.ledger.refused(key)
                        raise Refusal(429, "runtime_busy")
                    if code == 409:
                        raise Refusal(409, "dispatch_conflict")
                    if code != 202 or not isinstance(result, dict) or not valid_id(result.get("run_id")):
                        raise Refusal(502, "dispatch_unknown")
                    identifier = result["run_id"]
                    self.ledger.accepted(key, identifier)
                except BaseException:
                    binding.revoke()
                    if child is not None:
                        await child.close()
                    raise
                observation = Observation(identifier, {"run_id": identifier, "status": "queued"})
                self.cache[identifier] = observation
                if len(self.cache) > 32:
                    self.cache.popitem(last=False)
                self.active = (observation, binding, child)
                lease = guard.pop_all()
                self.observer = asyncio.create_task(self.observe(observation, binding, child))
                self.observer.add_done_callback(lambda _task: lease.close())
                return web.json_response({"run_id": identifier, "status": observation.status["status"], "replayed": False}, status=202)

    async def observe(self, run, binding, child):
        stream = asyncio.create_task(self.observe_stream(run, child))
        deadline_elapsed = False
        try:
            while run.status["status"] not in TERMINAL:
                deadline = min(binding.expires, run.stopped_at + 12) if run.stopped_at is not None else binding.expires
                if time.monotonic() >= deadline:
                    deadline_elapsed = run.stopped_at is None
                    raise Refusal(504, "run_deadline")
                code, data, _ = await child.json("GET", f"/v1/runs/{run.native_id}", timeout=3)
                if code != 200:
                    raise Refusal(502, "runtime_status_unknown")
                run.status = safe_status(run.native_id, data)
                if run.stopped_at is not None and run.status["status"] == "completed":
                    run.status = {"run_id": run.native_id, "status": "interrupted"}
                run.notify()
                if run.status["status"] in TERMINAL:
                    break
                await asyncio.sleep(.2)
        except (Refusal, ClientError, OSError, TimeoutError, RecursionError, ValueError):
            if not deadline_elapsed:
                run.status = {"run_id": run.native_id, "status": "interrupted"}
                run.notify()
        finally:
            binding.revoke()
            stream.cancel()
            with suppress(asyncio.CancelledError):
                await stream
            closed = False
            try:
                await child.close()
                closed = True
            finally:
                self.active = None
                if deadline_elapsed:
                    run.status = ({"run_id": run.native_id, "status": "failed", "reason": "run_deadline"} if closed else
                                  {"run_id": run.native_id, "status": "interrupted"})
                    run.notify()

    async def observe_stream(self, run, child):
        while run.status["status"] not in TERMINAL:
            cursor = run.events[-1][0] if run.events else None
            try:
                async with child.request("GET", f"/v1/runs/{run.native_id}/events", cursor=cursor, timeout=10) as response:
                    if response.status != 200 or response.content_type != "text/event-stream":
                        await asyncio.sleep(.25)
                        continue
                    event_id = None
                    payload = None
                    async for line in response.content:
                        if line.startswith(b"id:"):
                            event_id = line[3:].strip()
                        elif line.startswith(b"data:"):
                            payload = line[5:].strip()
                        elif not line.strip():
                            if event_id and payload:
                                self.append_event(run, event_id, payload)
                            event_id = payload = None
            except (ClientError, Refusal, OSError, TimeoutError, ValueError):
                pass
            await asyncio.sleep(.2)

    @staticmethod
    def append_event(run, identifier, payload):
        if not identifier.isdigit() or len(identifier) > 10:
            raise Refusal(502, "invalid_event")
        seq = int(identifier)
        value = strict_json(payload)
        if not isinstance(value, dict) or value.get("run_id") != run.native_id or value.get("seq") != seq:
            raise Refusal(502, "invalid_event")
        if run.events and seq <= run.events[-1][0]:
            return
        name = value.get("event")
        # Ignored signal kinds still occupy their sequence so a genuine gap remains distinguishable.
        safe = {"run_id": run.native_id, "seq": seq,
                "event": name if name in ("run.started", "message.delta", "run.cancelled", "run.failed", "run.completed")
                else "runtime.event"}
        if name == "message.delta" and isinstance(value.get("delta"), str) and len(value["delta"].encode()) <= 16384:
            safe["delta"] = value["delta"]
        run.events.append((seq, safe))
        run.notify()

    def lookup(self, identifier):
        live = self.cache.get(identifier)
        if live:
            return live
        if self.ledger.by_runtime(identifier):
            return Observation(identifier, {"run_id": identifier, "status": "interrupted"})
        raise Refusal(404, "run_not_found")

    async def status(self, request):
        return web.json_response(self.lookup(request.match_info["id"]).status)

    async def events(self, request):
        run = self.lookup(request.match_info["id"])
        raw_cursor = single(request.headers, "Last-Event-ID")
        if raw_cursor is not None and (not raw_cursor.isascii() or not raw_cursor.isdigit() or len(raw_cursor) > 10):
            raise Refusal()
        cursor = int(raw_cursor) if raw_cursor else -1
        if self.streams >= 8:
            raise Refusal(429, "stream_capacity")
        self.streams += 1
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream", "Cache-Control": "no-store",
                                                "X-Accel-Buffering": "no"})
        try:
            async with asyncio.timeout(30):
                await response.prepare(request)
                await response.write(b": open\n\n")
                while True:
                    updated = run.signal
                    for seq, frame in tuple(run.events):
                        if seq <= cursor:
                            continue
                        if cursor >= 0 and seq > cursor + 1:
                            await response.write(b"data: " + canonical({"run_id": run.native_id,
                                "event": "replay.truncated", "oldest_retained_seq": seq}) + b"\n\n")
                        await response.write(f"id: {seq}\n".encode() + b"data: " + canonical(frame) + b"\n\n")
                        cursor = seq
                    if run.status["status"] in TERMINAL:
                        break
                    try:
                        await asyncio.wait_for(updated.wait(), 8)
                    except TimeoutError:
                        await response.write(b": keepalive\n\n")
        except (TimeoutError, OSError):
            pass
        finally:
            self.streams -= 1
        return response

    async def stop(self, request):
        wire = await request.read()
        if wire and strict_json(wire) != {}:
            raise Refusal()
        run = self.lookup(request.match_info["id"])
        if run.status["status"] in TERMINAL or run.stopped_at is not None:
            return web.json_response(run.status)
        if self.active is None or self.active[0] is not run:
            raise Refusal(409, "stop_unavailable")
        _, binding, child = self.active
        run.stopped_at = time.monotonic()
        binding.revoke()
        # This standalone native API has no session-authority cancel path. Its documented
        # stop operation cancels an active native/queued Run; the status remains authoritative.
        try:
            code, _, _ = await child.json("POST", f"/v1/runs/{run.native_id}/stop", payload={})
        except (ClientError, OSError, TimeoutError):
            raise Refusal(409, "stop_unconfirmed") from None
        if code not in (200, 202, 204):
            raise Refusal(409, "stop_unconfirmed")
        return web.json_response({"run_id": run.native_id, "status": "cancel_requested"}, status=202)

    async def shutdown(self, _app):
        if self.observer:
            self.observer.cancel()
            with suppress(asyncio.CancelledError):
                await self.observer
        self.ledger.close()
