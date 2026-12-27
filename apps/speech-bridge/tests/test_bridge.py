import asyncio
from dataclasses import replace
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
import wave

from aiohttp import ClientSession, web

from harness_speech_bridge.audio import PCM, normalize, wav_response
from harness_speech_bridge.config import Endpoint, Limits, Settings
from harness_speech_bridge.preflight import http_preflight
from harness_speech_bridge.protocol import ProtocolError, read_event
from harness_speech_bridge.security import BridgeError, load_token
from harness_speech_bridge.server import Bridge, HTTPServer
from mock_wyoming import MockWyoming, frame

TOKEN = b"test-only-synthetic-bridge-credential"
AUTH = {"Authorization": "Bearer " + TOKEN.decode()}
WAV = {**AUTH, "Content-Type": "audio/wav"}
FFMPEG = os.environ.get("SPEECH_TEST_FFMPEG") or shutil.which("ffmpeg")


def fixture(*, rate=44100, channels=2, seconds=0.1, silent=False):
    sample = b"\x00\x00" if silent else b"\x00\x05"
    return wav_response(PCM(rate, channels), sample * channels * int(rate * seconds))


class ProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def test_fragmentation_utf8_and_coalescing(self):
        reader = asyncio.StreamReader(limit=2048)
        raw = frame("info", {"name": "Grüße"}) + frame("audio-chunk", {"rate": 22050}, b"\x00\x99")
        pending = asyncio.create_task(read_event(reader))
        for byte in raw[:36]:
            reader.feed_data(bytes([byte]))
            await asyncio.sleep(0)
        reader.feed_data(raw[36:])
        self.assertEqual((await pending).data, {"name": "Grüße"})
        self.assertEqual((await read_event(reader)).payload, b"\x00\x99")

    async def test_malformed_headers_and_eof(self):
        invalid = [
            b"not json\n", b'{"type":true}\n', b'{"type":"info","type":"info"}\n',
            b'{"type":"info","data_length":true}\n', b'{"type":"info","payload_length":-1}\n',
            b'{"type":"info","payload_length":1.0}\n', b'{"type":"info","data_length":9999999}\n',
            b'{"type":"info","payload_length":9999999}\n', b'{"type":"info","data_length":10}\n{}',
            b'{"type":"info","data_length":1}\n\xff', b'{"type":"info","data_length":2}\n[]',
            b'{"type":"info","payload_length":2}\n\x01', b'{"type":"info","data_length":2,"data":[]}\n{}',
            b'{"type":"info","data":{},"data_length":3}\n123', b"a" * 2049 + b"\n", b'{"type":"info"}',
        ]
        for bad in invalid:
            with self.subTest(header=bad[:80]):
                reader = asyncio.StreamReader(limit=2048)
                reader.feed_data(bad)
                reader.feed_eof()
                with self.assertRaises(ProtocolError):
                    await read_event(reader)

    async def test_inline_and_trailing_data(self):
        reader = asyncio.StreamReader(limit=2048)
        reader.feed_data(b'{"type":"info","data":{"a":1},"data_length":7}\n{"b":2}')
        self.assertEqual((await read_event(reader)).data, {"a": 1, "b": 2})

    async def test_credentials_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "speech-proxy-token"
            with self.assertRaises(FileNotFoundError):
                load_token(directory)
            path.write_bytes(b"not valid\n")
            with self.assertRaises(ValueError):
                load_token(directory)
            path.write_bytes(TOKEN + b"\n")
            self.assertEqual(load_token(directory), TOKEN)


class ContractTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertTrue(FFMPEG, "Install FFmpeg or set SPEECH_TEST_FFMPEG")
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.stt, self.tts = MockWyoming("stt"), MockWyoming("tts")
        stt = Endpoint("127.0.0.1", await self.stt.start())
        tts = Endpoint("127.0.0.1", await self.tts.start())
        self.addAsyncCleanup(self.stt.stop)
        self.addAsyncCleanup(self.tts.stop)
        self.settings = Settings(Endpoint("127.0.0.1", 18444), stt, tts, directory,
                                 limits=Limits(stt_audio_seconds=1, tts_audio_seconds=1, request_timeout_seconds=1,
                                               connect_timeout_ms=200, discovery_timeout_ms=300))
        self.session = await self.enterAsyncContext(ClientSession())
        await self.start_bridge()

    async def start_bridge(self, ffmpeg=FFMPEG):
        self.bridge = Bridge(self.settings, TOKEN, ffmpeg)
        self.runner = web.ServerRunner(HTTPServer(self.bridge.handle), shutdown_timeout=0.5)
        await self.runner.setup()
        self.addAsyncCleanup(self.runner.cleanup)
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.port = site._server.sockets[0].getsockname()[1]
        self.url = f"http://127.0.0.1:{self.port}"

    async def request(self, method, path, *, status=200, code=None, headers=AUTH, **kwargs):
        async with self.session.request(method, self.url + path, headers=headers, **kwargs) as result:
            self.assertEqual(result.status, status, await result.read())
            if code:
                self.assertEqual(await result.json(), {"error": {"code": code}})
            if result.content_type == "audio/wav":
                return await result.read()
            return await result.json()

    async def test_contract_preflight_and_formats(self):
        health = await self.request("GET", "/health", headers={})
        self.assertEqual(health, {"status": "ok", "service": "harness-speech-bridge", "contract": "speech-bridge-v1"})
        self.assertEqual(self.stt.discoveries + self.tts.discoveries, 0)
        caps = await self.request("GET", "/capabilities")
        self.assertEqual(caps["status"], "ready")
        self.assertEqual(caps["stt"]["programVersion"], "1.2.3")
        self.assertEqual(caps["stt"]["model"], self.settings.model)
        self.assertEqual(caps["tts"]["voice"], self.settings.voice)
        self.assertTrue(caps["tts"]["providerAdvertisesStreaming"])
        self.assertFalse(caps["tts"]["streaming"])
        self.assertNotIn("another-voice", json.dumps(caps))
        await http_preflight(replace(self.settings, listener=Endpoint("127.0.0.1", self.port)), TOKEN)
        audio = await self.request("POST", "/tts", json={"text": "Käse & Öl.", "voice": self.settings.voice})
        with wave.open(io.BytesIO(audio), "rb") as wav:
            self.assertEqual((wav.getframerate(), wav.getnchannels(), wav.getsampwidth(), wav.getnframes()),
                             (22050, 1, 2, 4410))
        self.assertEqual(self.tts.requests[-1].data, {"text": "Käse & Öl.", "voice": {"name": self.settings.voice}})
        result = await self.request("POST", "/stt", headers=WAV, data=fixture())
        self.assertEqual((result["text"], result["final"], result["language"]), ("Grüße aus dem Test.", True, "de"))
        self.assertEqual(result["audio"], {"durationMs": 100, "sampleRateHz": 16000, "channels": 1, "encoding": "pcm_s16le"})
        self.assertEqual(set(result["timings"]), {"decodeMs", "transcriptMs", "totalMs"})
        self.assertEqual(self.stt.requests[-4].data, {"name": "small-int8", "language": "de"})
        chunk = self.stt.requests[-2]
        self.assertEqual((chunk.type, chunk.data, len(chunk.payload)),
                         ("audio-chunk", {"rate": 16000, "width": 2, "channels": 1}, 3200))
        self.assertEqual((self.stt.discoveries, self.tts.discoveries), (1, 1))

    async def test_auth_operation_and_body_rejections(self):
        for headers in ({}, {"Authorization": "Bearer incorrect"}, list(AUTH.items()) * 2):
            await self.request("GET", "/capabilities", headers=headers, status=401, code="unauthorized")
        await self.request("GET", "/stt", status=405, code="method_not_allowed")
        await self.request("GET", "/capabilities?voice=other", status=400, code="query_not_allowed")
        await self.request("GET", "/other", status=404, code="unknown_operation")
        await self.request("GET", "/health", data=b"bad", status=400, code="unexpected_body")
        await self.request("POST", "/stt", headers={**AUTH, "Content-Type": "audio/webm"}, data=b"x",
                           status=415, code="unsupported_media_type")
        await self.request("POST", "/stt", headers={**WAV, "Content-Encoding": "gzip"}, data=b"x",
                           status=415, code="unsupported_content_encoding")
        for data in (b"file:///etc/test", b"https://example.invalid/fixture.wav", fixture() + b"extra",
                     fixture()[:44], fixture()[:20] + b"\x03" + fixture()[21:]):
            await self.request("POST", "/stt", headers=WAV, data=data, status=415, code="invalid_wav")
        for body in ({"text": "probe", "model": "other"}, {"text": "\u0000"}, {"text": "  "}):
            await self.request("POST", "/tts", json=body, status=400, code="invalid_tts_input")
        await self.request("POST", "/tts", json={"text": "probe", "voice": "another-voice"},
                           status=400, code="voice_not_allowed")
        await self.request("POST", "/tts", json={"text": "a" * 1001}, status=413, code="text_too_long")
        await self.request("POST", "/tts", headers={**AUTH, "Content-Type": "application/json"},
                           data=b'{"text":"a","text":"b"}', status=400, code="invalid_tts_input")
        await self.request("POST", "/stt", headers=WAV, data=fixture(seconds=1.1), status=413, code="audio_too_long")
        await self.request("POST", "/stt", headers=WAV, data=io.BytesIO(b"x" * (8 * 1024 * 1024 + 1)),
                           status=413, code="body_too_large")

        async def oversized():
            for _ in range(2):
                yield b"a" * 10000

        await self.request("POST", "/tts", headers={**AUTH, "Content-Type": "application/json"}, data=oversized(),
                           status=413, code="body_too_large")
        self.assertEqual(self.stt.jobs + self.tts.jobs, 0)

    async def test_silence_empty_and_unreported_language(self):
        await self.request("POST", "/stt", headers=WAV, data=fixture(silent=True), status=422, code="silence")
        self.assertEqual(self.stt.jobs, 0)
        self.stt.transcript = {"text": "  "}
        await self.request("POST", "/stt", headers=WAV, data=fixture(), status=422, code="empty_transcript")
        self.stt.transcript = {"text": "Synthetischer Text"}
        transcript = await self.request("POST", "/stt", headers=WAV, data=fixture())
        self.assertNotIn("language", transcript)

    async def test_decoder_failure_does_not_send_audio(self):
        await self.start_bridge("/nonexistent/synthetic-ffmpeg")
        await self.request("POST", "/stt", headers=WAV, data=fixture(), status=502, code="decoder_failed")
        self.assertEqual(self.stt.jobs, 0)

    async def test_profile_version_and_provider_outage(self):
        self.settings = replace(self.settings, stt_version="unknown-pin")
        del self.tts.info["tts"][0]["supports_synthesize_streaming"]
        await self.start_bridge()
        caps = await self.request("GET", "/capabilities")
        self.assertEqual(caps["status"], "degraded")
        self.assertIsNone(caps["stt"]["language"])
        self.assertIsNone(caps["tts"]["providerAdvertisesStreaming"])
        await self.request("POST", "/stt", headers=WAV, data=fixture(), status=503, code="profile_unavailable")
        await self.tts.stop()
        self.bridge.providers["tts"].cache_until = 0
        caps = await self.request("GET", "/capabilities")
        self.assertEqual(caps["status"], "unavailable")
        self.assertEqual(caps["tts"]["reason"], "provider_unavailable")

    async def test_bad_tts_format_and_unfinished_transcript(self):
        self.tts.behavior = "mismatch"
        self.stt.behavior = "incomplete"
        await self.request("POST", "/tts", json={"text": "Guten Morgen."}, status=502, code="provider_protocol")
        await self.request("POST", "/stt", headers=WAV, data=fixture(), status=502, code="provider_incomplete")
        caps = await self.request("GET", "/capabilities")
        self.assertEqual(caps["status"], "unavailable")

    async def test_oversized_tts_with_terminal_event_is_recoverable(self):
        self.tts.behavior = "too_long"
        await self.request("POST", "/tts", json={"text": "Guten Morgen."}, status=413, code="audio_too_long")
        self.tts.behavior = "normal"
        await self.request("POST", "/tts", json={"text": "Guten Morgen."})
        self.assertEqual(self.tts.jobs, 2)

    async def test_provider_error_and_unknown_events_are_sanitized(self):
        self.tts.behavior = "error"
        self.stt.behavior = "unexpected"
        await self.request("POST", "/tts", json={"text": "Guten Morgen."}, status=502, code="provider_rejected")
        await self.request("POST", "/stt", headers=WAV, data=fixture(), status=502, code="provider_protocol")

    async def test_disconnect_and_independent_backpressure(self):
        self.tts.behavior = "wait"
        request = asyncio.create_task(self.request("POST", "/tts", json={"text": "Guten Morgen."}))
        try:
            await asyncio.wait_for(self.tts.started.wait(), 1)
            await self.request("POST", "/tts", json={"text": "Guten Morgen."}, status=429, code="capacity_exceeded")
            await self.request("POST", "/stt", headers=WAV, data=fixture())
        finally:
            request.cancel()
            await asyncio.gather(request, return_exceptions=True)
        await asyncio.wait_for(self.tts.disconnected.wait(), 1)
        await self.request("POST", "/tts", json={"text": "Guten Morgen."}, status=503, code="provider_quarantined")
        self.assertEqual(self.tts.jobs, 1)
        self.assertEqual(self.bridge.providers["tts"].active, 0)
        await self.start_bridge()
        await self.request("POST", "/tts", json={"text": "Guten Morgen."}, status=503, code="provider_quarantined")

    async def test_provider_timeout_closes_socket(self):
        self.tts.behavior = "wait"
        await self.request("POST", "/tts", json={"text": "Guten Morgen."}, status=504, code="request_timeout")
        await asyncio.wait_for(self.tts.disconnected.wait(), 1)

    async def test_unparseable_http_is_sanitized(self):
        reader, writer = await asyncio.open_connection("127.0.0.1", self.port)
        writer.write(b"GET /health HTTP/1.1\r\nAuthorization private-placeholder\r\n\r\n")
        response = await asyncio.wait_for(reader.read(), 1)
        self.assertIn(b"400 Bad Request", response)
        self.assertNotIn(b"private-placeholder", response)
        writer.close()
        await writer.wait_closed()

    async def test_cancel_reaps_ffmpeg(self):
        directory = self.settings.runtime_dir
        binary = directory / "slow-decoder"
        pid_file = directory / "pid"
        binary.write_text(f"#!{sys.executable}\nimport os, time\nopen({str(pid_file)!r}, 'w').write(str(os.getpid()))\ntime.sleep(30)\n")
        binary.chmod(0o700)
        task = asyncio.create_task(normalize(str(binary), PCM(16000, 1), b"\0\1" * 1600, 1))
        try:
            async with asyncio.timeout(2):
                while not pid_file.exists() or not pid_file.stat().st_size:
                    await asyncio.sleep(0.01)
        finally:
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        with self.assertRaises(ProcessLookupError):
            os.kill(int(pid_file.read_text()), 0)

    async def test_decoded_output_is_bounded(self):
        binary = self.settings.runtime_dir / "expanding-decoder"
        binary.write_text(f"#!{sys.executable}\nimport sys\nsys.stdout.buffer.write(bytes(200000))\n")
        binary.chmod(0o700)
        with self.assertRaises(BridgeError) as raised:
            await normalize(str(binary), PCM(16000, 1), b"\0\1" * 1600, 1)
        self.assertEqual((raised.exception.status, raised.exception.code), (413, "audio_too_long"))
