"""Executed on the installation host. stdout is a private pipe to the browser driver."""

import hashlib
import json
import os
import pwd
import re
import subprocess
import sys
from pathlib import Path

if not __debug__:
    raise RuntimeError("Safety checks require unoptimized Python")

target, nonce, action = sys.argv[1:]
assert re.fullmatch("rd-proof-[a-f0-9]{32}", nonce)
owner = None
if target == "garage":
    home = Path.home() / "services/roughdraft"
    folder = home / "documents"
    records = home / "comparisons"
    cli = [str(Path.home() / ".local/bin/roughdraft")]
    api = source = folder
elif target == "yente":
    group = "discord_yente-threaded"
    folder = Path("/srv/nanoclaw/shared/groups") / group / "roughdraft"
    records = (
        Path(
            subprocess.check_output(
                [
                    "docker",
                    "volume",
                    "inspect",
                    "--format",
                    "{{.Mountpoint}}",
                    "roughdraft_state",
                ],
                text=True,
            ).strip()
        )
        / "comparisons"
    )
    api = Path("/documents") / group
    source = Path("/workspace/agent/roughdraft")
    owner = (999, 987)
else:
    bot = target.removeprefix("glowfer/")
    assert re.fullmatch("[a-z][a-z0-9-]{0,22}", bot)
    host = Path("/srv/nanoclaw") / bot
    entry = json.loads(
        Path("/srv/nanoclaw/fleet/data/runtime-broker/targets.json").read_text()
    )[bot]
    groups = (host / "repo/groups").resolve(strict=True)
    folder = (groups / entry["agentGroupFolder"]).resolve(strict=True)
    assert folder.parent == groups
    user = pwd.getpwnam("nanoclaw-" + bot)
    assert user.pw_uid == entry["uid"]
    owner = (user.pw_uid, user.pw_gid)
    records = host / "data/roughdraft/state/comparisons"
    api = Path("/documents") / entry["agentGroupFolder"]
    source = folder

work = folder / nonce
remote = str(api / nonce / "Draft.md")
files = {
    "Before.md": "# Release proof\n\nStart end.\n",
    "Draft.md": "# Release proof\n\nStart ABC end.\n",
}
assert not work.is_symlink() and not folder.is_symlink()
if action == "cleanup":
    if work.exists():
        for path in work.iterdir():
            assert not path.is_symlink() and path.read_text() == files[path.name]
        for path in records.glob("*.json"):
            if path.is_symlink() or path.stat().st_mtime < work.stat().st_mtime - 60:
                continue
            if json.loads(path.read_text()).get("targetPath") != remote:
                continue
            assert re.fullmatch("[a-f0-9-]{36}", path.stem)
            for base in [records, records / "index"]:
                for ext in ["index", "pending"]:
                    index = base / (
                        "document-"
                        + hashlib.sha256(remote.encode()).hexdigest()
                        + "."
                        + ext
                    )
                    if (
                        not index.is_symlink()
                        and index.is_file()
                        and index.read_text().strip() == path.stem
                    ):
                        index.unlink()
            path.unlink()
        for name in files:
            (work / name).unlink(missing_ok=True)
        work.rmdir()
    sys.exit()
if target == "yente":
    names = subprocess.check_output(
        ["docker", "ps", "--format", "{{.Names}}"], text=True
    ).splitlines()
    agent = next(n for n in names if n.startswith("nanoclaw-v2-" + group + "-"))
    cli = [
        "docker",
        "exec",
        agent,
        "/workspace/local-skills/skills/using-roughdraft/scripts/roughdraft",
    ]
work.mkdir(mode=0o700)
for name, text in files.items():
    with (work / name).open("x") as f:
        f.write(text)
    if owner:
        os.chown(work / name, *owner)
if owner:
    os.chown(work, *owner)
args = [
    "review",
    str(source / nonce / "Draft.md"),
    "--before",
    str(source / nonce / "Before.md"),
    "--autosave",
    "none",
    "--json",
]
if target.startswith("glowfer/"):
    payload = dict(bot=bot, args=args, group=entry["agentGroupId"], root=str(folder))
    code = (
        "const p="
        + json.dumps(payload)
        + """;
const {main}=await import('file:///srv/nanoclaw/'+p.bot+'/repo/container/bin/roughdraft');
process.exitCode=await main(p.args,{agentRoot:p.root,socketPath:'/srv/nanoclaw/'+p.bot+'/data/roughdraft/run/http.sock',env:{GLOWFER_CREDENTIAL_BROKER_SOCKET:'/run/nanoclaw-runtime-broker/'+p.bot+'.sock',GLOWFER_CREDENTIAL_TARGET:p.group}});
"""
    )
    raw = subprocess.check_output(
        ["node", "--input-type=module"],
        input=code,
        text=True,
        cwd=work,
        user=owner[0],
        group=owner[1],
        extra_groups=os.getgrouplist(user.pw_name, owner[1]),
    )
else:
    raw = subprocess.check_output(cli + args, text=True)
reply = json.loads(raw)
if target != "yente":
    assert reply["comparison"]["targetPath"] == remote
print(json.dumps(dict(url=reply["url"], targetPath=remote)))
