"""Run on the Glowfer VM via stdin. Emit only release metadata."""

import concurrent.futures
import json
import pwd
import re
import subprocess
import time
from pathlib import Path


def inspect_container(
    docker,
    name,
    timeout=45.0,
    poll=2.0,
    sleep=time.sleep,
    clock=time.monotonic,
):
    """Wait for an initial Docker healthcheck to leave 'starting' before deciding health."""
    deadline = clock() + timeout
    while True:
        info = json.loads(docker("inspect", name))[0]
        state = info["State"]
        if (
            not state.get("Running")
            or state.get("Health", {}).get("Status") != "starting"
            or clock() >= deadline
        ):
            return info
        sleep(min(poll, max(0.0, deadline - clock())))


def probe(bot, registry, selections, editors):
    if not re.fullmatch("[a-z][a-z0-9-]{0,22}", bot):
        raise ValueError()
    user = "nanoclaw-" + bot
    uid = pwd.getpwnam(user).pw_uid
    if registry[bot]["uid"] != uid:
        raise ValueError()

    def docker(*args):
        return subprocess.check_output(
            [
                "sudo",
                "-iu",
                user,
                "env",
                f"DOCKER_HOST=unix:///run/user/{uid}/docker.sock",
                "docker",
                *args,
            ],
            text=True,
            timeout=30,
        )

    name = "glowfer-roughdraft"
    info = inspect_container(docker, name)
    backend = json.loads(docker("exec", name, "cat", "/opt/roughdraft-source.json"))[
        "revision"
    ]
    selection = selections.get(bot)
    ok = (
        info["State"]["Health"]["Status"] == "healthy"
        and not info["State"]["OOMKilled"]
        and not info["NetworkSettings"]["Ports"]
    )
    result = dict(
        editor=backend,
        backend=backend,
        healthy=ok,
        image=info["Image"],
        fingerprint=None,
    )
    if selection:
        key = selection["editorId"]
        if not re.fullmatch("[a-f0-9]{64}", key):
            raise ValueError()
        manifest = json.loads((editors / "releases" / key / "editor.json").read_text())
        fp = selection["backendFingerprint"]
        result.update(
            editor=manifest["revision"],
            bundle=key,
            fingerprint=fp,
            healthy=ok
            and selection["backendImageId"] == info["Image"]
            and manifest["id"] == key
            and manifest["backendFingerprint"] == fp,
        )
    return "glowfer/" + bot, result


def checked(bot, registry, selections, editors):
    if not re.fullmatch("[a-z][a-z0-9-]{0,22}", bot):
        raise ValueError()
    try:
        return probe(bot, registry, selections, editors)
    except (OSError, KeyError, ValueError, IndexError, subprocess.SubprocessError):
        return "glowfer/" + bot, {"healthy": False}


def main():
    root = Path("/srv/nanoclaw/fleet/data")
    editors = root / "roughdraft-editors"
    registry = json.loads((root / "runtime-broker/targets.json").read_text())
    selections = json.loads((editors / "active.json").read_text())["bots"]
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        print(
            json.dumps(
                dict(pool.map(lambda bot: checked(bot, registry, selections, editors), registry))
            )
        )


if __name__ == "__main__":
    main()
