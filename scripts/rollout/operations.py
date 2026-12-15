import fcntl
import hashlib
from functools import cached_property
import json
import os
import re
import tempfile
import uuid
from contextlib import ExitStack
from pathlib import Path

import glowfer
import images
from coordinator import event, release, require
from hosts import APP, GARAGE, HERE, HOME, SSH, VM, git, inventory, run

OWNERS = {
    "garage": "machines",
    "glowfer": "nanoclaw-glowforge-slack",
    "yente": "shapiroserver2",
}


def common(repo):
    return Path(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"))


def lock(stack, path):
    file = stack.enter_context(path.open("a"))
    fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)


def clean(repo, head):
    require(
        git(repo, "rev-parse", "HEAD") == head
        and not git(repo, "status", "--porcelain"),
        f"{repo.name} checkout changed or dirty",
    )


def owner(group, pin):
    name = OWNERS[group]
    primary = HOME / "code" / name
    repo = Path(os.getenv("ROUGH_" + group.upper(), primary)).resolve()
    git(repo, "fetch", "origin", "main")
    head = git(repo, "rev-parse", "origin/main")
    if "ROUGH_" + group.upper() not in os.environ:
        candidates = [
            Path(line[9:])
            for line in git(repo, "worktree", "list", "--porcelain").splitlines()
            if line.startswith("worktree ")
        ]
        repo = next(
            (
                p
                for p in candidates
                if p.is_dir()
                and (group != "garage" or p != primary)
                and git(p, "rev-parse", "HEAD") == head
                and not git(p, "status", "--porcelain")
            ),
            None,
        )
        require(
            repo is not None,
            f"{group} needs a clean release worktree at published main",
        )
    require(group != "garage" or repo != primary, "use a dedicated machines worktree")
    clean(repo, head)
    if group == "yente":
        src = repo / "srv/roughdraft"
        require(
            f"ARG ROUGHDRAFT_REVISION={pin}"
            in (src / "Dockerfile").read_text().splitlines()
            and "image: yente-roughdraft:" + pin[:12]
            in (src / "docker-compose.yml").read_text(),
            "publish matching Yente Dockerfile and Compose pins",
        )
    else:
        src = repo / ("garageserver/roughdraft" if group == "garage" else "roughdraft")
        require(
            json.loads((src / "source.json").read_text())["revision"] == pin,
            f"publish matching {group} pin",
        )
    return repo, head


def fixture(target, nonce, action):
    require(re.fullmatch("rd-proof-[a-f0-9]{32}", nonce), "invalid fixture journal")
    args = [target, nonce, action]
    if target == "garage":
        return run("python3", HERE / "fixture.py", *args)
    script = (HERE / "fixture.py").read_text()
    if target == "yente":
        return run(*SSH, "python3", "-", *args, data=script)
    return run(*VM, "sudo python3 - " + " ".join(args), data=script)


def preservation(group, action, key):
    require(
        re.fullmatch("release-[a-f0-9]{12}-[a-f0-9]{32}", key), "invalid rollback key"
    )
    command = [] if group == "garage" else SSH
    run(
        *command,
        "python3",
        "-",
        group,
        action,
        key,
        data=(HERE / "preserve.py").read_text(),
        timeout=1800,
    )


class Operations:
    def __init__(self, pin, approved, stack):
        self.pin = pin
        self.approved = approved
        self.stack = stack
        self.owners = {}
        self.cache = common(APP) / "roughdraft-releases" / pin
        self.cache.mkdir(mode=0o700, parents=True, exist_ok=True)

    @cached_property
    def assets(self):
        return {
            p.name: hashlib.sha256(p.read_bytes()).hexdigest()
            for p in (APP / "packages/app/dist/assets").iterdir()
            if p.suffix in (".css", ".js")
        }

    def inventory(self, scope):
        self.states = inventory(scope)
        if "glowfer" in scope:
            record = self.cache / "registry"
            bots = sorted(k for k in self.states if k.startswith("glowfer/"))
            if record.exists():
                require(
                    set(json.loads(record.read_text())) <= set(bots),
                    "previously registered bot missing on retry",
                )
            if bots:
                record.with_suffix(".tmp").write_text(json.dumps(bots))
                record.with_suffix(".tmp").replace(record)
        return self.states

    def prepare(self, targets):
        groups = {k.split("/")[0] for k in targets}
        require(
            self.approved or not groups.intersection({"garage", "yente"}),
            "replacement needs Dan's explicit outage approval",
        )
        for group in sorted(groups):
            event("preflight", group=group)
            self.owners[group] = owner(group, self.pin)
        if "garage" in groups:
            self.stage = Path(
                self.stack.enter_context(
                    tempfile.TemporaryDirectory(dir=GARAGE, prefix=".release-")
                )
            )
            self.image = images.qualify_garage(
                self.owners["garage"][0], self.pin, self.stage
            )
        if "yente" in groups:
            self.yente_hash = images.qualify_yente(self.owners["yente"][0])
        if "glowfer" in groups:
            self.bundle = glowfer.stage(self.owners["glowfer"][0], self.pin, self.cache)
            if not self.approved:
                require(
                    all(
                        self.states[k]["fingerprint"]
                        == self.bundle["backendFingerprint"]
                        for k in targets
                        if k.startswith("glowfer/")
                    ),
                    "Glowfer backend requires outage approval",
                )

    def deploy(self, targets):
        group = targets[0].split("/")[0]
        repo, head = self.owners[group]
        clean(APP, self.pin)
        clean(repo, head)
        require(
            inventory((group,))
            == {k: v for k, v in self.states.items() if k.split("/")[0] == group},
            "live state changed during qualification",
        )
        if group == "glowfer":
            glowfer.ship(repo, targets, self.states, self.bundle, self.approved)
            return
        if (self.cache / group).exists():
            preservation(group, "verify", (self.cache / group).read_text())
        key = "release-" + self.pin[:12] + "-" + uuid.uuid4().hex
        event("rollback", group=group, key=key)
        preservation(group, "capture", key)
        (self.cache / group).write_text(key)
        if group == "garage":
            images.install_garage(
                self.stage, self.pin, GARAGE / "releases" / key, self.image
            )
        else:
            (self.cache / "qualified").write_text(self.yente_hash)
            run("bash", "srv/deploy.sh", "roughdraft", cwd=repo, timeout=3600)
            require(
                images.package_hashes([*SSH, "docker"], "roughdraft")
                == self.yente_hash,
                "Yente package differs from qualification",
            )

    def verify(self, target, state):
        if target == "garage":
            require(
                (GARAGE / "source-service/current").resolve().name == self.pin
                and images.epoch(),
                "source service mismatch",
            )
        if target == "yente" and (self.cache / "yente").exists():
            require(
                images.package_hashes([*SSH, "docker"], "roughdraft")
                == (self.cache / "qualified").read_text(),
                "Yente package changed",
            )
        if target in ("garage", "yente") and (self.cache / target).exists():
            repo, head = self.owners.get(target) or owner(target, self.pin)
            clean(repo, head)
            event("owner_smoke", target=target)
            if target == "garage":
                run(HOME / ".local/bin/roughdraft", "help")
                run(HOME / ".local/bin/roughdraft", "status")
                run(
                    "python3",
                    "garageserver/roughdraft/smoke.py",
                    cwd=repo,
                    env={
                        **os.environ,
                        "ROUGHDRAFT_SMOKE_CLI": str(HOME / ".local/bin/roughdraft"),
                    },
                )
            else:
                agents = run(
                    *SSH, "docker", "ps", "--format", "{{.Names}}"
                ).splitlines()
                agent = next(
                    (
                        n
                        for n in agents
                        if n.startswith("nanoclaw-v2-discord_yente-threaded-")
                    ),
                    None,
                )
                require(agent, "no running threaded Yente agent")
                run(
                    "node",
                    "tests/test-roughdraft-agent-feedback-live.mjs",
                    cwd=repo,
                    env={
                        **os.environ,
                        "ROUGHDRAFT_VERIFY_INSTALLED_READER": "1",
                        "ROUGHDRAFT_AGENT_CONTAINER": agent,
                        "ROUGHDRAFT_SSH_HOST": "shapiroserver2-lan",
                        "NODE_USE_ENV_PROXY": "0",
                    },
                )
        journal = self.cache / ("fixture-" + target.replace("/", "-"))
        if journal.exists():
            fixture(target, journal.read_text(), "cleanup")
        nonce = "rd-proof-" + uuid.uuid4().hex
        journal.write_text(nonce)
        try:
            value = json.loads(fixture(target, nonce, "open"))
            route = {
                "garage": "http://192.168.3.150:8811/",
                "yente": "https://roughdraft.home.danshapiro.com/",
            }.get(
                target,
                "https://glowfer-oauth.glowforge.com/roughdraft/"
                + target.split("/")[-1]
                + "/",
            )
            require(value["url"].startswith(route), f"{target} wrong user route")
            feature = APP / "scripts/rollout/feature.mjs"
            payload = dict(
                **value,
                assets=self.assets,
                bundle=state.get("bundle"),
                feature=feature.as_uri(),
            )
            require(
                run("node", HERE / "proof.mjs", data=json.dumps(payload)) == "verified",
                f"{target} route failed",
            )
        finally:
            fixture(target, nonce, "cleanup")
            journal.unlink()
        if target in ("garage", "yente") and (self.cache / target).exists():
            preservation(target, "verify", (self.cache / target).read_text())
        return True


def activate(pin, scope, approved, explicit=False):
    with ExitStack() as stack:
        lock(stack, common(APP) / "roughdraft-release.lock")
        tools = HERE.parents[1]
        tool_pin = git(tools, "rev-parse", "HEAD")
        clean(tools, tool_pin)
        event("tooling", revision=tool_pin)
        require(
            re.fullmatch(
                r"https://(?:danshapiro@)?github.com/danshapiro/roughdraft(?:\.git)?",
                git(APP, "remote", "get-url", "origin"),
            ),
            "wrong fork",
        )
        git(APP, "fetch", "origin", "main")
        git(APP, "merge-base", "--is-ancestor", pin, "origin/main")
        require(
            explicit or git(APP, "rev-parse", "origin/main") == pin,
            "stale checkout, use freshly fetched origin/main",
        )
        clean(APP, pin)
        proof = git(
            APP, "log", "-1", "--format=%H", "--", "scripts/rollout/feature.mjs"
        )
        require(
            proof
            and not git(
                APP,
                "diff",
                "--name-only",
                proof,
                pin,
                "--",
                "packages/app/src",
                "packages/server/src",
                "packages/rfm/src",
            ),
            "update the release browser proof for the application change",
        )
        for task in ["check", "test:smoke"]:
            event("test", task=task)
            run(
                "pnpm",
                task,
                *(["--workers=6"] if task == "test:smoke" else []),
                timeout=3600,
                # The atomic-write fixtures create group-readable originals (0640).
                # Keep the parent and all rollout data under the private mask.
                umask=0o027 if task == "check" else -1,
            )
        event("test", task="release")
        run("python3", "-B", "-m", "unittest", "discover", "-s", "scripts/rollout", cwd=tools)
        run("node", APP / "scripts/rollout/browser_test.mjs")
        clean(tools, tool_pin)
        clean(APP, pin)
        if "garage" in scope:
            lock(stack, GARAGE / ".deploy.lock")
        if "yente" in scope:
            lock(
                stack,
                common(Path(os.getenv("ROUGH_YENTE", HOME / "code/shapiroserver2")))
                / "roughdraft-deploy.lock",
            )
        ops = Operations(pin, approved, stack)
        release(ops, pin, scope)
        for group in scope:
            (ops.cache / group).unlink(missing_ok=True)
        if "glowfer" in scope:
            (ops.cache / "registry").unlink(missing_ok=True)
            if hasattr(ops, "bundle"):
                glowfer.cleanup(ops.cache)
