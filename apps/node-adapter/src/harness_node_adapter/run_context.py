from dataclasses import dataclass, field
import time

from .security import Refusal, fingerprint


@dataclass
class Binding:
    run_id: str
    proof: str = field(repr=False)
    expires: float
    model_budget: int
    tool_budget: int
    calls: dict = field(default_factory=dict)
    tool_calls: dict = field(default_factory=dict)
    model_active: bool = False
    ordinal: int = 0

    def remaining(self):
        remaining = self.expires - time.monotonic()
        if not self.proof or remaining <= 0:
            raise Refusal(403, "run_inactive")
        return remaining

    def revoke(self):
        self.proof = ""
        self.tool_calls.clear()
        self.calls.clear()

    def model_key(self, payload):
        self.remaining()
        digest = fingerprint(payload)
        if digest not in self.calls:
            if len(self.calls) >= self.model_budget:
                raise Refusal(429, "run_budget")
            self.ordinal += 1
            self.calls[digest] = (self.ordinal, f"model-{digest}")
        return self.calls[digest]

    def offer_tool(self, call_id, name, args, ordinal):
        old = self.tool_calls.get(call_id)
        value = (ordinal, name, fingerprint(args))
        if old is not None and old != value:
            raise Refusal(502, "tool_identity_changed")
        self.tool_calls[call_id] = value

    def check_tool(self, call_id, name, args):
        self.remaining()
        call = self.tool_calls.get(call_id)
        if call is None or call != (self.ordinal, name, fingerprint(args)):
            raise Refusal(403, "tool_not_offered")
        # Model calls return at most four tools. Count distinct attempted tool IDs.
        if call_id not in self.attempted_tools and len(self.attempted_tools) >= self.tool_budget:
            raise Refusal(429, "run_budget")
        self.attempted_tools.add(call_id)

    attempted_tools: set[str] = field(default_factory=set)
    manifest: dict | None = None
