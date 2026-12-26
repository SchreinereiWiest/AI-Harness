from argparse import ArgumentParser
import asyncio
import logging
import os
from pathlib import Path
import sys

from aiohttp import ClientSession, ClientTimeout, web

from .adapter import Ledger, RunAdapter
from .gateway import ModelGateway
from .runtime import SandboxedRuntime
from .security import Settings, read_bounded, strict_json, token_from


def load_runtime(args, settings):
    credential_dir = os.environ.get("CREDENTIALS_DIRECTORY")
    if not credential_dir:
        raise ValueError("credentials unavailable")
    credentials = Path(credential_dir)
    inbound = token_from(credentials / "hermes-proxy-token")
    outbound = token_from(credentials / "harness-gateway-token")
    if inbound == outbound:
        raise ValueError("service identities must differ")
    return SandboxedRuntime(settings, args.bubblewrap, args.python, args.closure, args.code), inbound, outbound


async def verify_runtime(runtime):
    # The probe socket offers no routes, so preflight cannot request a model.
    if not await runtime.verify(web.Application()):
        raise ValueError("pinned runtime preflight failed")


async def preflight(args, settings):
    runtime, _, _ = load_runtime(args, settings)
    await verify_runtime(runtime)
    print("Hermes runtime, toolset, namespaces and procfs verified.", flush=True)
    async with ClientSession(connector=ModelGateway.connector(settings), trust_env=False,
                             timeout=ClientTimeout(total=10)) as session:
        async with session.post(settings.gateway_url + "/api/agent-gateway/v1/chat/completions",
                                json={}, allow_redirects=False) as response:
            if response.status != 403 or strict_json(await read_bounded(response.content)).get(
                    "error", {}).get("code") != "AGENT_DELEGATION_DENIED":
                raise ValueError("gateway TLS or authentication boundary unavailable")
    print("Gateway TLS and unauthenticated callback rejection verified.", flush=True)

    async def blocked(endpoint):
        host, port = endpoint.rsplit(":", 1)
        try:
            async with asyncio.timeout(1):
                _, writer = await asyncio.open_connection(host.strip("[]"), int(port))
        except (OSError, TimeoutError):
            return
        writer.close()
        await writer.wait_closed()
        raise ValueError(f"unexpected egress to {endpoint}")

    await asyncio.gather(*(blocked(endpoint) for endpoint in args.deny_tcp))
    if args.deny_tcp:
        print("Service-identity TCP egress negative checks passed.", flush=True)


async def make_app(args, settings):
    if args.run_lock is not None:
        # Validate permissions without taking a lease during generation activation.
        args.run_lock.open("rb").close()
    runtime, inbound, outbound = load_runtime(args, settings)
    gateway_ssl = ModelGateway.connector(settings)
    session = ClientSession(connector=gateway_ssl, trust_env=False)
    try:
        await verify_runtime(runtime)
        ledger = Ledger(settings.state)
        adapter = RunAdapter(settings, runtime, ModelGateway(settings, outbound, session), inbound, ledger,
                             verified=True, run_lock=args.run_lock)
        app = adapter.mount()

        async def cleanup(_app):
            await session.close()

        app.on_cleanup.append(cleanup)
        return app
    except BaseException:
        await session.close()
        raise


def main():
    parser = ArgumentParser()
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--deny-tcp", action="append", default=[])
    parser.add_argument("--run-lock", type=Path)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--bubblewrap", required=True)
    parser.add_argument("--python", required=True)
    parser.add_argument("--closure", type=Path, required=True)
    parser.add_argument("--code", required=True)
    args = parser.parse_args()
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    try:
        settings = Settings.load(args.config)
        if args.preflight:
            asyncio.run(preflight(args, settings))
            return
        web.run_app(make_app(args, settings), host=settings.listen, port=settings.port, access_log=None, print=None,
                    handler_cancellation=False, shutdown_timeout=5)
    except Exception:
        print("Harness Node adapter: startup or runtime preflight failed.", file=sys.stderr)
        sys.exit(1)
