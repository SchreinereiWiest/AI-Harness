import asyncio
from contextlib import suppress
import json
import os
from pathlib import Path
import re
import secrets
import tempfile

from aiohttp import ClientSession, ClientTimeout, UnixConnector, web

from .gateway import BINDING
from .security import DEMO_TOOLS, Refusal, read_bounded, strict_json

RUN_NAMESPACES = ("user", "pid", "mnt", "net")

STORE = re.compile(r"/nix/store/[a-z0-9]{32}-[A-Za-z0-9._+?=-]+")


class NativeRuntime:
    def __init__(self, process, runner, session, directory, token):
        self.process = process
        self.runner = runner
        self.session = session
        self.directory = directory
        self.token = token

    def request(self, method, path, *, payload=None, cursor=None, key=None, timeout=5):
        headers = {"Authorization": "Bearer " + self.token}
        if cursor is not None:
            headers["Last-Event-ID"] = str(cursor)
        if key is not None:
            headers["Idempotency-Key"] = key
        return self.session.request(method, "http://localhost" + path, headers=headers,
                                    json=payload, allow_redirects=False, timeout=ClientTimeout(total=timeout))

    async def json(self, method, path, *, payload=None, key=None, timeout=5):
        async with self.request(method, path, payload=payload, key=key, timeout=timeout) as response:
            data = await read_bounded(response.content)
            return response.status, strict_json(data) if data else None, response.headers

    async def close(self):
        try:
            if self.process.returncode is None:
                with suppress(ProcessLookupError):
                    self.process.terminate()
                try:
                    await asyncio.wait_for(self.process.wait(), 2)
                except (TimeoutError, asyncio.CancelledError) as error:
                    with suppress(ProcessLookupError):
                        self.process.kill()
                    await self.process.wait()
                    if isinstance(error, asyncio.CancelledError):
                        raise
        finally:
            try:
                await self.session.close()
                await self.runner.cleanup()
            finally:
                self.directory.cleanup()
                self.token = ""


class SandboxedRuntime:
    def __init__(self, settings, bubblewrap, python, closure, code):
        paths = sorted(set(closure.read_text().splitlines()))
        if not paths or any(not STORE.fullmatch(path) for path in paths):
            raise ValueError("invalid immutable runtime closure")
        if not any(Path(python).is_relative_to(path) for path in paths):
            raise ValueError("runtime interpreter outside closure")
        self.paths = paths
        self.settings = settings
        self.bubblewrap = bubblewrap
        self.python = python
        self.code = code

    async def start(self, app):
        directory = tempfile.TemporaryDirectory(prefix="r-", dir=self.settings.run_dir)
        root = Path(directory.name)
        runner = web.AppRunner(app, access_log=None, shutdown_timeout=2, handler_cancellation=True)
        try:
            await runner.setup()
            await web.UnixSite(runner, root / "gateway.sock").start()
        except BaseException:
            await runner.cleanup()
            directory.cleanup()
            raise
        token = secrets.token_hex(32)
        argv = [self.bubblewrap, "--unshare-all", "--unshare-user", "--disable-userns", "--new-session", "--die-with-parent",
                "--clearenv", "--cap-drop", "ALL", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
                "--dir", "/nix/store", "--ro-bind", self.code, "/harness",
                "--bind", str(root), "/run/harness", "--chdir", "/tmp",
                "--setenv", "PYTHONPATH", "/harness", "--setenv", "PYTHONNOUSERSITE", "1",
                "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp",
                "--setenv", "HERMES_HOME", "/tmp/hermes", "--setenv", "NO_COLOR", "1"]
        for path in self.paths:
            argv.extend(["--ro-bind", path, path])
        argv.extend([self.python, "-sB", "-m", "harness_node_adapter.native"])
        try:
            process = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.PIPE,
                                                           stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        except BaseException:
            await runner.cleanup()
            directory.cleanup()
            raise
        session = ClientSession(connector=UnixConnector(path=root / "runtime.sock", force_close=True),
                                trust_env=False)
        child = NativeRuntime(process, runner, session, directory, token)
        binding = app.get(BINDING)
        manifest = binding.manifest if binding else None
        tools = tuple(name for name in self.settings.tools if name in DEMO_TOOLS) if manifest is None else tuple(manifest)
        try:
            process.stdin.write(json.dumps({"local_auth": token, "alias": self.settings.alias,
                                            "tools": tools, "manifest": manifest, "timeout": self.settings.timeout,
                                            "context": self.settings.context, "output": self.settings.output,
                                            "model_calls": self.settings.model_calls,
                                            "parent_namespaces": {name: os.stat(f"/proc/self/ns/{name}").st_ino
                                                                  for name in RUN_NAMESPACES}}).encode() + b"\n")
            await process.stdin.drain()
            process.stdin.close()
            async with asyncio.timeout(25):
                while not (root / "runtime.sock").is_socket():
                    if process.returncode is not None:
                        raise Refusal(503, "sandbox_preflight_failed")
                    await asyncio.sleep(.05)
            return child
        except BaseException:
            await child.close()
            raise

    async def verify(self, app):
        child = await self.start(app)
        try:
            model_status, models, _ = await child.json("GET", "/v1/models")
            status, caps, _ = await child.json("GET", "/v1/capabilities")
            return (status == model_status == 200 and caps.get("auth") == {"type": "bearer", "required": True} and
                    caps.get("runtime", {}).get("mode") == "server_agent" and
                    caps.get("features", {}).get("runs_idempotency", {}).get("supported") is True and
                    any(item.get("id") == "hermes-agent" for item in models["data"]))
        finally:
            await child.close()
