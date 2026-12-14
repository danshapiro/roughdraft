"""Release from observed state. A previous success is never a substitute for a probe."""

import json
import os
import re
from datetime import UTC, datetime

SCOPES = ("garage", "glowfer", "yente")
CANARIES = ("glowfer/testorg", "glowfer/testindividual")


class Incomplete(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Incomplete(reason)


def event(name, **data):
    row = json.dumps(
        dict(
            ts=datetime.now(UTC).isoformat(),
            severity="error" if name == "incomplete" else "info",
            event=name,
            **data,
        )
    )
    print(row, flush=True)
    if path := os.getenv("THOUGHTFUL_SLOG_FILE"):
        with open(path, "a") as log:
            print(row, file=log)


def release(ops, pin, scope=SCOPES, dry=False):
    expected = None

    def inspect():
        current = ops.inventory(scope)
        for group in scope:
            for key in CANARIES if group == "glowfer" else [group]:
                require(key in current, f"missing {key}")
        if expected is not None:
            require(set(current) == expected, "registry changed during release")
        for key, state in current.items():
            require(state["healthy"], f"{key} missing, unhealthy or inconsistent")
            for field in ("editor", "backend"):
                require(
                    re.fullmatch("[0-9a-f]{40}", state[field]), f"{key} missing {field}"
                )
        return current

    current = inspect()
    expected = set(current)
    pending = [k for k, s in current.items() if s["editor"] != pin]
    for key, s in current.items():
        event(
            "target",
            target=key,
            editor=s["editor"],
            backend=s["backend"],
            action="update" if key in pending else "recheck",
        )
    if dry:
        return
    if pending:
        ops.prepare(pending)
    stages = []
    if "glowfer" in scope:
        stages.extend(
            [
                CANARIES,
                sorted(
                    k
                    for k in expected
                    if k.startswith("glowfer/") and k not in CANARIES
                ),
            ]
        )
    stages.extend([[k] for k in ("garage", "yente") if k in scope])
    verified = {}
    for stage in stages:
        if not stage:
            continue
        todo = [k for k in stage if k in pending]
        if todo:
            event("deploy", targets=todo)
            ops.deploy(todo)
        current = inspect()
        for key in stage:
            state = current[key]
            require(state["editor"] == pin, f"{key} wrong editor after rollout")
            require(
                key.startswith("glowfer/") or state["backend"] == pin,
                f"{key} backend mismatch",
            )
            event("browser", target=key)
            require(ops.verify(key, state) is True, f"{key} route proof missing")
            verified[key] = state
            event(
                "verified", target=key, editor=state["editor"], backend=state["backend"]
            )
    require(
        verified == inspect(), "installation changed or skipped during verification"
    )
