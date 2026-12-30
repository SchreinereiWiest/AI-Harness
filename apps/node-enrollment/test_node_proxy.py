import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from harness_node import atomic
from node_proxy import Proxy


class ProxyTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        policy = self.root / "policy.json"
        policy.write_text(json.dumps({
            "listen": "127.0.0.1", "host": "synthetic.example.test", "sources": ["127.0.0.1/32"],
            "services": {"COMPUTE_HERMES": {"prefix": "/hermes", "port": 18443, "localPort": 18081}},
            "relay": {"port": 18444, "gatewayName": "gateway.example.test", "gatewayPort": 19443,
                      "gatewayAddress": "127.0.0.1", "gatewayCaFile": str(self.root / "node_server" / "tls.crt")},
        }))
        self.proxy = Proxy(policy, self.root, atomic)
        self.desired = {"state": "ACTIVE", "services": [{
            "id": "test-provider", "kind": "COMPUTE_HERMES", "revision": 3,
            "endpoint": "https://synthetic.example.test:18443/hermes",
        }]}
        for role in ("node_server", "relay_server", "gateway_client"):
            subject = "/CN=" + ("127.0.0.1" if role == "relay_server" else "synthetic.example.test")
            san = "IP:127.0.0.1" if role == "relay_server" else "DNS:synthetic.example.test"
            (self.root / role).mkdir()
            subprocess.run(("openssl", "req", "-new", "-x509", "-newkey", "ec",
                            "-pkeyopt", "ec_paramgen_curve:prime256v1", "-noenc",
                            "-subj", subject, "-addext", "subjectAltName=" + san,
                            "-keyout", str(self.root / role / "tls.key"),
                            "-out", str(self.root / role / "tls.crt"), "-days", "1"),
                           check=True, capture_output=True)
        record = self.root / "services" / "test-provider" / "credential.json"
        atomic(record, json.dumps({"token": "a" * 43, "gatewayToken": "b" * 64, "revision": 3}).encode())

    def test_only_confirmed_node_routes_and_local_upstream(self):
        config, _ = self.proxy.build(self.desired)
        servers = config["apps"]["http"]["servers"]
        self.assertEqual(set(servers), {"provider_18443", "relay"})
        route = servers["provider_18443"]["routes"][0]
        self.assertEqual(route["handle"][0]["upstreams"], [{"dial": "127.0.0.1:18081"}])
        self.assertEqual(route["match"][0]["remote_ip"]["ranges"], ["127.0.0.1/32"])
        auth = route["handle"][0]["headers"]["request"]["set"]["Authorization"][0]
        self.assertNotEqual(auth, "Bearer " + "a" * 43)
        self.assertFalse(self.proxy.build({"state": "DISABLED", "services": self.desired["services"]})[0]["apps"]["http"]["servers"])
        self.desired["services"][0]["endpoint"] = "https://unknown.example.test:18443/hermes"
        self.assertNotIn("provider_18443", self.proxy.build(self.desired)[0]["apps"]["http"]["servers"])

    @unittest.skipUnless(os.environ.get("TEST_CADDY"), "Set TEST_CADDY to validate the live Caddy configuration schema")
    def test_caddy_config(self):
        config, _ = self.proxy.build(self.desired)
        path = self.root / "caddy.json"
        path.write_text(json.dumps(config))
        result = subprocess.run((os.environ["TEST_CADDY"], "validate", "--config", str(path)), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
