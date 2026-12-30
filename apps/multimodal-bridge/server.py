"""Private, offline OpenCLIP inference for the Harness embedding contract."""
import argparse
import asyncio
import base64
import binascii
from dataclasses import dataclass
import hashlib
import hmac
from io import BytesIO
import json
import logging
import math
import os
from pathlib import Path
import re

from aiohttp import web

MAX_IMAGE_BYTES = 4 * 1024 * 1024
MAX_BODY_BYTES = 6 * 1024 * 1024
MARKER = re.compile(r"[A-Za-z0-9._:-]{1,128}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")


@dataclass(frozen=True)
class Settings:
    model: str
    modelDigest: str
    space: str
    preprocessing: str
    dimensions: int
    architecture: str
    checkpoint: Path
    device: str
    port: int

    @classmethod
    def load(cls, path):
        data = json.loads(path.read_text())
        if set(data) != {
            "model", "modelDigest", "space", "preprocessing", "dimensions",
            "architecture", "checkpoint", "device", "port",
        }:
            raise ValueError("configuration fields")
        if not all(isinstance(data[key], str) and MARKER.fullmatch(data[key])
                   for key in ("model", "space", "preprocessing")):
            raise ValueError("model identifiers")
        if not DIGEST.fullmatch(data["modelDigest"]):
            raise ValueError("model digest")
        if not all(type(data[key]) is int and 1 <= data[key] <= bound
                   for key, bound in (("dimensions", 2048), ("port", 65535))):
            raise ValueError("model limits")
        if data["architecture"] not in ("ViT-B-32", "ViT-B-16", "ViT-L-14"):
            raise ValueError("model architecture")
        checkpoint = Path(data["checkpoint"])
        if not checkpoint.is_absolute() or checkpoint.suffix != ".safetensors" or not checkpoint.is_file():
            raise ValueError("local model checkpoint")
        if data["device"] not in ("cuda", "cpu"):
            raise ValueError("model device")
        return cls(**(data | {"checkpoint": checkpoint}))

    def contract(self):
        return {
            "version": 1, "model": self.model, "modelDigest": self.modelDigest, "space": self.space,
            "preprocessing": self.preprocessing, "dimensions": self.dimensions,
        }


def verify_checkpoint(settings):
    with settings.checkpoint.open("rb") as source:
        actual = f"sha256:{hashlib.file_digest(source, 'sha256').hexdigest()}"
    if not hmac.compare_digest(actual, settings.modelDigest):
        raise ValueError("model digest mismatch")


def decode_png(value):
    from PIL import Image

    if not isinstance(value, str) or not value or len(value) > 4 * ((MAX_IMAGE_BYTES + 2) // 3):
        raise ValueError("image limit")
    try:
        data = base64.b64decode(value, validate=True)
    except binascii.Error:
        raise ValueError("image coding") from None
    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError("image limit")
    try:
        with Image.open(BytesIO(data), formats=("PNG",)) as original:
            width, height = original.size
            if (not 1 <= width <= 2048 or not 1 <= height <= 2048 or width * height > 4_000_000
                    or original.n_frames != 1):
                raise ValueError("image dimensions")
            original.load()
            return original.convert("RGB")
    except Image.DecompressionBombError:
        raise ValueError("image dimensions") from None



class OpenClipModel:
    def __init__(self, settings):
        os.environ.update({"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1"})
        import open_clip
        import torch
        from open_clip.tokenizer import SimpleTokenizer
        from safetensors.torch import load_file

        verify_checkpoint(settings)
        if settings.device == "cuda" and not torch.cuda.is_available():
            raise ValueError("configured CUDA device unavailable")
        self.device = settings.device
        self.torch = torch
        self.dimensions = settings.dimensions
        self.model, _, self.preprocess = open_clip.create_model_and_transforms(
            settings.architecture, pretrained=None, device="cpu",
        )
        self.model.load_state_dict(load_file(str(settings.checkpoint), device="cpu"), strict=True)
        self.model.eval().to(self.device)
        self.tokenizer = SimpleTokenizer(context_length=self.model.context_length)
        self.embed("text", "synthetic verification")

    def embed(self, modality, value):
        with self.torch.inference_mode():
            if modality == "image":
                source = self.preprocess(decode_png(value)).unsqueeze(0).to(self.device)
                vector = self.model.encode_image(source, normalize=True)
            else:
                tokens = self.tokenizer([value]).to(self.device)
                vector = self.model.encode_text(tokens, normalize=True)
            if vector.shape != (1, self.dimensions):
                raise ValueError("vector dimension")
            return vector[0].float().cpu().tolist()


def create_app(settings, token, model):
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
        raise ValueError("service token")
    allowed = f"Bearer {token}"
    contract = settings.contract()
    active = None
    app = web.Application(client_max_size=MAX_BODY_BYTES)

    def authenticated(request):
        values = request.headers.getall("Authorization", [])
        return (len(values) == 1 and values[0].isascii() and hmac.compare_digest(values[0], allowed)
                and "Origin" not in request.headers and "Cookie" not in request.headers)

    async def health(request):
        if not authenticated(request):
            return web.json_response({"code": "UNAUTHORIZED"}, status=401)
        return web.json_response({"status": "ok", "contract": "local-multimodal-embedding-v1"})

    async def infer(request):
        nonlocal active
        if not authenticated(request):
            return web.json_response({"code": "UNAUTHORIZED"}, status=401)
        if request.content_type != "application/json" or request.query_string:
            return web.json_response({"code": "INVALID_REQUEST"}, status=400)
        try:
            data = await request.json()
            modality = data["modality"]
            if modality not in ("text", "image") or set(data) != set(contract) | {"modality", modality}:
                raise ValueError("input fields")
            if any(type(data[key]) is not type(expected) or data[key] != expected for key, expected in contract.items()):
                raise ValueError("model contract")
            value = data[modality]
            if not isinstance(value, str) or not value.strip():
                raise ValueError("input")
            if modality == "text" and (len(value) > 1024 or len(value.encode("utf-8")) > 2048):
                raise ValueError("text limit")
        except (ValueError, KeyError, TypeError):
            return web.json_response({"code": "INVALID_REQUEST"}, status=400)
        if active is not None and not active.done():
            return web.json_response({"code": "BUSY"}, status=429)

        async def execute():
            try:
                vector = await asyncio.to_thread(model.embed, modality, value)
                if (len(vector) != settings.dimensions or
                        not all(type(item) is float and math.isfinite(item) for item in vector) or
                        not 0.99 <= math.hypot(*vector) <= 1.01):
                    return None
                return vector
            except (OSError, ValueError, RuntimeError):
                return None

        # A dropped client socket cannot release the active model slot.
        active = asyncio.create_task(execute())
        vector = await asyncio.shield(active)
        if vector is None:
            return web.json_response({"code": "EMBEDDING_UNAVAILABLE"}, status=422)
        response = {key: value for key, value in contract.items() if key != "model"}
        return web.json_response(response | {"modality": modality, "vector": vector},
                                 headers={"Cache-Control": "no-store"})

    app.router.add_get("/health", health, allow_head=False)
    app.router.add_post("/v1/embeddings", infer)
    return app


def main():
    parser = argparse.ArgumentParser(description="Harness private OpenCLIP bridge")
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--credential", type=Path, required=True)
    options = parser.parse_args()
    logging.disable(logging.CRITICAL)
    try:
        settings = Settings.load(options.config)
        app = create_app(settings, options.credential.read_text().strip(), OpenClipModel(settings))
    except (OSError, TypeError, ValueError, RuntimeError, ImportError):
        parser.exit(1, "Embedding bridge configuration or local model unavailable.\n")
    web.run_app(app, host="127.0.0.1", port=settings.port, access_log=None, print=None, shutdown_timeout=120)


if __name__ == "__main__":
    main()
