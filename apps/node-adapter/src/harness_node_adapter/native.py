"""Entry point executed inside a new process and network namespace for each Run."""
import asyncio
import http.client
import json
import logging
import os
from pathlib import Path
import signal
import socket
import sys

from .gateway import arguments, tool_parameters
from .security import TOOLS, canonical, valid_id

NATIVE_PORT = 18642
MODEL_PORT = 18443
MOUNT = Path("/run/harness")


async def relay(reader, writer, connect):
    peer = None
    try:
        upstream, peer = await connect()

        async def copy(source, destination):
            while chunk := await source.read(16384):
                destination.write(chunk)
                await destination.drain()
            if destination.can_write_eof():
                destination.write_eof()

        async with asyncio.TaskGroup() as group:
            group.create_task(copy(reader, peer))
            group.create_task(copy(upstream, writer))
    except (OSError, ExceptionGroup):
        pass
    finally:
        writer.close()
        if peer is not None:
            peer.close()


def register_tools(allowed, timeout, manifest=None):
    from approval.context import current_tool_call_id
    from tools.registry import registry
    for name in allowed:
        if name not in TOOLS:
            raise ValueError("tool admission")

        def handler(args, _tool=name, **_kwargs):
            call_id = current_tool_call_id()
            if not valid_id(call_id):
                return '{"error":"tool_context_missing"}'
            connection = http.client.HTTPConnection("127.0.0.1", MODEL_PORT, timeout=timeout)
            try:
                connection.request("POST", "/tools/" + _tool, body=canonical(arguments(args, _tool)),
                                   headers={"Idempotency-Key": call_id, "Content-Type": "application/json"})
                result = connection.getresponse()
                if result.status == 200:
                    payload = result.read(16385)
                    if len(payload) <= 16384:
                        return json.dumps({"untrusted_data": json.loads(payload)}, ensure_ascii=False)
            except (OSError, ValueError):
                pass
            finally:
                connection.close()
            return '{"error":"harness_tool_unavailable"}'

        registry.register(name=name, toolset="harness_synthetic", handler=handler, strict_args=True,
                          schema=manifest[name] if manifest is not None else {
                              "name": name, "description": "Synthetische Harness-Demodaten.",
                              "parameters": tool_parameters(),
                          }, execution_timeout=timeout)


async def main():
    settings = json.loads(sys.stdin.buffer.readline(32768))
    for name in ("user", "pid", "mnt", "net"):
        if os.stat(f"/proc/self/ns/{name}").st_ino == settings["parent_namespaces"][name]:
            raise RuntimeError("shared namespace")
    mounts = Path("/proc/self/mountinfo").read_text().splitlines()
    if (os.readlink("/proc/self") != str(os.getpid()) or
            not any(line.split()[4] == "/proc" and line.split(" - ", 1)[1].startswith("proc ")
                    for line in mounts)):
        raise RuntimeError("isolated procfs unavailable")
    if set(name for _, name in socket.if_nameindex()) != {"lo"}:
        raise RuntimeError("isolated network unavailable")
    for address in ("192.0.2.1", "2001:db8::1"):
        try:
            with socket.create_connection((address, 443), timeout=.2):
                raise RuntimeError("unexpected network access")
        except OSError:
            pass
    if (os.listdir("/run/harness") != ["gateway.sock"] or
            any(Path(path).exists() for path in ("/run/credentials", "/run/docker.sock", "/run/dbus",
                                                "/var/lib", "/home", "/dev/nvidia0"))):
        raise RuntimeError("invalid run namespace")
    home = Path(os.environ["HERMES_HOME"])
    home.mkdir(mode=0o700, parents=True, exist_ok=True)
    enabled = settings["tools"]
    alias = settings["alias"]
    configuration = {
        "model": {"default": alias, "provider": "custom", "base_url": f"http://127.0.0.1:{MODEL_PORT}/v1",
                  "api_mode": "chat_completions", "context_length": settings["context"], "max_tokens": settings["output"]},
        "agent": {"max_turns": settings["model_calls"], "reasoning_effort": "none"},
        "fallback_model": None, "fallback_providers": [], "provider_fallbacks": [],
        "platform_toolsets": {"api_server": ["harness_synthetic"] if enabled else []},
        "tools": {"tool_search": {"enabled": "off"}},
        "memory": {"memory_enabled": False, "user_profile_enabled": False, "nudge_interval": 0},
        "compression": {"enabled": False}, "plugins": {"enabled": [], "disabled": ["*"]},
        "mcp_servers": {}, "checkpointing": {"enabled": False}, "skills": {"enabled": []},
        "display": {"interim_assistant_messages": False},
    }
    home.joinpath("config.yaml").write_text(json.dumps(configuration), encoding="utf-8")
    os.environ["OPENAI_API_KEY"] = "run-local-transport"
    # The per-run adapter enforces its own hard deadline. Model queue time is part of that budget.
    for variable in ("HERMES_API_TIMEOUT", "HERMES_API_CALL_STALE_TIMEOUT",
                     "HERMES_STREAM_READ_TIMEOUT", "HERMES_STREAM_STALE_TIMEOUT", "HERMES_LOCAL_STREAM_STALE_TIMEOUT"):
        os.environ[variable] = str(settings["timeout"])
    from gateway.config import PlatformConfig
    from gateway.platforms.api_server import APIServerAdapter

    register_tools(enabled, settings["timeout"], settings.get("manifest"))

    class IsolatedAPI(APIServerAdapter):
        def _create_agent(self, *args, **kwargs):
            if self.gateway_runner is not None:
                raise RuntimeError("session authority unavailable")
            agent = super()._create_agent(*args, **kwargs)
            if set(agent.valid_tool_names) != set(enabled) or agent.model != alias:
                raise RuntimeError("native agent policy mismatch")
            return agent

    api = IsolatedAPI(PlatformConfig(enabled=True, extra={
        "host": "127.0.0.1", "port": NATIVE_PORT, "key": settings["local_auth"],
        "model_name": "hermes-agent", "direct_model_requests": False,
    }))
    # Preflight the same factory that the native Run task uses. No GatewayRunner or other
    # platforms are started, so the session-authority branch cannot obtain a runnable agent.
    api._create_agent(session_id="harness_preflight")
    if api.gateway_runner is not None or not await api.connect():
        raise RuntimeError("native API unavailable")
    model = await asyncio.start_server(
        lambda reader, writer: relay(reader, writer, lambda: asyncio.open_unix_connection(MOUNT / "gateway.sock")),
        "127.0.0.1", MODEL_PORT, limit=65536,
    )
    native = await asyncio.start_unix_server(
        lambda reader, writer: relay(reader, writer, lambda: asyncio.open_connection("127.0.0.1", NATIVE_PORT)),
        MOUNT / "runtime.sock", limit=65536,
    )
    stop = asyncio.Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(signum, stop.set)
    try:
        await stop.wait()
    finally:
        model.close()
        native.close()
        await api.disconnect()


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    try:
        asyncio.run(main())
    except Exception:
        # Child stderr is never surfaced through the adapter or persisted in production.
        sys.exit(1)
