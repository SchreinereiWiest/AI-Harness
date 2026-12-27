import asyncio
from pathlib import Path
import tempfile

from aiohttp import ClientSession, ClientTimeout

from . import CONTRACT
from .audio import wav_pcm
from .config import Endpoint


async def http_preflight(settings, token):
    url = f"http://{settings.listener.authority}"
    headers = {"Authorization": "Bearer " + token.decode("ascii")}
    timeout = ClientTimeout(total=settings.limits.request_timeout_seconds + 2)
    async with ClientSession(timeout=timeout, trust_env=False, auto_decompress=False) as session:
        async with session.get(url + "/health", allow_redirects=False) as response:
            if response.status != 200 or (await response.json()).get("contract") != CONTRACT:
                raise ValueError("liveness probe failed")
        for auth in ({}, {"Authorization": "Bearer invalid-preflight-credential"}):
            async with session.get(url + "/capabilities", headers=auth, allow_redirects=False) as response:
                if response.status != 401:
                    raise ValueError("auth probe failed")
        async with session.get(url + "/capabilities", headers=headers, allow_redirects=False) as response:
            capabilities = await response.json()
            if (response.status != 200 or capabilities.get("contract") != CONTRACT
                    or capabilities["status"] != "ready" or capabilities["tts"]["voice"] != settings.voice
                    or capabilities["stt"]["model"] != settings.model):
                raise ValueError("readiness probe failed")
        async with session.post(url + "/tts", headers=headers, json={"text": "Guten Morgen."},
                                allow_redirects=False) as response:
            if response.status != 200 or response.content_type != "audio/wav":
                raise ValueError("synthesis probe failed")
            audio = bytearray()
            async for chunk in response.content.iter_chunked(65536):
                if len(audio) + len(chunk) > settings.limits.stt_upload_bytes:
                    raise ValueError("preflight audio exceeded limit")
                audio.extend(chunk)
            wav_pcm(audio, settings.limits.stt_audio_seconds)
        async with session.post(url + "/stt", headers={**headers, "Content-Type": "audio/wav"},
                                data=audio, allow_redirects=False) as response:
            result = await response.json()
            if response.status != 200 or result.get("final") is not True or not result.get("text"):
                raise ValueError("transcript probe failed")
    print("Speech Bridge HTTP preflight passed.", flush=True)


async def verify_boundary(settings, deny_tcp):
    with tempfile.TemporaryDirectory() as directory:
        if Path(directory).parent != Path("/tmp"):
            raise ValueError("unexpected temporary mount")
        if Path(directory).stat().st_mode & 0o077:
            raise ValueError("temporary space not private")

    async def blocked(value):
        host, port = value.rsplit(":", 1)
        endpoint = Endpoint(host.strip("[]"), int(port))
        if endpoint in (settings.stt, settings.tts):
            raise ValueError("negative probe overlaps provider")
        try:
            async with asyncio.timeout(1):
                _, writer = await asyncio.open_connection(endpoint.host, endpoint.port)
        except (OSError, TimeoutError):
            return
        writer.close()
        await writer.wait_closed()
        raise ValueError("unexpected egress")

    await asyncio.gather(*(blocked(endpoint) for endpoint in {settings.listener.authority, *deny_tcp}))
    print("Speech Bridge service-UID preflight passed. Confirm denied listeners and nftables counters.", flush=True)
