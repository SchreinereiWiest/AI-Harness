#!/usr/bin/env python3
"""Native AI Harness enrollment and control-plane certificate client."""

import argparse
import csv
import base64
import contextlib
import fcntl
import getpass
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from urllib.parse import urlparse
from uuid import UUID

from node_proxy import Proxy

CODE = re.compile(r"[A-Za-z0-9_-]{43}")
DIGEST = re.compile(r"[a-f0-9]{64}")
DNS = re.compile(r"[a-z0-9][a-z0-9.-]{1,250}")
KINDS = {"COMPUTE_OLLAMA", "COMPUTE_TELEMETRY", "COMPUTE_INFERENCE", "COMPUTE_HERMES",
         "COMPUTE_SPEECH", "COMPUTE_COMFY", "COMPUTE_MULTIMODAL"}
ROLES = {"NODE_CLIENT", "GATEWAY_CLIENT", "NODE_SERVER", "RELAY_SERVER"}


class Refused(Exception):
    pass


def strict_uuid(value):
    return type(value) is str and str(UUID(value)) == value


def valid_time(value):
    stamp = datetime.fromisoformat(value)
    if stamp.tzinfo is None:
        raise Refused("Unzoned timestamp")
    return stamp.timestamp()


def decode(value):
    return base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)


def atomic(path, content):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        sync_directory(path.parent)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def atomic_json(path, value):
    atomic(path, json.dumps(value, separators=(",", ":"), sort_keys=True).encode())


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def openssl(*args, data=None):
    return subprocess.run(("openssl", *args), input=data, capture_output=True, check=True, timeout=7).stdout


def secure_origin(value):
    origin = urlparse(value)
    if (origin.scheme != "https" or not DNS.fullmatch(origin.hostname or "") or origin.username or origin.password or
            origin.query or origin.fragment or origin.path not in ("", "/") or origin.port == 0):
        raise Refused("Use an HTTPS enrollment origin")
    return origin


class Node:
    def __init__(self, args):
        self.args = args
        self.root = Path(args.state)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.root.stat().st_uid != os.getuid() or self.root.stat().st_mode & 0o077:
            raise Refused("The node state directory must be private")
        self.origin = secure_origin(args.origin) if args.origin else None
        self.proxy = Proxy(args.proxy_policy, self.root, atomic) if args.proxy_policy else None

    @contextlib.contextmanager
    def lock(self):
        with (self.root / ".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def request(self, path, body, client=None):
        context = ssl.create_default_context(cafile=self.args.ca)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        if client:
            context.load_cert_chain(client / "tls.crt", client / "tls.key")
        conn = http.client.HTTPSConnection(self.origin.hostname, self.origin.port or 443, context=context, timeout=10)
        try:
            conn.connect()
            conn.request("POST", "/enrollment/v1/" + path, json.dumps(body), {"Content-Type": "application/json"})
            response = conn.getresponse()
            if response.status not in (200, 201):
                raise Refused("Enrollment service returned HTTP " + str(response.status))
            content = response.read(128 * 1024 + 1)
            if len(content) > 128 * 1024 or response.getheader("Content-Type", "").split(";")[0] != "application/json":
                raise Refused("Invalid enrollment response")
            return json.loads(content)
        finally:
            conn.close()

    def connect_first(self):
        context = ssl.create_default_context(cafile=self.args.ca)
        with context.wrap_socket(
            socket.create_connection((self.origin.hostname, self.origin.port or 443), timeout=10),
            server_hostname=self.origin.hostname,
        ):
            pass

    def stage(self, role):
        if role not in ROLES:
            raise Refused("Unsupported certificate role")
        staging = self.root / ("pending-" + role.lower())
        staging.mkdir(mode=0o700, exist_ok=True)
        key = staging / "tls.key"
        if not key.exists():
            atomic(key, openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:prime256v1"))
        request = staging / "tls.csr"
        if not request.exists():
            atomic(request, openssl("req", "-new", "-key", str(key), "-subj", "/CN=harness-local"))
        return staging, request.read_text()

    def check_desired(self, response, previous=None, recovering=False):
        payload, signature = decode(response["config"]), decode(response["signature"])
        with tempfile.TemporaryDirectory(dir=self.root) as scratch:
            message, sig = Path(scratch) / "message", Path(scratch) / "sig"
            atomic(message, payload)
            atomic(sig, signature)
            openssl("pkeyutl", "-verify", "-pubin", "-inkey", self.args.desired_key, "-rawin", "-in", str(message),
                    "-sigfile", str(sig))
        doc = json.loads(payload)
        if (set(doc) != {"version", "installation", "nodeId", "epoch", "revision", "state", "expiresAt", "services"} or
                type(doc["version"]) is not int or doc["version"] != 1 or not strict_uuid(doc["nodeId"]) or
                not strict_uuid(doc["installation"]) or type(doc["epoch"]) is not int or doc["epoch"] < 1 or
                type(doc["revision"]) is not int or doc["revision"] < 1 or
                doc["state"] not in {"PENDING", "ACTIVE", "DRAINING", "DISABLED"} or
                valid_time(doc["expiresAt"]) >= time.time() + 180 or
                (not recovering and valid_time(doc["expiresAt"]) <= time.time()) or
                type(doc["services"]) is not list or len(doc["services"]) > 32):
            raise Refused("Invalid desired configuration")
        seen = set()
        for row in doc["services"]:
            if (set(row) != {"id", "kind", "endpoint", "revision"} or not strict_uuid(row["id"]) or
                    row["id"] in seen or row["kind"] not in KINDS or type(row["revision"]) is not int or row["revision"] < 1):
                raise Refused("Invalid service identity")
            seen.add(row["id"])
            endpoint = urlparse(row["endpoint"])
            if (endpoint.scheme != "https" or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment or
                    (self.args.server_name and endpoint.hostname != self.args.server_name)):
                raise Refused("Unapproved service endpoint")
        if previous:
            if (doc["installation"], doc["nodeId"]) != (previous["installation"], previous["nodeId"]) or (
                    doc["epoch"], doc["revision"]) < (previous["epoch"], previous["revision"]):
                raise Refused("Desired configuration rollback")
        return doc

    def install(self, role, stage, response, ca):
        certificate = response["certificate"]
        expires = valid_time(response["expiresAt"])
        pem = re.findall(r"-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----", certificate)
        if not pem or len(pem) > 8 or expires <= time.time() or not DIGEST.fullmatch(response["fingerprint"]):
            raise Refused("Invalid certificate response")
        leaf = pem[0].encode()
        der = openssl("x509", "-outform", "DER", data=leaf)
        key_pub = openssl("pkey", "-in", str(stage / "tls.key"), "-pubout")
        if hashlib.sha256(der).hexdigest() != response["fingerprint"] or openssl("x509", "-pubkey", "-noout", data=leaf) != key_pub:
            raise Refused("Certificate and key do not match")
        ca_file = stage / "ca.crt"
        atomic(ca_file, ca.encode())
        chain_file = stage / "chain.crt"
        atomic(chain_file, ("\n".join(pem[1:]) + "\n").encode())
        atomic(stage / "leaf.crt", leaf + b"\n")
        purpose = "sslclient" if role.endswith("_CLIENT") else "sslserver"
        check = () if role.endswith("_CLIENT") else ("-verify_ip", "127.0.0.1") if role == "RELAY_SERVER" else (
            "-verify_hostname", self.args.server_name)
        chain = ("-untrusted", str(chain_file)) if len(pem) > 1 else ()
        openssl("verify", "-purpose", purpose, "-CAfile", str(ca_file), *chain, *check, str(stage / "leaf.crt"))
        atomic(stage / "tls.crt", certificate.encode())
        atomic_json(stage / "metadata.json", {"fingerprint": response["fingerprint"], "expires": expires,
                    "issued": time.time()})
        generation = self.root / (role.lower() + "-" + response["fingerprint"])
        if not generation.exists():
            os.rename(stage, generation)
        link = self.root / ("." + role.lower() + ".link")
        link.unlink(missing_ok=True)
        link.symlink_to(generation.name)
        os.replace(link, self.root / role.lower())
        sync_directory(self.root)
        for old in self.root.glob(role.lower() + "-*"):
            if old != generation and old.is_dir():
                for path in old.iterdir():
                    path.unlink()
                old.rmdir()

    def enroll(self, replace):
        path = self.root / "desired.json"
        previous = json.loads(path.read_text()) if path.exists() else None
        transition = self.root / "enrollment-transition.json"
        if transition.is_file():
            self.finish_enrollment(json.loads(transition.read_text()), previous)
            return
        if previous and not replace:
            print("Node is already enrolled.")
            return
        self.connect_first()
        exchange = self.args.exchange
        if not strict_uuid(exchange):
            raise Refused("A valid exchange ID is required")
        code = sys.stdin.readline(128).strip() if self.args.code_stdin else getpass.getpass("Enrollment code: ")
        if not CODE.fullmatch(code):
            raise Refused("Invalid enrollment code")
        stage, csr = self.stage("NODE_CLIENT")
        begin = {"version": 1, "code": code, "csrFingerprint": hashlib.sha256(csr.encode()).hexdigest()}
        pending = stage / "exchange.json"
        challenge = None
        if pending.exists():
            recovered = json.loads(pending.read_text())
            if recovered["id"] == exchange:
                challenge = recovered["challenge"]
        if not challenge:
            reply = self.request("exchanges/" + exchange + "/challenge", begin)
            challenge = reply["challenge"]
            if reply["version"] != 1 or not CODE.fullmatch(challenge):
                raise Refused("Invalid challenge")
            atomic_json(pending, {"id": exchange, "challenge": challenge})
        response = self.request("exchanges/" + exchange + "/claim", {**begin, "csr": csr, "challenge": challenge})
        desired = self.check_desired(response, previous)
        if previous and desired["epoch"] <= previous["epoch"]:
            raise Refused("Unconfirmed replacement generation")
        atomic_json(transition, response)
        self.finish_enrollment(response, previous)

    def finish_enrollment(self, response, previous):
        desired = self.check_desired(response, previous, recovering=True)
        client = response["client"]
        if (response["version"] != 1 or desired["state"] != "PENDING" or desired["nodeId"] != response["nodeId"] or
                desired["epoch"] != response["epoch"] or not DIGEST.fullmatch(client["fingerprint"])):
            raise Refused("Unconfirmed enrollment identity")
        if previous and desired["epoch"] > previous["epoch"]:
            for role in ("NODE_SERVER", "GATEWAY_CLIENT", "RELAY_SERVER"):
                (self.root / role.lower()).unlink(missing_ok=True)
        generation = self.root / ("node_client-" + client["fingerprint"])
        stage = generation if generation.is_dir() else self.root / "pending-node_client"
        self.install("NODE_CLIENT", stage, client, response["ca"])
        if valid_time(desired["expiresAt"]) <= time.time():
            heartbeat = self.request("heartbeat", self.inventory(), self.root / "node_client")
            refreshed = self.check_desired(heartbeat, desired)
            if refreshed["epoch"] != desired["epoch"]:
                raise Refused("The node must re-enroll locally")
            desired = refreshed
        atomic_json(self.root / "desired.json", desired)
        (self.root / "enrollment-transition.json").unlink(missing_ok=True)
        print("Node enrollment completed.")

    def inventory(self):
        ram = os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") // 1048576
        gpus = []
        if self.args.nvidia_smi:
            try:
                result = subprocess.run((self.args.nvidia_smi, "--query-gpu=uuid,memory.total,memory.free,name",
                                        "--format=csv,noheader,nounits"), capture_output=True, text=True, check=True, timeout=4)
                for gpu, memory, available, model in csv.reader(result.stdout.splitlines()[:64], skipinitialspace=True):
                    if re.fullmatch(r"[a-zA-Z0-9_.:+-]{1,120}", gpu) and memory.isdecimal():
                        info = {"id": gpu, "memoryMiB": int(memory)}
                        if available.isdecimal() and int(available) <= int(memory):
                            info["availableMiB"] = int(available)
                        if model.strip():
                            info["model"] = model.strip()[:160]
                        gpus.append(info)
            except (OSError, ValueError, subprocess.SubprocessError):
                pass
        detected = self.proxy.inventory() if self.proxy else {"providers": []}
        return {"contract": 1, "cpu": os.cpu_count() or 1, "ramMiB": ram, "gpus": gpus, **detected}

    def tick(self):
        path = self.root / "desired.json"
        transition = self.root / "enrollment-transition.json"
        if transition.is_file():
            previous = json.loads(path.read_text()) if path.is_file() else None
            self.finish_enrollment(json.loads(transition.read_text()), previous)
        client = self.root / "node_client"
        if not path.exists():
            if self.proxy:
                self.proxy.apply(None)
            return
        previous = json.loads(path.read_text())
        response = self.request("heartbeat", self.inventory(), client)
        desired = self.check_desired(response, previous)
        if desired["epoch"] != previous["epoch"]:
            raise Refused("The node must re-enroll locally")
        atomic_json(path, desired)
        if desired["state"] in {"DISABLED", "DRAINING"}:
            if self.proxy:
                self.proxy.apply(None)
            return
        roles = ["NODE_CLIENT"]
        if desired["state"] == "ACTIVE":
            if self.args.server_name:
                roles.append("NODE_SERVER")
            if "COMPUTE_HERMES" in self.args.allow_service and any(s["kind"] == "COMPUTE_HERMES" for s in desired["services"]):
                roles.append("GATEWAY_CLIENT")
            if self.args.relay:
                roles.append("RELAY_SERVER")
        for role in roles:
            meta = self.root / role.lower() / "metadata.json"
            if meta.is_file():
                values = json.loads(meta.read_text())
                lifetime = values["expires"] - values["issued"]
                if values["expires"] - time.time() > min(8 * 3600, lifetime / 3):
                    continue
            stage, csr = self.stage(role)
            next_cert = self.request("certificates", {"version": 1, "role": role, "csr": csr}, client)
            self.install(role, stage, next_cert, response["ca"])
            if role == "NODE_CLIENT":
                confirmed = self.request("heartbeat", self.inventory(), client)
                desired = self.check_desired(confirmed, desired)
        allowed = set(self.args.allow_service)
        for service in desired["services"]:
            if service["kind"] not in allowed:
                continue
            path_token = self.root / "services" / service["id"] / "credential.json"
            if path_token.is_file() and json.loads(path_token.read_text())["revision"] == service["revision"]:
                continue
            token = self.request("services/" + service["id"] + "/credential", {"version": 1, "revision": service["revision"]}, client)
            expected = {"version", "revision", "token"}
            if service["kind"] == "COMPUTE_HERMES":
                expected.add("gatewayToken")
                if not DIGEST.fullmatch(token.get("gatewayToken", "")):
                    raise Refused("Invalid gateway credential")
            if (set(token) != expected or token["version"] != 1 or
                    token["revision"] != service["revision"] or not re.fullmatch(r"[!-~]{1,2048}", token["token"])):
                raise Refused("Invalid service credential")
            atomic_json(path_token, token)
        if (self.root / "services").is_dir():
            current_services = {s["id"] for s in desired["services"] if s["kind"] in allowed}
            for service_dir in (self.root / "services").iterdir():
                if service_dir.name not in current_services:
                    (service_dir / "credential.json").unlink(missing_ok=True)
                    service_dir.rmdir()
        atomic_json(path, desired)
        if self.proxy:
            self.proxy.apply(desired)

    def serve(self):
        failures = 0
        while True:
            try:
                with self.lock():
                    self.tick()
                failures = 0
            except (OSError, ValueError, TypeError, KeyError, Refused, subprocess.SubprocessError):
                failures += 1
                if self.proxy:
                    try:
                        path = self.root / "desired.json"
                        if not path.exists():
                            self.proxy.apply(None)
                        else:
                            last = json.loads(path.read_text())
                            if last["state"] != "ACTIVE" or valid_time(last["expiresAt"]) <= time.time():
                                self.proxy.apply(None)
                    except (OSError, ValueError, KeyError):
                        pass
                print("Node management check failed.", file=sys.stderr, flush=True)
            time.sleep(min(60, 10 * 2 ** min(failures, 3)))


def main():
    parser = argparse.ArgumentParser(prog="harness-node")
    parser.add_argument("--state", default="/var/lib/harness-node")
    parser.add_argument("--origin")
    parser.add_argument("--ca")
    parser.add_argument("--desired-key")
    parser.add_argument("--server-name")
    parser.add_argument("--relay", action="store_true")
    parser.add_argument("--proxy-policy")
    parser.add_argument("--allow-service", action="append", choices=sorted(KINDS), default=[])
    parser.add_argument("--nvidia-smi")
    parser.add_argument("--exchange")
    parser.add_argument("--code-stdin", action="store_true")
    parser.add_argument("command", choices=["init", "status", "re-enroll", "manage"])
    args = parser.parse_args()
    if args.command != "status" and not all((args.origin, args.ca, args.desired_key)):
        parser.error("--origin, --ca and --desired-key are required")
    if args.server_name and not DNS.fullmatch(args.server_name):
        parser.error("Invalid --server-name")
    os.umask(0o077)
    try:
        node = Node(args)
        if args.command == "manage":
            node.serve()
        else:
            with node.lock():
                if args.command == "status":
                    path = node.root / "desired.json"
                    print(path.read_text() if path.exists() else "Node is not enrolled.")
                else:
                    node.enroll(args.command == "re-enroll")
    except (OSError, ValueError, TypeError, KeyError, Refused, subprocess.SubprocessError):
        print("Node management failed. Check trust, enrollment state and operator approval.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
