import asyncio
import base64
import hashlib
from dataclasses import asdict, replace
import fcntl
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import time
import unittest
import uuid

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestClient, TestServer

from harness_node_adapter import BRIDGE_PIN
from harness_node_adapter.adapter import Ledger, RunAdapter
from harness_node_adapter.gateway import ModelGateway, chat_payload, clean_completion, signed_manifest, tool_parameters, validate_manifest
from harness_node_adapter.run_context import Binding
from harness_node_adapter.runtime import SandboxedRuntime
from harness_node_adapter.security import Refusal, Settings, strict_json

TOKEN = "a" * 64
CALLBACK = "b" * 64
PROOF = "c" * 64


def settings(root, tools=()):
    return Settings("fixture-model", "https://gateway.example.test:443", "127.0.0.1", tools,
                    45, 65536, 256, 6, 4 if tools else 0, "127.0.0.1", 18442, root, root,
                    root / "ca.pem", True, bool(tools))


class FakeRuntime:
    def __init__(self):
        self.submissions = 0
        self.state = "running"
        self.child = None

    async def start(self, _app):
        self.child = FakeChild(self)
        return self.child


class FakeChild:
    def __init__(self, runtime):
        self.runtime = runtime
        self.path = None
        self.closed = False

    async def json(self, method, path, **_kwargs):
        self.path = path
        if method == "POST" and path == "/v1/runs":
            self.runtime.submissions += 1
            return 202, {"run_id": "run_fixture", "status": "queued"}, {}
        if method == "POST" and path.endswith("/stop"):
            self.runtime.state = "cancelled"
            return 202, {}, {}
        data = {"status": self.runtime.state, "output": "Synthetische Antwort", "reasoning_content": "private"}
        return 200, data, {}

    def request(self, *_args, **_kwargs):
        return EmptyStream()

    async def close(self):
        self.closed = True


class EmptyStream:
    status = 200
    content_type = "text/event-stream"

    @property
    def content(self):
        async def values():
            yield b'id: 0\n'
            yield b'data: {"event":"message.delta","seq":0,"run_id":"run_fixture","delta":"Hi","reasoning_content":"private"}\n'
            yield b'\n'
        return values()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False


class WireTests(unittest.TestCase):
    def test_signed_manifest_binds_run_proof_schema_and_expiry(self):
        def encode(data):
            return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            private, public = folder / "private.pem", folder / "public.pem"
            subprocess.run(("openssl", "genpkey", "-algorithm", "Ed25519", "-out", str(private)), check=True, capture_output=True)
            subprocess.run(("openssl", "pkey", "-in", str(private), "-pubout", "-out", str(public)), check=True, capture_output=True)
            offered = [{"type": "function", "function": {"name": "demo_status", "description": "Fixture",
                       "parameters": {"type": "object", "additionalProperties": False}}}]
            tools = json.dumps(offered).encode()
            doc = {"version": 2, "purpose": "harness-tools", "run": "run-fixture",
                   "delegation": hashlib.sha256(PROOF.encode()).hexdigest(), "expires": int(time.time()) + 30,
                   "catalog": "f" * 64, "digest": hashlib.sha256(tools).hexdigest(), "tools": encode(tools)}

            def sign(payload):
                message = folder / "message"
                message.write_bytes(json.dumps(payload).encode())
                signature = subprocess.check_output(("openssl", "pkeyutl", "-sign", "-inkey", str(private), "-rawin", "-in", str(message)))
                return {"version": 2, "payload": encode(message.read_bytes()), "signature": encode(signature)}

            wire = sign(doc)
            self.assertEqual(list(signed_manifest(wire, ["demo_status"], public, "run-fixture", PROOF)), ["demo_status"])
            for candidate, catalog, run, proof in (
                    (wire, ["demo_status"], "other-run", PROOF),
                    (wire, ["demo_status"], "run-fixture", "a" * 64),
                    (wire, ["demo_draft"], "run-fixture", PROOF),
                    (wire | {"signature": "a" * 86}, ["demo_status"], "run-fixture", PROOF),
                    (sign(doc | {"digest": "1" * 64}), ["demo_status"], "run-fixture", PROOF),
                    (sign(doc | {"expires": int(time.time()) - 1}), ["demo_status"], "run-fixture", PROOF)):
                with self.assertRaises(Refusal):
                    signed_manifest(candidate, catalog, public, run, proof)

    def test_listener_and_relay_use_loopback(self):
        with tempfile.TemporaryDirectory() as path:
            root = Path(path)
            cfg = asdict(settings(root))
            config = root / "adapter.json"

            def load(**changes):
                config.write_text(json.dumps(cfg | changes, default=str))
                return Settings.load(config)

            self.assertEqual(load().listen, "127.0.0.1")
            self.assertEqual(load(listen="::1").listen, "::1")
            for listener in ("0.0.0.0", "::", "172.30.240.2"):
                with self.assertRaises(ValueError):
                    load(listen=listener)
            for gateway_ip in ("127.0.0.2", "172.30.240.1", "192.0.2.10"):
                with self.assertRaises(ValueError):
                    load(gateway_ip=gateway_ip)
            with self.assertRaises(ValueError):
                load(gateway_url="https://192.0.2.10:18443")

    def test_run_manifest_rejects_an_unbound_application_tool(self):
        specification = {"name": "home_state", "description": "Fixture state", "parameters": {
            "type": "object", "properties": {"entity": {"type": "string"}},
            "required": ["entity"], "additionalProperties": False,
        }}
        raw = {"version": 1, "tools": [{"type": "function", "function": specification}]}
        config = settings(Path("."), ("home_state", "demo_status"))
        manifest = validate_manifest(raw, config.tools)
        request = {"model": config.alias, "messages": [{"role": "user", "content": "Fixture"}],
                   "tools": raw["tools"], "max_tokens": 64}
        self.assertEqual(chat_payload(request, config, manifest), request)
        with self.assertRaises(Refusal):
            chat_payload(request, config, {})
        with self.assertRaises(Refusal):
            validate_manifest(raw, ("demo_status",))
        with self.assertRaises(Refusal):
            validate_manifest({"version": 2, "tools": raw["tools"]}, config.tools)

    def test_strict_request_and_scope(self):
        with tempfile.TemporaryDirectory() as path:
            cfg = settings(Path(path))
            ok = {"model": cfg.alias, "messages": [{"role": "user", "content": "Fixture"}], "max_tokens": 64}
            self.assertEqual(chat_payload(ok, cfg), ok)
            for change in ({"model": "fallback"}, {"ownerId": "foreign"}, {"reasoning_effort": "high"},
                           {"max_tokens": 400}, {"tools": [{"type": "function", "function": {"name": "terminal"}}]}):
                with self.assertRaises(Refusal):
                    chat_payload(ok | change, cfg)
            with self.assertRaises(Refusal):
                strict_json('{"model":"a","model":"b"}')

    def test_model_retry_tool_provenance_and_reasoning(self):
        binding = Binding(str(uuid.uuid4()), PROOF, time.monotonic() + 10, 3, 1)
        ordinal, key = binding.model_key({"x": 1})
        self.assertEqual(binding.model_key({"x": 1}), (ordinal, key))
        call = {"id": "call_one", "type": "function", "function": {"name": "demo_draft", "arguments": '{"reference":"demo-a"}'}}
        frame = {"choices": [{"index": 0, "finish_reason": "tool_calls",
                              "message": {"role": "assistant", "reasoning_content": "private", "tool_calls": [call]}}]}
        self.assertNotIn("private", json.dumps(clean_completion(frame, binding, ordinal, {"demo_draft"})))
        binding.check_tool("call_one", "demo_draft", {"reference": "demo-a"})
        with self.assertRaises(Refusal):
            binding.check_tool("call_one", "demo_draft", {"reference": "demo-b"})
        with self.assertRaises(Refusal):
            binding.check_tool("foreign", "demo_draft", {"reference": "demo-a"})
        binding.model_key({"x": 2})
        with self.assertRaises(Refusal):
            binding.check_tool("call_one", "demo_draft", {"reference": "demo-a"})
        binding.expires = time.monotonic() - 1
        with self.assertRaises(Refusal):
            binding.model_key({"x": 1})


class AdapterTests(unittest.IsolatedAsyncioTestCase):
    async def test_draft_polls_identical_arguments_and_stops_at_deadline(self):
        with tempfile.TemporaryDirectory() as path:
            cfg = settings(Path(path), ("demo_draft",))
            seen = []
            always_pending = False
            harness = web.Application()

            async def tool(request):
                seen.append((request.headers["Idempotency-Key"], await request.json()))
                if always_pending or len(seen) == 1:
                    return web.json_response({"state": "PENDING"}, status=202)
                return web.json_response({"reference": "demo-a", "status": "abgelehnt", "synthetic": True})

            harness.router.add_post("/api/agent-gateway/tools/demo_draft", tool)
            mock = TestServer(harness)
            await mock.start_server()
            self.addAsyncCleanup(mock.close)
            cfg = replace(cfg, gateway_url=str(mock.make_url("/")).rstrip("/"))
            binding = Binding(str(uuid.uuid4()), PROOF, time.monotonic() + 5, 2, 4)
            binding.model_key({"prompt": "Fixture"})
            binding.offer_tool("draft-one", "demo_draft", {"reference": "demo-a"}, binding.ordinal)
            async with ClientSession(trust_env=False) as session:
                gateway = ModelGateway(cfg, CALLBACK, session)
                async with TestClient(TestServer(gateway.app(binding))) as client:
                    headers = {"Idempotency-Key": "draft-one"}
                    changed = await client.post("/tools/demo_draft", json={"reference": "demo-b"}, headers=headers)
                    self.assertEqual(changed.status, 403)
                    denied = await client.post("/tools/demo_draft", json={"reference": "demo-a"}, headers=headers)
                    self.assertEqual((await denied.json())["status"], "abgelehnt")
                    self.assertEqual(seen, [("draft-one", {"reference": "demo-a"})] * 2)
                    always_pending = True
                    binding.expires = time.monotonic() + .1
                    expired = await client.post("/tools/demo_draft", json={"reference": "demo-a"}, headers=headers)
                    self.assertEqual(expired.status, 403)
                    self.assertEqual(len(seen), 3)

    async def test_idempotency_stop_and_restart(self):
        with tempfile.TemporaryDirectory() as path:
            cfg = settings(Path(path))
            fake = FakeRuntime()
            class Gateway:
                def app(self, _binding):
                    return web.Application()
            adapter = RunAdapter(cfg, fake, Gateway(), TOKEN, Ledger(cfg.state), verified=True)
            async with TestClient(TestServer(adapter.mount())) as client:
                headers = {"Authorization": "Bearer " + TOKEN, "Idempotency-Key": str(uuid.uuid4()),
                           "X-Harness-Delegation": PROOF}
                self.assertEqual((await client.post("/v1/runs", json={"input": "fixture"})).status, 403)
                self.assertEqual((await client.get("/v1/sessions", headers=headers)).status, 404)
                self.assertEqual((await client.post("/v1/runs", json={"input": "fixture", "ownerId": "other"},
                                                     headers=headers)).status, 400)
                first = await client.post("/v1/runs", headers=headers, json={"input": "fixture"})
                repeat = await client.post("/v1/runs", headers=headers, json={"input": "fixture"})
                self.assertEqual(repeat.status, 202)
                self.assertEqual(repeat.headers["Idempotency-Replayed"], "true")
                self.assertEqual((await first.json())["run_id"], (await repeat.json())["run_id"])
                self.assertEqual(fake.submissions, 1)
                other = headers | {"Idempotency-Key": str(uuid.uuid4())}
                self.assertEqual((await client.post("/v1/runs", headers=other, json={"input": "second"})).status, 429)
                self.assertEqual((await client.post("/v1/runs", headers=headers | {"X-Harness-Delegation": "d" * 64},
                                                     json={"input": "fixture"})).status, 409)
                stopped = await client.post("/v1/runs/run_fixture/cancel", json={}, headers=headers)
                self.assertEqual(stopped.status, 202)
                await asyncio.sleep(.35)
                state = await client.get("/v1/runs/run_fixture", headers=headers)
                self.assertEqual((await state.json())["status"], "cancelled")
                stream = await client.get("/v1/runs/run_fixture/events", headers=headers)
                self.assertNotIn("reasoning_content", await stream.text())
            raw = (cfg.state / "dispatch.sqlite").read_bytes()
            self.assertNotIn(PROOF.encode(), raw)
            self.assertNotIn(b"Synthetische Antwort", raw)
            restarted = RunAdapter(cfg, fake, Gateway(), TOKEN, Ledger(cfg.state), verified=True)
            async with TestClient(TestServer(restarted.mount())) as client:
                repeat = await client.post("/v1/runs", headers=headers, json={"input": "fixture"})
                self.assertEqual((await repeat.json())["status"], "interrupted")
                self.assertEqual(fake.submissions, 1)

    async def test_release_lock_covers_live_run_and_rejects_during_activation(self):
        with tempfile.TemporaryDirectory() as path:
            root = Path(path)
            cfg = settings(root)
            lock_path = root / "runs.lock"
            lock_path.touch()
            runtime = FakeRuntime()
            ledger = Ledger(root)
            gateway = ModelGateway(cfg, CALLBACK, None)
            adapter = RunAdapter(cfg, runtime, gateway, TOKEN, ledger, verified=True, run_lock=lock_path)
            key = str(uuid.uuid4())
            headers = {"Authorization": "Bearer " + TOKEN, "Idempotency-Key": key,
                       "X-Harness-Delegation": PROOF}
            async with TestClient(TestServer(adapter.mount())) as client:
                with lock_path.open("rb") as update:
                    fcntl.flock(update, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    busy = await client.post("/v1/runs", json={"input": "Fixture"}, headers=headers)
                    self.assertEqual(await busy.json(), {"error": "adapter_maintenance"})
                    self.assertEqual(busy.status, 503)
                    self.assertIsNone(ledger.get(key))
                    fcntl.flock(update, fcntl.LOCK_UN)
                    accepted = await client.post("/v1/runs", json={"input": "Fixture"}, headers=headers)
                    self.assertEqual(accepted.status, 202)
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(update, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    runtime.state = "completed"
                    await asyncio.wait_for(adapter.observer, timeout=3)
                    fcntl.flock(update, fcntl.LOCK_EX | fcntl.LOCK_NB)

    async def test_unverified_adapter_has_no_attestation(self):
        with tempfile.TemporaryDirectory() as path:
            cfg = settings(Path(path))
            adapter = RunAdapter(cfg, FakeRuntime(), None, TOKEN, Ledger(cfg.state))
            async with TestClient(TestServer(adapter.mount())) as client:
                response = await client.get("/v1/capabilities", headers={"Authorization": "Bearer " + TOKEN})
                self.assertNotIn("harness_bridge", await response.json())
                self.assertEqual((await client.get("/ready")).status, 503)

    async def test_deadline_is_reported_after_the_run_process_closes(self):
        with tempfile.TemporaryDirectory() as path:
            cfg = settings(Path(path))
            runtime = FakeRuntime()
            adapter = RunAdapter(cfg, runtime, ModelGateway(cfg, CALLBACK, None), TOKEN, Ledger(cfg.state), verified=True)
            auth = {"Authorization": "Bearer " + TOKEN}
            async with TestClient(TestServer(adapter.mount())) as client:
                discovery = await client.get("/v1/capabilities", headers=auth)
                self.assertEqual((await discovery.json())["harness_bridge"]["run_timeout_seconds"], cfg.timeout)
                submit = await client.post("/v1/runs", json={"input": "Fixture"}, headers=auth | {
                    "Idempotency-Key": str(uuid.uuid4()), "X-Harness-Delegation": PROOF,
                })
                self.assertEqual(submit.status, 202)
                run, binding, child = adapter.active
                binding.expires = time.monotonic() - 1
                await asyncio.wait_for(adapter.observer, timeout=3)
                self.assertTrue(child.closed)
                self.assertFalse(binding.proof)
                status = await client.get(f"/v1/runs/{run.native_id}", headers=auth)
                self.assertEqual(await status.json(), {"run_id": run.native_id, "status": "failed", "reason": "run_deadline"})


@unittest.skipUnless(os.environ.get("HARNESS_TEST_CLOSURE"), "requires pinned Nix closure and Bubblewrap")
class PinnedHermesTests(unittest.IsolatedAsyncioTestCase):
    async def test_native_run_and_tools_through_tls_harness(self):
        await self.run_native_fixture()

    async def test_native_application_subset_through_tls_harness(self):
        await self.run_native_fixture(application=True)

    async def run_native_fixture(self, application=False):
        only_text = not application and os.environ.get("HARNESS_TEST_TEXT_ONLY") == "1"
        with tempfile.TemporaryDirectory(prefix="hat-") as path:
            root = Path(path)
            configured = () if only_text else ("home_state", "demo_status") if application else ("demo_status", "demo_draft")
            allowed = ("home_state",) if application else configured
            cfg = settings(root, configured)
            tool_args = {"entity": "sensor.fixture"} if application else {"reference": "demo-b"}
            manifest = {"version": 1, "tools": [{"type": "function", "function": {
                "name": "home_state", "description": "Fixture state", "parameters": {
                    "$schema": "https://json-schema.org/draft/2020-12/schema",
                    "type": "object", "properties": {"entity": {"type": "string", "maxLength": 100}},
                    "required": ["entity"], "additionalProperties": False,
                },
            }}]}
            cert = root / "ca.pem"
            key = root / "key.pem"
            await asyncio.to_thread(subprocess.run, [
                "openssl", "req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1",
                "-keyout", str(key), "-out", str(cert), "-subj", "/CN=gateway.example.test",
                "-addext", "subjectAltName=DNS:gateway.example.test",
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(cert, key)
            seen_models = []
            profile_instruction = "SYNTHETISCHER PROFILMARKER"
            seen_tools = []
            harness = web.Application()

            async def model(request):
                self.assertEqual(request.headers["Authorization"], "Bearer " + CALLBACK)
                self.assertEqual(request.headers["X-Harness-Delegation"], PROOF)
                self.assertRegex(request.headers["X-Harness-Run"], r"^[0-9a-f-]{36}$")
                self.assertRegex(request.headers["Idempotency-Key"], r"^model-[0-9a-f]{64}$")
                data = await request.json()
                self.assertEqual(data["model"], cfg.alias)
                self.assertNotIn(PROOF, json.dumps(data))
                self.assertTrue(any(message["role"] == "system" and profile_instruction in message.get("content", "")
                                    for message in data["messages"]))
                self.assertFalse(any(message["role"] == "user" and profile_instruction in message.get("content", "")
                                     for message in data["messages"]))
                seen_models.append(data)
                answer = "Synthetische Antwort"
                tool_calls = []
                if not only_text and len(seen_models) <= len(allowed):
                    self.assertEqual({tool["function"]["name"] for tool in data["tools"]}, set(allowed))
                    tool_calls = [{"id": name, "type": "function",
                                   "function": {"name": name, "arguments": json.dumps(tool_args)}}
                                  for name in allowed[len(seen_models) - 1:len(seen_models)]]
                finish = "tool_calls" if tool_calls else "stop"
                completion = {"id": "chatcmpl-fixture", "created": 1, "model": cfg.alias}
                if data.get("stream"):
                    out = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
                    await out.prepare(request)
                    frames = [{"role": "assistant"}, {"tool_calls": [dict(call, index=index)
                               for index, call in enumerate(tool_calls)]} if tool_calls else {"content": answer}, {}]
                    for index, delta in enumerate(frames):
                        frame = completion | {"object": "chat.completion.chunk", "choices": [{"index": 0, "delta": delta,
                                           "finish_reason": finish if index == 2 else None}]}
                        await out.write(b"data: " + json.dumps(frame).encode() + b"\n\n")
                    await out.write(b"data: [DONE]\n\n")
                    return out
                message = {"role": "assistant", "content": None if tool_calls else answer}
                if tool_calls:
                    message["tool_calls"] = tool_calls
                return web.json_response(completion | {"object": "chat.completion",
                    "choices": [{"index": 0, "finish_reason": finish, "message": message}]})

            async def tool(request):
                name = request.match_info["name"]
                self.assertIn(name, allowed)
                self.assertEqual(request.headers["Idempotency-Key"], name)
                self.assertEqual(await request.json(), tool_args)
                seen_tools.append(name)
                if application:
                    return web.json_response({"synthetic": True, "retrievedAt": "2026-01-03T08:00:00Z",
                                              "entity": "sensor.fixture", "value": 42})
                if name == "demo_draft" and seen_tools.count(name) == 1:
                    return web.json_response({"state": "PENDING"}, status=202)
                return web.json_response({"reference": "demo-b", "status": "fertig" if name == "demo_status" else "entwurf",
                                          "synthetic": True})

            harness.router.add_post("/api/agent-gateway/v1/chat/completions", model)
            harness.router.add_post("/api/agent-gateway/tools/{name}", tool)
            mock = TestServer(harness)
            await mock.start_server(ssl=tls)
            self.addAsyncCleanup(mock.close)
            cfg = replace(cfg, gateway_url=f"https://gateway.example.test:{mock.port}")
            launcher = SandboxedRuntime(cfg, os.environ["HARNESS_TEST_BWRAP"], os.environ["HARNESS_TEST_PYTHON"],
                                        Path(os.environ["HARNESS_TEST_CLOSURE"]),
                                        str(Path(__file__).resolve().parents[1] / "src"))
            self.assertTrue(await launcher.verify(web.Application()))
            async with ClientSession(connector=ModelGateway.connector(cfg), trust_env=False) as callback:
                adapter = RunAdapter(cfg, launcher, ModelGateway(cfg, CALLBACK, callback), TOKEN, Ledger(cfg.state), verified=True)
                async with TestClient(TestServer(adapter.mount())) as client:
                    headers = {"Authorization": "Bearer " + TOKEN, "Idempotency-Key": str(uuid.uuid4()),
                               "X-Harness-Delegation": PROOF}
                    discovery = await client.get("/v1/capabilities", headers=headers)
                    self.assertEqual((await discovery.json())["harness_bridge"]["pin"], BRIDGE_PIN)
                    body = {"input": "Synthetische Testanfrage", "instructions": profile_instruction}
                    if application:
                        body["tool_manifest"] = manifest
                    response = await client.post("/v1/runs", json=body, headers=headers)
                    result = await response.json()
                    self.assertEqual(response.status, 202, result)
                    async with asyncio.timeout(30):
                        while result["status"] not in ("completed", "failed", "interrupted", "cancelled", "unknown"):
                            await asyncio.sleep(.15)
                            result = await (await client.get("/v1/runs/" + result["run_id"], headers=headers)).json()
                    self.assertEqual(result["status"], "completed", (result, len(seen_models), seen_tools))
                    self.assertEqual(result["output"], "Synthetische Antwort")
                    self.assertGreaterEqual(len(seen_models), 1)
                    if not only_text:
                        expected = ["home_state"] if application else ["demo_draft", "demo_draft", "demo_status"]
                        self.assertEqual(sorted(seen_tools), expected)
