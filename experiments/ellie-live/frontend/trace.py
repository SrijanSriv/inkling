"""Same event shape as runtime/trace.ts. mono_ns is this process's monotonic clock."""
import json
import time
from pathlib import Path


class Tracer:
    def __init__(self, path: Path | None, session: str):
        self.path, self.session = path, session
        self.events: list[dict] = []

    def __call__(self, component: str, event: str, status: str = "ok", **fields) -> dict:
        meta = fields.pop("meta", None)
        e = {"v": 1, "session": self.session, "component": component, "event": event,
             "mono_ns": str(time.monotonic_ns()), "wall_ms": int(time.time() * 1000), "status": status, **fields}
        if meta:
            e["meta"] = meta
        self.events.append(e)
        if self.path:
            with self.path.open("a") as f:
                f.write(json.dumps(e) + "\n")
        return e
