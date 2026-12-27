from argparse import ArgumentParser
import asyncio
from dataclasses import asdict
import fcntl
import hmac
import json
import logging
import os
from pathlib import Path
import signal
import stat
import sys
import time
from datetime import datetime, timezone

from aiohttp import web
from aiohttp.web_protocol import RequestHandler, RequestPayloadError

from . import CONTRACT, VERSION
from .audio import PCM_RATES, STT_RATE, elapsed_ms, normalize, wav_pcm, wav_response
from .config import Settings
from .provider import Provider
from .security import BridgeError, load_token, strict_json
from .stt import transcribe
from .tts import synthesize

TTS_JSON_BYTES = 16384
CAPACITY_DISCOVERY = 8
METHODS = {"/health": "GET", "/capabilities": "GET", "/stt": "POST", "/tts": "POST"}
LOG = logging.getLogger("harness_speech_bridge")


def error_response(status, code):
    headers = {}
    if status == 401:
        headers["WWW-Authenticate"] = 'Bearer realm="speech-bridge"'
    if status == 429:
        headers["Retry-After"] = "1"
    return web.json_response({"error": {"code": code}}, status=status, headers=headers)


def close_response(response):
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.force_close()
    return response


class HTTPProtocol(RequestHandler):
    def connection_made(self, transport):
        super().connection_made(transport)
        self.header_deadline = self._loop.call_later(5, transport.close)

    def connection_lost(self, exc):
        self.header_deadline.cancel()
        super().connection_lost(exc)

    def handle_error(self, request, status=500, exc=None, message=None):
        if request.writer.output_size:
            raise ConnectionError("response already started")
        code = "invalid_http" if status < 500 else "internal_error"
        return close_response(error_response(status, code))


class HTTPServer(web.Server):
    def __init__(self, handler):
        super().__init__(handler, handler_cancellation=True)

    def __call__(self):
        if len(self.connections) >= 32:
            return RejectConnection()
        return HTTPProtocol(
            self, loop=self._loop, access_log=None, auto_decompress=False, max_line_size=2048,
            max_field_size=2048, max_headers=32, read_bufsize=16384, lingering_time=0,
        )


class RejectConnection(asyncio.Protocol):
    def connection_made(self, transport):
        transport.close()


async def read_body(request, limit):
    if request.content_length is not None and request.content_length > limit:
        raise BridgeError(413, "body_too_large")
    body = bytearray()
    async for chunk in request.content.iter_chunked(65536):
        if len(body) + len(chunk) > limit:
            raise BridgeError(413, "body_too_large")
        body.extend(chunk)
    return body


def tts_text(body, settings):
    try:
        raw = strict_json(body)
        if not isinstance(raw, dict) or set(raw) - {"text", "voice"} or not isinstance(raw.get("text"), str):
            raise ValueError("bad schema")
        text = raw["text"]
        text.encode("utf-8")
        if not text.strip() or any(ord(char) < 32 and char not in "\r\n\t" or ord(char) == 127 for char in text):
            raise ValueError("invalid plaintext")
    except (ValueError, RecursionError):
        raise BridgeError(400, "invalid_tts_input") from None
    if "voice" in raw and raw["voice"] != settings.voice:
        raise BridgeError(400, "voice_not_allowed")
    if len(text) > settings.limits.tts_text_chars:
        raise BridgeError(413, "text_too_long")
    return text


class Bridge:
    def __init__(self, settings, token, ffmpeg):
        self.settings = settings
        self.token = token
        self.ffmpeg = ffmpeg
        self.providers = {kind: Provider(kind, settings) for kind in ("stt", "tts")}
        self.discovering = 0

    async def capabilities(self):
        if self.discovering >= CAPACITY_DISCOVERY:
            raise BridgeError(429, "capacity_exceeded")
        self.discovering += 1
        try:
            stt, tts = await asyncio.gather(*(provider.readiness() for provider in self.providers.values()))
        finally:
            self.discovering -= 1
        ready_count = sum(service["status"] == "ready" for service in (stt, tts))
        return web.json_response({
            "contract": CONTRACT, "version": VERSION, "status": ("unavailable", "degraded", "ready")[ready_count],
            "stt": {**stt, "language": self.settings.language if stt["status"] == "ready" else None,
                    "model": self.settings.model if stt["status"] == "ready" else None,
                    "input": {"contentType": "audio/wav", "encoding": "pcm_s16le", "sampleRatesHz": sorted(PCM_RATES),
                              "channels": [1, 2]}, "streaming": False},
            "tts": {**tts, "voice": self.settings.voice if tts["status"] == "ready" else None,
                    "language": self.settings.language if tts["status"] == "ready" else None,
                    "output": {"contentType": "audio/wav", "encoding": "pcm_s16le", "sampleRatesHz": sorted(PCM_RATES),
                               "channels": [1, 2]}, "streaming": False},
            "limits": {**asdict(self.settings.limits), "tts_json_bytes": TTS_JSON_BYTES},
        })

    async def dispatch(self, request, operation, timings, start):
        if request.raw_path not in METHODS:
            raise BridgeError(400 if "?" in request.raw_path else 404,
                              "query_not_allowed" if "?" in request.raw_path else "unknown_operation")
        if request.method != METHODS[request.raw_path]:
            response = error_response(405, "method_not_allowed")
            response.headers["Allow"] = METHODS[request.raw_path]
            return response
        if operation != "health":
            values = request.headers.getall("Authorization", [])
            if len(values) != 1 or not values[0].isascii():
                raise BridgeError(401, "unauthorized")
            scheme, _, supplied = values[0].partition(" ")
            if scheme.lower() != "bearer" or not hmac.compare_digest(supplied.encode("ascii"), self.token):
                raise BridgeError(401, "unauthorized")
        if any(header in request.headers for header in ("Expect", "Upgrade", "Trailer")):
            raise BridgeError(400, "unsupported_header")
        if "Content-Encoding" in request.headers:
            raise BridgeError(415, "unsupported_content_encoding")
        if request.method == "GET" and (request.content_length or "Transfer-Encoding" in request.headers):
            raise BridgeError(400, "unexpected_body")
        if operation == "health":
            return web.json_response({"status": "ok", "service": "harness-speech-bridge", "contract": CONTRACT})
        if operation == "capabilities":
            return await self.capabilities()

        media_types = [value.lower().strip() for value in request.headers.getall("Content-Type", [])]
        if operation == "stt" and media_types != ["audio/wav"]:
            raise BridgeError(415, "unsupported_media_type")
        if operation == "tts" and media_types != ["application/json"]:
            raise BridgeError(415, "unsupported_media_type")
        provider = self.providers[operation]
        provider.admit()
        try:
            if operation == "tts":
                text = tts_text(await read_body(request, TTS_JSON_BYTES), self.settings)
                audio_format, pcm = await synthesize(provider, text, timings)
                return web.Response(body=wav_response(audio_format, pcm), content_type="audio/wav")
            limits = self.settings.limits
            body = await read_body(request, limits.stt_upload_bytes)
            audio_format, samples = wav_pcm(body, limits.stt_audio_seconds)
            timings["audioDurationMs"] = audio_format.duration_ms(len(samples))
            decode_start = time.monotonic()
            try:
                pcm = await normalize(self.ffmpeg, audio_format, samples, limits.stt_audio_seconds)
            finally:
                timings["decodeMs"] = elapsed_ms(decode_start)
            if pcm.count(0) == len(pcm):
                raise BridgeError(422, "silence")
            result = await transcribe(provider, self.settings.language, pcm, timings)
            return web.json_response({**result,
                "audio": {"durationMs": timings["audioDurationMs"], "sampleRateHz": STT_RATE, "channels": 1,
                          "encoding": "pcm_s16le"},
                "timings": {key: timings[key] for key in ("decodeMs", "transcriptMs")} | {"totalMs": elapsed_ms(start)},
            })
        finally:
            provider.active -= 1

    async def handle(self, request):
        request.protocol.header_deadline.cancel()
        start = time.monotonic()
        operation = request.raw_path[1:] if request.raw_path in METHODS else "unknown"
        timings = {}
        code = None
        status = 200
        try:
            async with asyncio.timeout(self.settings.limits.request_timeout_seconds):
                response = await self.dispatch(request, operation, timings, start)
            status = response.status
            if status == 405:
                code = "method_not_allowed"
        except asyncio.CancelledError:
            status, code = 499, "client_disconnected_or_shutdown"
            raise
        except TimeoutError:
            status, code = 504, "request_timeout"
            response = error_response(status, code)
        except BridgeError as error:
            status, code = error.status, error.code
            response = error_response(status, code)
        except RequestPayloadError:
            status, code = 400, "invalid_body"
            response = error_response(status, code)
        except Exception:
            status, code = 500, "internal_error"
            response = error_response(status, code)
        finally:
            LOG.info(json.dumps({
                "timestamp": datetime.now(timezone.utc).isoformat(), "operation": operation,
                "status": status, "error": code, "totalMs": elapsed_ms(start), **timings,
            }))
        return close_response(response)


async def serve(settings, token, ffmpeg):
    if not os.path.isabs(ffmpeg) or not os.access(ffmpeg, os.X_OK):
        raise ValueError("executable FFmpeg path required")
    directory = settings.runtime_dir.stat()
    if not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.getuid() or directory.st_mode & 0o077:
        raise ValueError("private runtime directory required")
    # One service process may own the admission markers at a time.
    with (settings.runtime_dir / "bridge.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        loop = asyncio.get_running_loop()
        stop = asyncio.Event()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, stop.set)
        bridge = Bridge(settings, token, ffmpeg)
        runner = web.ServerRunner(HTTPServer(bridge.handle), shutdown_timeout=5)
        await runner.setup()
        try:
            site = web.TCPSite(runner, settings.listener.host, settings.listener.port, backlog=32)
            await site.start()
            await stop.wait()
        finally:
            await runner.cleanup()


def main():
    from .preflight import http_preflight, verify_boundary

    parser = ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--preflight", action="store_true")
    mode.add_argument("--verify-boundary", action="store_true")
    mode.add_argument("--version", action="store_true")
    parser.add_argument("--config", type=Path)
    parser.add_argument("--ffmpeg", default="/usr/bin/ffmpeg")
    parser.add_argument("--deny-tcp", action="append", default=[])
    args = parser.parse_args()
    if args.version:
        print(f"harness-speech-bridge {VERSION} ({CONTRACT})")
        return
    if args.config is None:
        parser.error("--config is required")
    os.umask(0o077)
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    # HTTP parser failures and unexpected task errors can contain raw peer data.
    for name in ("aiohttp", "asyncio"):
        logger = logging.getLogger(name)
        logger.propagate = False
        logger.handlers = [logging.NullHandler()]
    try:
        settings = Settings.load(args.config)
        if args.verify_boundary:
            asyncio.run(verify_boundary(settings, args.deny_tcp))
        else:
            token = load_token(os.environ["CREDENTIALS_DIRECTORY"])
            if args.preflight:
                asyncio.run(http_preflight(settings, token))
            else:
                asyncio.run(serve(settings, token, args.ffmpeg))
    except Exception:
        print("Harness Speech Bridge: startup or preflight failed.", file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
