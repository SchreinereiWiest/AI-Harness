from argparse import ArgumentParser
import logging
import os
from pathlib import Path
import sys
from http.client import HTTPConnection

from aiohttp import ClientSession, web

from .adapter import Ledger, RunAdapter
from .gateway import ModelGateway
from .runtime import SandboxedRuntime
from .security import Settings, token_from


async def make_app(args):
    settings = Settings.load(args.config, container=args.container)
    credentials = args.credentials
    inbound = token_from(credentials / "hermes-proxy-token")
    outbound = token_from(credentials / "harness-gateway-token")
    if inbound == outbound:
        raise ValueError("service identities must differ")
    gateway_ssl = ModelGateway.connector(settings)
    runtime = SandboxedRuntime(settings, args.bubblewrap, args.python, args.closure, args.code)
    session = ClientSession(connector=gateway_ssl, trust_env=False)
    try:
        # The probe socket intentionally offers no routes. Runtime startup cannot send a model call.
        verified = await runtime.verify(web.Application())
        if not verified:
            raise ValueError("pinned runtime preflight failed")
        ledger = Ledger(settings.state)
        adapter = RunAdapter(settings, runtime, ModelGateway(settings, outbound, session), inbound, ledger, verified=True)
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
    parser.add_argument("--container", action="store_true")
    parser.add_argument("--check-health", action="store_true")
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--credentials", type=Path, default=os.environ.get("CREDENTIALS_DIRECTORY"))
    parser.add_argument("--bubblewrap", required=True)
    parser.add_argument("--python", required=True)
    parser.add_argument("--closure", type=Path, required=True)
    parser.add_argument("--code", required=True)
    args = parser.parse_args()
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    try:
        settings = Settings.load(args.config, container=args.container)
        if args.check_health:
            connection = HTTPConnection(settings.listen, settings.port, timeout=1)
            try:
                connection.request("GET", "/health")
                if connection.getresponse().status != 200:
                    sys.exit(1)
            finally:
                connection.close()
            return
        if args.credentials is None:
            raise ValueError("credentials unavailable")
        web.run_app(make_app(args), host=settings.listen, port=settings.port, access_log=None, print=None,
                    handler_cancellation=False, shutdown_timeout=5)
    except Exception:
        print("Harness Node adapter: startup or runtime preflight failed.", file=sys.stderr)
        sys.exit(1)
