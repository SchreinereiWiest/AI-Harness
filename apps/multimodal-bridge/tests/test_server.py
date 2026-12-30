import asyncio
import base64
from io import BytesIO
import json
import math
import os
from hashlib import sha256
from pathlib import Path
import tempfile
from threading import Event
import unittest

from aiohttp.test_utils import TestClient, TestServer

from server import OpenClipModel, Settings, create_app, verify_checkpoint

TOKEN = "s" * 43


def settings(path="unused"):
    return Settings("synthetic", "sha256:" + sha256(b"fixture").hexdigest(),
                    "fixture-shared", "fixture-preprocessing", 2, "ViT-B-32", Path(path), "cpu", 8089)


class FixtureModel:
    def __init__(self):
        self.calls = []
        self.started = Event()
        self.release = Event()

    def embed(self, modality, value):
        self.calls.append((modality, value))
        self.started.set()
        if not self.release.wait(timeout=5):
            raise RuntimeError("fixture timeout")
        return [1.0, 0.0]


class EmbeddingWire(unittest.IsolatedAsyncioTestCase):
    async def test_exact_identity_contract_and_shared_vectors(self):
        model = FixtureModel()
        model.release.set()
        config = settings()
        async with TestClient(TestServer(create_app(config, TOKEN, model))) as client:
            endpoint = "/v1/embeddings"
            text = config.contract() | {"modality": "text", "text": "synthetic"}
            headers = {"Authorization": f"Bearer {TOKEN}"}
            self.assertEqual((await client.post(endpoint, json=text)).status, 401)
            self.assertEqual((await client.post(endpoint, headers=headers | {"Origin": "https://fixture.test"}, json=text)).status, 401)
            self.assertEqual((await client.post(endpoint, headers=headers, json=text | {"space": "other"})).status, 400)
            self.assertEqual((await client.post(endpoint, headers=headers, json=text | {"image": "AA=="})).status, 400)
            text_response = await client.post(endpoint, headers=headers, json=text)
            self.assertEqual(text_response.status, 200)
            result = await text_response.json()
            self.assertEqual(result["modality"], "text")
            image = config.contract() | {"modality": "image", "image": "AA=="}
            image_response = await client.post(endpoint, headers=headers, json=image)
            self.assertEqual(image_response.status, 200)
            self.assertEqual(await image_response.json(), result | {"modality": "image"})
            self.assertEqual(model.calls, [("text", "synthetic"), ("image", "AA==")])

    async def test_model_slot_rejects_concurrent_requests(self):
        model = FixtureModel()
        config = settings()
        async with TestClient(TestServer(create_app(config, TOKEN, model))) as client:
            payload = config.contract() | {"modality": "text", "text": "synthetic"}
            headers = {"Authorization": f"Bearer {TOKEN}"}
            first = asyncio.create_task(client.post("/v1/embeddings", headers=headers, json=payload))
            try:
                self.assertTrue(await asyncio.to_thread(model.started.wait, 2))
                self.assertEqual((await client.post("/v1/embeddings", headers=headers, json=payload)).status, 429)
            finally:
                model.release.set()
            self.assertEqual((await first).status, 200)


class ModelPin(unittest.TestCase):
    def test_digest_must_match_local_file(self):
        with tempfile.TemporaryDirectory() as directory:
            checkpoint = Path(directory) / "fixture.safetensors"
            checkpoint.write_bytes(b"fixture")
            verify_checkpoint(settings(checkpoint))
            checkpoint.write_bytes(b"changed")
            with self.assertRaises(ValueError):
                verify_checkpoint(settings(checkpoint))

@unittest.skipUnless(os.environ.get("HARNESS_TEST_OPEN_CLIP"), "requires the local OpenCLIP Python environment")
class NativeModel(unittest.TestCase):
    def test_synthetic_checkpoint_produces_vectors_for_both_modalities(self):
        import open_clip
        import torch
        from PIL import Image
        from safetensors.torch import save_file

        torch.manual_seed(42)
        torch.set_num_threads(1)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            definition = root / "ViT-B-32.json"
            definition.write_text(json.dumps({
                "embed_dim": 4,
                "vision_cfg": {"layers": 1, "width": 64, "head_width": 32, "patch_size": 16, "image_size": 32},
                "text_cfg": {"context_length": 16, "vocab_size": 49408, "width": 32, "heads": 4, "layers": 1},
            }))
            open_clip.add_model_config(definition)
            checkpoint = root / "synthetic.safetensors"
            fixture = open_clip.create_model("ViT-B-32", pretrained=None)
            save_file({key: value.detach().clone().contiguous() for key, value in fixture.state_dict().items()}, str(checkpoint))
            pin = "sha256:" + sha256(checkpoint.read_bytes()).hexdigest()
            config = Settings("synthetic", pin, "fixture-space", "fixture-preprocessing", 4,
                              "ViT-B-32", checkpoint, "cpu", 8089)
            runtime = OpenClipModel(config)
            png = BytesIO()
            Image.new("RGB", (32, 32), color=(42, 37, 19)).save(png, format="PNG")
            image = base64.b64encode(png.getvalue()).decode("ascii")
            text = runtime.embed("text", "synthetic object")
            visual = runtime.embed("image", image)
            self.assertEqual(len(text), 4)
            self.assertEqual(len(visual), 4)
            self.assertAlmostEqual(math.hypot(*text), 1.0, places=5)
            self.assertAlmostEqual(math.hypot(*visual), 1.0, places=5)
