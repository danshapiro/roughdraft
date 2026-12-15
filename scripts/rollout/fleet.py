"""Run on the Glowfer VM via stdin. Emit only release metadata."""

import concurrent.futures
import json
import pwd
import re
import subprocess
from pathlib import Path

root = Path("/srv/nanoclaw/fleet/data")
editors = root / "roughdraft-editors"
registry = json.loads((root / "runtime-broker/targets.json").read_text())
selections = json.loads((editors / "active.json").read_text())["bots"]


def probe(bot):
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
    info = json.loads(docker("inspect", name))[0]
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


def checked(bot):
    if not re.fullmatch("[a-z][a-z0-9-]{0,22}", bot):
        raise ValueError()
    try:
        return probe(bot)
    except (OSError, KeyError, ValueError, IndexError, subprocess.SubprocessError):
        return "glowfer/" + bot, {"healthy": False}


with concurrent.futures.ThreadPoolExecutor(4) as pool:
    print(json.dumps(dict(pool.map(checked, registry))))
