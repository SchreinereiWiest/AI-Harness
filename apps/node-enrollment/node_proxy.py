"""Render only locally approved routes for the managed node's dedicated Caddy instance."""

import hashlib
import http.client
import ipaddress
import json
import re
import secrets
import socket
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlparse

ROUTES = {
    "COMPUTE_OLLAMA": (("GET", ("/api/version", "/api/tags", "/api/ps")),),
    "COMPUTE_TELEMETRY": (("GET", ("/metrics",)),),
    "COMPUTE_INFERENCE": (("GET", ("/api/version",)), ("POST", ("/api/chat", "/api/embed"))),
    "COMPUTE_HERMES": (("GET", ("/v1/models", "/v1/capabilities", "/v1/toolsets", "/v1/runs/*")),
                       ("POST", ("/v1/runs", "/v1/runs/*"))),
    "COMPUTE_SPEECH": (("GET", ("/health", "/capabilities")), ("POST", ("/stt", "/tts"))),
    "COMPUTE_COMFY": (("GET", ("/system_stats", "/history/*", "/view")), ("POST", ("/prompt",))),
    "COMPUTE_MULTIMODAL": (("GET", ("/health",)), ("POST", ("/v1/embeddings",))),
}
AUTHENTICATED = {"COMPUTE_HERMES", "COMPUTE_SPEECH", "COMPUTE_MULTIMODAL"}
TOKEN = re.compile(r"[A-Za-z0-9._~+/-]{32,256}={0,2}")
PREFIX = re.compile(r"(?:/[a-zA-Z0-9_-]+)*")


class LocalAdmin(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=6)
        self.path = str(path)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def denied(status=404, code="NOT_FOUND"):
    return {"handle": [{"handler": "static_response", "status_code": status,
                        "headers": {"Content-Type": ["application/json"]},
                        "body": json.dumps({"error": {"code": code}})}], "terminal": True}


def proxy(upstream, token=None, tls=None, server_name=None, strip=""):
    result = {"handler": "reverse_proxy", "upstreams": [{"dial": upstream}],
              "headers": {"request": {"delete": ["X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto",
                                               "Forwarded", "Proxy-Authorization"]}}}
    if token:
        result["headers"]["request"]["set"] = {"Authorization": ["Bearer " + token]}
    else:
        result["headers"]["request"]["delete"].append("Authorization")
    if tls:
        result["transport"] = {"protocol": "http", "tls": tls, "dial_timeout": "3s"}
        result["headers"]["request"].setdefault("set", {})["Host"] = [server_name]
    if strip:
        result["rewrite"] = {"strip_path_prefix": strip}
    return result


class Proxy:
    def __init__(self, path, root, atomic):
        self.config = json.loads(Path(path).read_text(encoding="utf-8"))
        self.root, self.atomic = root, atomic
        self.sock = root / "caddy-admin.sock"
        self.last = None
        self.listen_ip = str(ipaddress.IPv4Address(self.config["listen"]))
        self.networks = [str(ipaddress.ip_network(value)) for value in self.config["sources"]]
        self.host = self.config["host"]
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,250}", self.host) or not self.networks:
            raise ValueError("Invalid local proxy policy")
        if set(self.config["services"]) - set(ROUTES):
            raise ValueError("Unknown locally installed provider")
        for kind, service in self.config["services"].items():
            if (set(service) != {"prefix", "port", "localPort"} or not PREFIX.fullmatch(service["prefix"]) or
                    not all(type(service[name]) is int and 1024 <= service[name] <= 65535 for name in ("port", "localPort"))):
                raise ValueError("Invalid local provider policy")
            if kind in AUTHENTICATED:
                self.token(kind)
        if self.config.get("relay"):
            self.token("COMPUTE_HERMES", "gateway-token")

    def token(self, kind, file="proxy-token"):
        path = self.root / "local" / kind / file
        if not path.exists():
            token = secrets.token_urlsafe(32) if kind == "COMPUTE_MULTIMODAL" else secrets.token_hex(32)
            self.atomic(path, token.encode("ascii") + b"\n")
        return path.read_text().strip()

    def certificate_files(self, role, tag):
        path = (self.root / role).resolve()
        return {"certificate": str(path / "tls.crt"), "key": str(path / "tls.key"), "tags": [tag]}

    def server(self, listen, tag):
        return {"listen": [listen], "protocols": ["h1", "h2"], "strict_sni_host": True,
                "automatic_https": {"disable": True},
                "tls_connection_policies": [{"certificate_selection": {"any_tag": [tag]}}],
                "routes": []}

    def build(self, desired):
        servers, certificates, generations = {}, [], []
        config = {"admin": {"listen": "unix/" + str(self.sock), "config": {"persist": False}},
                  "logging": {"logs": {"default": {"level": "ERROR", "writer": {"output": "discard"}}}},
                  "apps": {"http": {"servers": servers}, "tls": {"certificates": {"load_files": certificates}}}}
        if not desired or desired["state"] != "ACTIVE":
            return config, generations
        local = self.config["services"]
        node_leaf = self.root / "node_server"
        if node_leaf.is_dir():
            for service in desired["services"]:
                kind = service["kind"]
                spec = local.get(kind)
                if not spec:
                    continue
                public = urlparse(service["endpoint"])
                if (public.hostname != self.host or public.port != spec["port"] or
                        public.path.rstrip("/") != spec["prefix"]):
                    continue
                credentials = self.root / "services" / service["id"] / "credential.json"
                if not credentials.is_file():
                    continue
                credential = json.loads(credentials.read_text())
                if credential["revision"] != service["revision"] or not TOKEN.fullmatch(credential["token"]):
                    continue
                if not servers:
                    certificates.append(self.certificate_files("node_server", "node"))
                name = "provider_" + str(spec["port"])
                listener = servers.setdefault(name, self.server(self.listen_ip + ":" + str(spec["port"]), "node"))
                token = self.token(kind) if kind in AUTHENTICATED else None
                for method, paths in ROUTES[kind]:
                    listener["routes"].append({"match": [{"path": [spec["prefix"] + path for path in paths],
                        "method": [method], "host": [self.host], "remote_ip": {"ranges": self.networks},
                        "header": {"Authorization": ["Bearer " + credential["token"]]},
                        "not": [{"header": {"Origin": ["*"]}}, {"header": {"Cookie": ["*"]}}]}],
                        "handle": [proxy("127.0.0.1:" + str(spec["localPort"]), token, strip=spec["prefix"])],
                        "terminal": True})
            for server in servers.values():
                server["routes"].append(denied(403, "UNAUTHORIZED"))
        relay = self.config.get("relay")
        if relay and (self.root / "relay_server").is_dir() and (self.root / "gateway_client").is_dir():
            relay_port = int(relay["port"])
            gateway_port = int(relay["gatewayPort"])
            if not all(1024 <= port <= 65535 for port in (relay_port, gateway_port)):
                raise ValueError("Invalid gateway ports")
            gateway_address = str(ipaddress.IPv4Address(relay["gatewayAddress"]))
            gateway_name = relay["gatewayName"]
            if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,250}", gateway_name):
                raise ValueError("Invalid gateway DNS name")
            for service in desired["services"]:
                if service["kind"] != "COMPUTE_HERMES":
                    continue
                record = self.root / "services" / service["id"] / "credential.json"
                if not record.is_file():
                    continue
                value = json.loads(record.read_text())
                if value["revision"] != service["revision"] or not TOKEN.fullmatch(value.get("gatewayToken", "")):
                    continue
                certificates.append(self.certificate_files("relay_server", "relay"))
                listener = self.server("127.0.0.1:" + str(relay_port), "relay")
                listener["strict_sni_host"] = False
                client = self.certificate_files("gateway_client", "outbound")
                generations.append(client["certificate"])
                tls = {"server_name": gateway_name, "ca": {"provider": "file", "pem_files": [relay["gatewayCaFile"]]},
                       "client_certificate_file": client["certificate"], "client_certificate_key_file": client["key"]}
                listener["routes"] = [
                    {"match": [{"path": ["/api/agent-gateway/v1/chat/completions", "/api/agent-gateway/tools/*"],
                                "method": ["POST"], "header": {"Authorization": ["Bearer " + self.token("COMPUTE_HERMES", "gateway-token")]}}],
                     "handle": [proxy(gateway_address + ":" + str(gateway_port), value["gatewayToken"], tls, gateway_name)],
                     "terminal": True},
                    denied(403, "AGENT_DELEGATION_DENIED"),
                ]
                servers["relay"] = listener
                break
        return config, generations

    def inventory(self):
        def read(kind, port, path):
            token = self.token(kind) if kind in AUTHENTICATED else None
            client = http.client.HTTPConnection("127.0.0.1", port, timeout=1.5)
            try:
                client.request("GET", path, headers={"Authorization": "Bearer " + token} if token else {})
                reply = client.getresponse()
                if reply.status != 200:
                    raise ValueError()
                data = reply.read(262145)
                if len(data) > 262144:
                    raise ValueError()
                return data
            finally:
                client.close()

        def provider(kind, spec):
            empty = {"id": kind, "version": "unavailable", "ready": False}
            models = []
            path = {
                "COMPUTE_OLLAMA": "/api/version", "COMPUTE_TELEMETRY": "/metrics",
                "COMPUTE_INFERENCE": "/api/version", "COMPUTE_HERMES": "/v1/capabilities",
                "COMPUTE_SPEECH": "/capabilities", "COMPUTE_COMFY": "/system_stats", "COMPUTE_MULTIMODAL": "/health",
            }[kind]
            try:
                raw = read(kind, spec["localPort"], path)
                result = {"id": kind, "version": "unknown", "ready": True}
                if kind == "COMPUTE_TELEMETRY":
                    result["ready"] = b"DCGM_FI_DEV_" in raw
                    return result, []
                doc = json.loads(raw)
                version = doc.get("version") or doc.get("contract")
                if isinstance(version, str) and re.fullmatch(r"[a-zA-Z0-9_.:+-]{1,120}", version):
                    result["version"] = version
                if kind == "COMPUTE_HERMES":
                    bridge = doc.get("harness_bridge", {})
                    pin, contract = bridge.get("pin"), bridge.get("tool_manifest")
                    if not pin or not re.fullmatch(r"[a-zA-Z0-9_.:+-]{1,120}", pin) or type(contract) is not int or not 1 <= contract <= 16:
                        return empty, []
                    result.update(bridgePin=pin, toolContract=contract, ready=doc.get("features", {}).get("run_submission") is True)
                elif kind == "COMPUTE_OLLAMA":
                    try:
                        catalog = json.loads(read(kind, spec["localPort"], "/api/tags"))
                        for model in catalog.get("models", [])[:64]:
                            name, digest = model.get("name"), model.get("digest")
                            if isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9._:/-]{1,256}", name) and (
                                    isinstance(digest, str) and re.fullmatch(r"(sha256:)?[a-f0-9]{64}", digest)):
                                models.append({"name": name, "digest": digest})
                    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException):
                        pass
                elif kind in ("COMPUTE_SPEECH", "COMPUTE_MULTIMODAL"):
                    result["ready"] = doc.get("status") in ("ok", "ready")
                return result, models
            except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException):
                return empty, []

        with ThreadPoolExecutor(max_workers=7) as workers:
            detected = list(workers.map(lambda entry: provider(*entry), self.config["services"].items()))
        return {"providers": [info for info, _ in detected], "models": [model for _, models in detected for model in models]}

    def apply(self, desired):
        config, generations = self.build(desired)
        encoded = json.dumps(config, separators=(",", ":"), sort_keys=True).encode()
        digest = hashlib.sha256(encoded + "\n".join(generations).encode()).hexdigest()
        socket_status = self.sock.stat()
        current = (digest, socket_status.st_ino, socket_status.st_ctime_ns)
        if self.last == current:
            return
        connection = LocalAdmin(self.sock)
        try:
            connection.request("POST", "/load", encoded, {"Content-Type": "application/json", "Cache-Control": "must-revalidate"})
            result = connection.getresponse()
            result.read(8192)
            if result.status != 200:
                raise ValueError("Managed proxy configuration was rejected")
            self.last = current
        finally:
            connection.close()
