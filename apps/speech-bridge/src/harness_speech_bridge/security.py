import json
from pathlib import Path
import re


class BridgeError(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status = status
        self.code = code


def strict_json(raw):
    def unique_pairs(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate key")
            result[key] = value
        return result

    def reject_constant(_):
        raise ValueError("nonfinite constant")

    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique_pairs, parse_constant=reject_constant)


def read_file(path, limit):
    with path.open("rb") as file:
        raw = file.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("file limit exceeded")
    return raw


def load_token(directory):
    token = read_file(Path(directory) / "speech-proxy-token", 512).rstrip(b"\r\n")
    if not re.fullmatch(rb"[A-Za-z0-9._~+/-]{32,256}={0,2}", token):
        raise ValueError("invalid credential")
    return token
