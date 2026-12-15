"""Runs on the editor host. Hash prior records and originals without printing paths."""

import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

if not __debug__:
    raise RuntimeError("Safety checks require unoptimized Python")

group, action, run_id = sys.argv[1:]
garage = group == "garage"
if garage:
    root = Path.home() / "services/roughdraft"
    backup = root / "releases" / run_id
    records = root / "comparisons"
    identity = root / "state/server-owner.json"
    roots = [root / "documents"]
    docker = ["docker", "--context", "rootless", "inspect", "roughdraft-roughdraft-1"]
else:
    root = Path("/srv/roughdraft")
    backup = Path("/home/dan/roughdraft-deploy-rollbacks") / run_id
    docker = ["docker", "inspect", "roughdraft"]
    mounts = json.loads(subprocess.check_output(docker))[0]["Mounts"]
    state = next(
        Path(m["Source"])
        for m in mounts
        if m["Destination"] == "/state" and m["Name"] == "roughdraft_state"
    )
    records = state / "comparisons"
    identity = state / ".roughdraft/server-owner.json"
    roots = [
        Path(m["Source"]) for m in mounts if m["Destination"].startswith("/documents/")
    ]
assert identity.is_file() and records.is_dir() and roots
manifest = backup / "hashes.json"


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


if action == "capture":
    backup.mkdir(mode=0o700, parents=True)
    info = json.loads(subprocess.check_output(docker))[0]
    (backup / "image").write_text(info["Image"] + "\n" + info["Config"]["Image"])
    prior = list(records.glob("*.json"))
    paths = [identity, *prior]
    if garage:
        for record in prior:
            data = json.loads(record.read_text())
            # Recovery checkpoint indexes are lists, already hashed in prior.
            # Only review records contain top-level original paths.
            if record.name.startswith("recovery-") and isinstance(data, list):
                continue
            for field in ("targetPath", "destinationPath", "beforePath", "afterPath"):
                name = data.get(field)
                if name and Path(name).is_absolute() and Path(name).is_file():
                    paths.append(Path(name))
        for name in [
            "source.json",
            "compose.yaml",
            "Dockerfile",
            "roughdraft-source.service",
            "sources.json",
            "source-service.json",
        ]:
            shutil.copy2(root / name, backup / name)
        shutil.copy2(Path.home() / ".local/bin/roughdraft", backup / "roughdraft")
        (backup / "current").write_text(
            str((root / "source-service/current").resolve(strict=True))
        )
    else:
        subprocess.run(
            ["tar", "-cf", backup / "rollback.tar", "--", root, state, *roots],
            check=True,
        )
    for directory in roots:
        paths.extend(
            p for p in directory.rglob("*") if p.is_file() and not p.is_symlink()
        )
    manifest.write_text(json.dumps({str(p): digest(p) for p in paths}))
else:
    assert all(
        digest(Path(name)) == value
        for name, value in json.loads(manifest.read_text()).items()
    )
