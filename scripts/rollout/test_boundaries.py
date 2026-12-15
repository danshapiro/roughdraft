import json
import os
import subprocess
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

from coordinator import Incomplete
from glowfer import ship
from hosts import APP, run
from operations import Operations, lock


class Boundaries(unittest.TestCase):
    def setUp(self):
        (APP / "test-results").mkdir(exist_ok=True)
        temp = tempfile.TemporaryDirectory(dir=APP / "test-results")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_stale_local_main_and_uncommitted_work(self):
        remote = self.root / "remote"
        local = self.root / "local"

        def git(*args, cwd=remote):
            return run("git", *args, cwd=cwd)

        remote.mkdir()
        git("init", "-b", "main")

        def commit():
            git(
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.org",
                "commit",
                "--allow-empty",
                "-m",
                "sample",
            )
            return git("rev-parse", "HEAD")

        first = commit()
        git("clone", remote, local)
        second = commit()
        git(
            "remote",
            "set-url",
            "origin",
            "https://github.com/danshapiro/roughdraft.git",
            cwd=local,
        )
        dirty = local / "work"
        dirty.write_text("unsaved")
        # Route fetch through a local mirror, after the fork name check.
        mirror = self.root / "bin"
        mirror.mkdir()
        binary = mirror / "git"
        binary.write_text(
            '#!/bin/sh\nif [ "$1" = fetch ]; then exec /usr/bin/git -c url."'
            + str(remote)
            + '".insteadOf=https://github.com/danshapiro/roughdraft.git "$@"; fi\nexec /usr/bin/git "$@"\n'
        )
        binary.chmod(0o700)
        run(
            APP / "scripts/fresh-branch",
            "topic",
            cwd=local,
            env={**os.environ, "PATH": str(mirror) + ":" + os.environ["PATH"]},
        )
        self.assertEqual(git("rev-parse", "topic", cwd=local), second)
        self.assertEqual(git("rev-parse", "HEAD", cwd=local), first)
        self.assertEqual(dirty.read_text(), "unsaved")

    def test_compatible_and_incompatible_switches(self):
        (self.root / "scripts").mkdir()
        fake = self.root / "scripts/ship.sh"
        fake.write_text('#!/bin/sh\necho "$@" >> calls\n')
        fake.chmod(0o700)
        states = {
            "glowfer/a": {"fingerprint": "abc"},
            "glowfer/b": {"fingerprint": "xyz"},
        }
        bundle = {"id": "release", "backendFingerprint": "abc"}
        ship(self.root, states, states, bundle, True)
        calls = (self.root / "calls").read_text().splitlines()
        self.assertEqual(
            calls,
            [
                "roughdraft --editor-release release --editor-only --bot a",
                "roughdraft --editor-release release --bot b",
            ],
        )
        with self.assertRaises(Incomplete):
            ship(self.root, ["glowfer/b"], states, bundle, False)
        self.assertEqual((self.root / "calls").read_text().splitlines(), calls)

    def test_missing_bot_across_retry(self):
        with (
            patch("operations.common", return_value=self.root),
            patch("operations.inventory", side_effect=[{"glowfer/extra": {}}, {}]),
        ):
            Operations("a" * 40, False, None).inventory(("glowfer",))
            with self.assertRaisesRegex(Incomplete, "missing"):
                Operations("a" * 40, False, None).inventory(("glowfer",))

    def test_lock_refuses_overlap(self):
        with ExitStack() as stack:
            lock(stack, self.root / "lock")
            with self.assertRaises(BlockingIOError):
                lock(stack, self.root / "lock")

    def test_cli_failure_redacts_child_output(self):
        fake = self.root / "docker"
        fake.write_text("#!/bin/sh\necho private >&2\nexit 12\n")
        fake.chmod(0o700)
        result = subprocess.run(
            [APP / "scripts/release", "--dry-run", "--only", "garage"],
            capture_output=True,
            text=True,
            env={**os.environ, "PATH": str(self.root) + ":" + os.environ["PATH"]},
        )
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("private", result.stdout + result.stderr)
        self.assertEqual(
            json.loads(result.stdout.splitlines()[-1])["event"], "incomplete"
        )

    def test_preservation_detects_external_original_change_without_restoring(self):
        runtime = self.root / "services/roughdraft"
        for path in ["documents", "comparisons", "state", "source-service/current"]:
            (runtime / path).mkdir(parents=True)
        for path in [
            "state/server-owner.json",
            "source.json",
            "compose.yaml",
            "Dockerfile",
            "roughdraft-source.service",
            "sources.json",
            "source-service.json",
        ]:
            (runtime / path).write_text("{}")
        original = self.root / "external.md"
        original.write_text("before")
        (runtime / "comparisons/record.json").write_text(
            json.dumps({"targetPath": str(original)})
        )
        binary = self.root / ".local/bin"
        binary.mkdir(parents=True)
        (binary / "roughdraft").touch()
        fake = binary / "docker"
        fake.write_text("""#!/bin/sh
echo '[{"Image":"old","Config":{"Image":"tag"}}]'
""")
        fake.chmod(0o700)

        def snapshot(action):
            return run(
                "python3",
                APP / "scripts/rollout/preserve.py",
                "garage",
                action,
                "attempt",
                env={
                    **os.environ,
                    "HOME": str(self.root),
                    "PATH": str(binary) + ":" + os.environ["PATH"],
                },
            )

        snapshot("capture")
        snapshot("verify")
        original.write_text("concurrent edit")
        with self.assertRaises(Incomplete):
            snapshot("verify")
        self.assertEqual(original.read_text(), "concurrent edit")
        self.assertEqual((runtime / "releases/attempt/image").read_text(), "old\ntag")

    def test_unapproved_replacement_never_prepares_an_image(self):
        with (
            patch("operations.common", return_value=self.root),
            patch("operations.owner") as owner,
        ):
            with self.assertRaisesRegex(Incomplete, "approval"):
                Operations("a" * 40, False, None).prepare(["garage", "yente"])
            owner.assert_not_called()
