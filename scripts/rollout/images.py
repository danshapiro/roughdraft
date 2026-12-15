"""Qualify exact packages without attaching any live mounts."""

import json
import shutil
import time
import uuid
from pathlib import Path

from coordinator import require
from hosts import APP, DOCKER, GARAGE, HERE, run

PACKAGE = "/usr/local/lib/node_modules/roughdraft"
SERVICE = "roughdraft-source.service"


def wait_for_yente(url):
    # The rootless port forwarder can accept and close before Node listens.
    run(
        "curl", "-fsS", "--noproxy", "127.0.0.1",
        "--retry", "8", "--retry-all-errors", "--retry-max-time", "30",
        "--max-time", "5", url + "/api/status",
        timeout=40,
    )


def qualify_yente(repo):
    src = repo / "srv/roughdraft"
    run("bash", src / "prepare-document-roots.sh", "--check", cwd=repo)
    tag = "roughdraft-qualification:" + uuid.uuid4().hex
    run(*DOCKER, "build", "-t", tag, src, timeout=1800)
    name = "rd-check-" + uuid.uuid4().hex
    try:
        run(
            *DOCKER,
            "run",
            "--detach",
            "--name",
            name,
            "--read-only",
            "--tmpfs",
            "/documents:uid=999,gid=987",
            "--tmpfs",
            "/state:uid=999,gid=987",
            "--publish",
            "127.0.0.1::8080",
            tag,
        )
        port = run(*DOCKER, "port", name, "8080/tcp").split(":")[-1]
        url = "http://127.0.0.1:" + str(int(port))
        wait_for_yente(url)
        before = "# Rules\n\nUse red markers.\n\nKeep the door open.\n"
        after = before.replace("red", "blue")
        files = {
            "Review.md": "# Candidate Review\n\nOriginal wording.\n",
            "Before.md": before,
            "Candidate.md": after,
            "Proposal.md": before,
            "Applied.md": after,
            "Annotated.md": '# Comment Review\n\nThis paragraph has {==target text==}{>>Needs detail<<}{id="c1" by="user" at="2026-04-23T18:00:00.000Z"}.\n',
        }
        run(
            *DOCKER,
            "exec",
            "-i",
            name,
            "node",
            "-",
            data="""
const fs=require("fs"); fs.mkdirSync("/documents/main");
fs.writeFileSync("/state/outside.md","sentinel");
fs.symlinkSync("/state/outside.md","/documents/main/outside.md");
for (const [key,value] of Object.entries("""
            + json.dumps(files)
            + """)) fs.writeFileSync("/documents/main/"+key,value);
""",
        )
        for test in ["hosted", "workflows-hosted"]:
            run("node", repo / f"tests/test-roughdraft-{test}.mjs", url, APP, cwd=repo)
        return package_hashes(DOCKER, name)
    finally:
        try:
            run(*DOCKER, "rm", "-f", name)
        finally:
            run(*DOCKER, "image", "rm", tag)


def package_hashes(docker, name):
    # Hash installed code rather than comparing image IDs across build hosts.
    return run(
        *docker,
        "exec",
        "-i",
        name,
        "node",
        "-",
        data="""
const fs=require("fs"),crypto=require("crypto");
process.chdir('/usr/local/lib/node_modules/roughdraft');
const files=['/opt/roughdraft-lock.yaml','package.json', 'packages/server/defaults.mjs'];
for(const dir of ['packages/server/dist','packages/server/bin','packages/app/dist','packages/rfm/dist']){
 for(const path of fs.readdirSync(dir,{recursive:true})) if(fs.statSync(dir+'/'+path).isFile())files.push(dir+'/'+path);
}
console.log(crypto.createHash('sha256').update(JSON.stringify(files.sort().map(f=>[f,crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')]))).digest('hex'));
""",
    )


def qualify_garage(repo, pin, stage):
    src = repo / "garageserver/roughdraft"
    run(
        "python3",
        "-B",
        "-m",
        "unittest",
        "discover",
        "-s",
        "garageserver/tests",
        "-p",
        "test_roughdraft_*.py",
        cwd=repo,
    )
    for name in ["Dockerfile", ".dockerignore", "source.json", "compose.yaml"]:
        shutil.copy2(src / name, stage / name)
    for name in [
        "Dockerfile",
        "Caddyfile",
        "sources.json",
        "source-service.json",
        SERVICE,
    ]:
        require(
            (src / name).read_bytes() == (GARAGE / name).read_bytes(),
            "local configuration drift",
        )
    metadata = json.loads((stage / "source.json").read_text())
    require(
        metadata["image"] in (stage / "compose.yaml").read_text(),
        "local Compose pin mismatch",
    )
    run("git", "archive", "--output", stage / "app.tar", pin)
    (stage / "source").mkdir()
    run("tar", "-xf", stage / "app.tar", "-C", stage / "source")
    run(*DOCKER, "build", "--tag", metadata["image"], stage, timeout=1800)
    image = run(*DOCKER, "image", "inspect", "--format", "{{.Id}}", metadata["image"])
    container = run(*DOCKER, "create", "--network", "none", image)
    try:
        run(*DOCKER, "cp", container + ":" + PACKAGE, stage / "package")
        run(*DOCKER, "cp", container + ":/opt/roughdraft-lock.yaml", stage / "lock")
    finally:
        run(*DOCKER, "rm", container)
    run("cmp", stage / "lock", APP / "pnpm-lock.yaml")
    for package in ["app", "server", "rfm"]:
        path = Path("packages") / package / "dist"
        run("diff", "-qr", stage / "package" / path, APP / path)
    return image


def epoch():
    return run(
        *DOCKER,
        "exec",
        "-i",
        "roughdraft-roughdraft-1",
        "node",
        "--input-type=module",
        "-",
        data=(HERE / "socket.mjs").read_text(),
    )


def install_garage(stage, pin, backup, image):
    service = GARAGE / "source-service"
    package = service / "releases" / pin
    old = epoch()
    if package.exists():
        run("diff", "-qr", stage / "package", package)
    else:
        (stage / "package").rename(package)
    shutil.copy2(stage / "lock", package.with_suffix(".pnpm-lock.yaml"))
    shutil.copy2(APP / "docs/source-file-service.md", service / "README.md")
    link = service / (".next-" + uuid.uuid4().hex)
    link.symlink_to(package)
    link.replace(service / "current")
    run("systemctl", "--user", "restart", SERVICE)
    for _ in range(30):
        if (GARAGE / "source-runtime/files.sock").exists():
            break
        time.sleep(1)
    require(epoch() != old, "source epoch unchanged")
    if (GARAGE / "source").exists():
        (GARAGE / "source").rename(backup / "source")
    (stage / "source").rename(GARAGE / "source")
    for name in ["source.json", "compose.yaml"]:
        (stage / name).replace(GARAGE / name)
    compose = [*DOCKER, "compose", "-f", GARAGE / "compose.yaml"]
    run(*compose, "config", "--quiet")
    run(
        *compose,
        "up",
        "-d",
        "--no-build",
        "--force-recreate",
        "--wait",
        "--wait-timeout",
        "90",
        "roughdraft",
        "web",
    )
    require(
        run(*DOCKER, "inspect", "--format", "{{.Image}}", "roughdraft-roughdraft-1")
        == image,
        "image changed",
    )
