import json
import os
import shutil
import stat
import subprocess
import tempfile
import unittest
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import patch

from coordinator import Incomplete
from fleet import inspect_container
from glowfer import ship
from hosts import APP, run
from images import wait_for_yente
from operations import Operations, lock


class Boundaries(unittest.TestCase):
    def setUp(self):
        (APP / "test-results").mkdir(exist_ok=True)
        temp = tempfile.TemporaryDirectory(dir=APP / "test-results")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_yente_startup_retries_empty_reply_before_status_is_ready(self):
        requests = []

        class StartingEditor(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append(self.path)
                if len(requests) == 1:
                    # The forwarded port accepts connections before the app is ready.
                    self.close_connection = True
                    return
                self.send_response_only(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

        with HTTPServer(("127.0.0.1", 0), StartingEditor) as server:
            thread = Thread(target=server.serve_forever, args=(0.05,))
            thread.start()
            try:
                wait_for_yente(f"http://127.0.0.1:{server.server_port}")
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(requests, ["/api/status", "/api/status"])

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
        dirty = local / "work"
        dirty.write_text("unsaved")
        run(
            APP / "scripts/fresh-branch",
            "topic",
            cwd=local,
            env=self.fork_environment(local, remote),
        )
        self.assertEqual(git("rev-parse", "topic", cwd=local), second)
        self.assertEqual(git("rev-parse", "HEAD", cwd=local), first)
        self.assertEqual(dirty.read_text(), "unsaved")

    def fork_environment(self, local, remote):
        run(
            "git",
            "remote",
            "set-url",
            "origin",
            "https://github.com/danshapiro/roughdraft.git",
            cwd=local,
        )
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
        return {**os.environ, "PATH": str(mirror) + ":" + os.environ["PATH"]}

    def release_fixture(self):
        remote = self.root / "remote"
        local = self.root / "local"
        run("git", "init", "-b", "main", remote)
        shutil.copytree(APP / "scripts/rollout", remote / "scripts/rollout")
        shutil.copy2(APP / "scripts/release", remote / "scripts/release")
        run("git", "add", "scripts", cwd=remote)
        run(
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.org",
            "commit",
            "-m",
            "release fixture",
            cwd=remote,
        )
        run("git", "clone", remote, local)
        env = self.fork_environment(local, remote)
        return local, env

    def test_release_checks_preserve_group_read_for_atomic_write_fixtures(self):
        local, env = self.release_fixture()
        # Inherited default ACLs override the umask on Linux.
        if hasattr(os, "listxattr") and "system.posix_acl_default" in os.listxattr(self.root):
            os.removexattr(self.root, "system.posix_acl_default")
        pnpm = self.root / "bin/pnpm"
        pnpm.write_text("""#!/usr/bin/env python3
from pathlib import Path
import sys
if sys.argv[1:] == ["check"]:
    Path("../original").touch(mode=0o640)
sys.exit(42)
""")
        pnpm.chmod(0o700)
        result = subprocess.run(
            [local / "scripts/release"],
            cwd=local,
            env=env,
            umask=0o022,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("pnpm failed (42)", result.stdout)
        self.assertEqual(stat.S_IMODE((self.root / "original").stat().st_mode), 0o640)

    def test_retry_checks_original_worktree_with_repaired_tooling(self):
        local, env = self.release_fixture()
        pin = run("git", "rev-parse", "HEAD", cwd=local)
        original = self.root / "source"
        run("git", "worktree", "add", "--detach", original, pin, cwd=local)
        run("git", "-c", "user.name=Test", "-c", "user.email=test@example.org",
            "commit", "--allow-empty", "-m", "updated tooling", cwd=local)
        pnpm = self.root / "bin/pnpm"
        pnpm.write_text('#!/bin/sh\npwd > ../checked\nexit 42\n')
        pnpm.chmod(0o700)
        for source, revision, reason in [
            (self.root / "remote", pin, "worktree from this fork"),
            (original, "b" * 40, "requested revision"),
            (original, pin, "pnpm failed (42)"),
        ]:
            with self.subTest(source=source, revision=revision):
                result = subprocess.run(
                    [local / "scripts/release", "--revision", revision,
                     "--source-checkout", source],
                    cwd=local, env=env, capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, 1)
                self.assertIn(reason, result.stdout)
        self.assertEqual((self.root / "checked").read_text().strip(), str(original))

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

    def garage_preservation_fixture(self):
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

        return runtime, original, snapshot

    def test_preservation_checks_array_sidecars_alongside_review_records(self):
        runtime, original, snapshot = self.garage_preservation_fixture()
        sidecar = runtime / "comparisons/recovery-record.json"
        record = runtime / "comparisons/record.json"
        sidecar.write_text('[{"id":"checkpoint"}]')
        snapshot("capture")
        snapshot("verify")
        for path, change in [(sidecar, "[]"), (record, "{}"), (original, "edited")]:
            with self.subTest(changed=path.name):
                before = path.read_bytes()
                path.write_text(change)
                with self.assertRaises(Incomplete):
                    snapshot("verify")
                self.assertEqual(path.read_text(), change)
                path.write_bytes(before)
                snapshot("verify")

    def test_preservation_detects_external_original_change_without_restoring(self):
        runtime, original, snapshot = self.garage_preservation_fixture()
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

    def test_fleet_probe_waits_for_starting_healthcheck_to_settle(self):
        def make_state(running, status):
            return json.dumps([{"State": {"Running": running, "Health": {"Status": status}}}])

        def run_probe(responses, timeout=45.0, poll=2.0):
            calls = []
            sleeps = []
            now = [100.0]

            def docker(*args):
                calls.append(args)
                index = min(len(calls) - 1, len(responses) - 1)
                return make_state(*responses[index])

            def fake_sleep(seconds):
                sleeps.append(seconds)
                now[0] += seconds

            result = inspect_container(
                docker,
                "glowfer-roughdraft",
                timeout=timeout,
                poll=poll,
                sleep=fake_sleep,
                clock=lambda: now[0],
            )
            return result["State"]["Health"]["Status"], calls, sleeps

        status, calls, sleeps = run_probe(
            [(True, "starting"), (True, "starting"), (True, "healthy")]
        )
        self.assertEqual(status, "healthy")
        self.assertEqual(len(calls), 3)
        self.assertEqual(sleeps, [2.0, 2.0])

        status, calls, sleeps = run_probe([(True, "starting")], timeout=5.0, poll=2.0)
        self.assertEqual(status, "starting")
        self.assertEqual(len(calls), 4)
        self.assertEqual(sleeps, [2.0, 2.0, 1.0])

        for running, terminal in [(True, "unhealthy"), (False, "starting")]:
            with self.subTest(running=running, status=terminal):
                status, calls, sleeps = run_probe([(running, terminal)])
                self.assertEqual(status, terminal)
                self.assertEqual(len(calls), 1)
                self.assertEqual(sleeps, [])
