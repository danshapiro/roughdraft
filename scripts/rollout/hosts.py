import json
import subprocess
from pathlib import Path

from coordinator import event, require

HERE = Path(__file__).resolve().parent
APP = HERE.parents[1]
HOME = Path.home()
GARAGE = HOME / "services/roughdraft"
DOCKER = ["docker", "--context", "rootless"]
SSH = ["ssh", "-o", "BatchMode=yes", "shapiroserver2-lan", "sudo", "-n"]
GCLOUD = [
    "--project",
    "glowfer-claws",
    "--zone",
    "us-central1-a",
    "--account",
    "dan@glowforge.com",
    "--quiet",
]
VM = ["gcloud", "compute", "ssh", "gf-claws-admin", *GCLOUD, "--command"]


def run(*args, cwd=None, data=None, timeout=300, env=None, umask=-1):
    # Child output can contain signed URLs, API bodies and environment values.
    result = subprocess.run(
        args,
        cwd=APP if cwd is None else cwd,
        input=data,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
        umask=umask,
    )
    require(
        result.returncode == 0, f"{Path(args[0]).name} failed ({result.returncode})"
    )
    return result.stdout.strip()


def git(repo, *args):
    return run("git", *args, cwd=repo)


def inventory(scope):
    states = {}
    for group in scope:
        event("inspect", group=group)
        if group == "glowfer":
            states.update(
                json.loads(
                    run(*VM, "sudo python3 -", data=(HERE / "fleet.py").read_text())
                )
            )
            continue
        local = group == "garage"
        docker = DOCKER if local else [*SSH, "docker"]
        name = "roughdraft-roughdraft-1" if local else "roughdraft"
        # Avoid sending full container inspection (including environment) to the caller.
        fmt = "{{.Image}},{{.State.Health.Status}}"
        image, health = run(*docker, "inspect", "--format", fmt, name).split(",")
        rev = json.loads(
            run(*docker, "exec", name, "cat", "/opt/roughdraft-source.json")
        )["revision"]
        states[group] = dict(
            editor=rev, backend=rev, healthy=health == "healthy", image=image
        )
    return states
