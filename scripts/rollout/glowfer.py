import hashlib
import json
import os
import re
import shutil
from pathlib import Path

from coordinator import event, require
from hosts import APP, GCLOUD, VM, run


def stage(repo, pin, cache):
    def command(*args, **extra):
        return run(
            *args,
            cwd=repo,
            timeout=3600,
            env={**os.environ, "DOCKER_CONTEXT": "rootless", **extra},
        )

    tag = command("node", "scripts/roughdraft-image.mjs").split(":")[1]
    require(re.fullmatch("[a-f0-9-]+", tag), "invalid image tag")
    archive = cache / (tag + ".tar")
    receipt = Path(str(archive) + ".receipt.json")
    if not archive.exists():
        command(
            "scripts/build-roughdraft-image.sh",
            "--source-repo",
            APP,
            "--output",
            archive,
        )
    image = command("node", "scripts/lib/roughdraft-artifact.mjs", "verify", archive)
    command("docker", "load", "-i", archive)
    bundle = cache / tag
    if not bundle.exists():
        command(
            "scripts/build-roughdraft-editor.sh",
            "--image-archive",
            archive,
            "--output",
            bundle,
        )
    metadata = json.loads((bundle / "editor.json").read_text())
    require(
        metadata["imageId"] == image and metadata["revision"] == pin, "bundle mismatch"
    )
    for test in [
        "roughdraft-container-smoke",
        "roughdraft-browser-smoke",
        "roughdraft-links-browser",
        "roughdraft-backend.integration",
    ]:
        event("qualify", test=test)
        command(
            "node",
            "tests/" + test + ".mjs",
            APP,
            ROUGHDRAFT_TEST_EDITOR_BUNDLE=str(bundle),
        )
    remote = run(*VM, "mktemp -d /tmp/roughdraft-editor.XXXXXX")
    require(
        re.fullmatch("/tmp/roughdraft-editor[.][A-Za-z0-9]+", remote),
        "invalid staging path",
    )
    try:
        run(
            "gcloud",
            "compute",
            "scp",
            "--recurse",
            archive,
            receipt,
            bundle,
            "gf-claws-admin:" + remote + "/",
            *GCLOUD,
            timeout=1800,
        )
        for path in (archive, receipt):
            with path.open("rb") as f:
                sha = hashlib.file_digest(f, "sha256").hexdigest()
            dest = "/srv/nanoclaw/fleet/data/roughdraft-images/" + path.name
            # Publish only complete copies. Hard linking in the destination
            # directory refuses to replace an existing archive or receipt.
            run(
                *VM,
                f"sudo bash -c 'set -eu; tmp=$(mktemp {dest}.XXXXXX); "
                'trap "rm -f -- $tmp" EXIT; '
                f"cp {remote}/{path.name} $tmp; "
                f'echo "{sha}  $tmp" | sha256sum -c -; '
                f"ln $tmp {dest} || test -f {dest}; "
                f'echo "{sha}  {dest}" | sha256sum -c -' + "'",
            )
        run(
            *VM,
            "sudo node /opt/nanoclaw-fleet/scripts/roughdraft-editor.mjs install --bundle "
            + remote
            + "/"
            + tag,
        )
    finally:
        run(*VM, "rm -rf -- " + remote)
    return metadata


def ship(repo, targets, states, bundle, approved):
    for compatible in (True, False):
        bots = [
            k.split("/")[1]
            for k in targets
            if (states[k]["fingerprint"] == bundle["backendFingerprint"]) == compatible
        ]
        if not bots:
            continue
        require(compatible or approved, "backend replacement requires outage approval")
        args = ["scripts/ship.sh", "roughdraft", "--editor-release", bundle["id"]]
        if compatible:
            args.append("--editor-only")
        for bot in bots:
            args.extend(["--bot", bot])
        event("ship", editorOnly=compatible, count=len(bots))
        run(*args, cwd=repo, timeout=7200)


def cleanup(cache):
    # The VM retains the verified immutable pair for provisioning and rollback.
    for path in cache.iterdir():
        if re.fullmatch(
            r"[a-f0-9]{12}-[a-f0-9]{12}(?:\.tar(?:\.receipt\.json)?)?", path.name
        ):
            if path.is_dir():
                shutil.rmtree(path)
            else:
                path.unlink()
