import unittest

from coordinator import CANARIES, Incomplete, release

PIN = "a" * 40
OLD = "b" * 40


class Fleet:
    def __init__(self):
        self.live = {
            "garage": OLD,
            "yente": OLD,
            **{bot: OLD for bot in (*CANARIES, "glowfer/extra")},
        }
        self.events = []

    def inventory(self, scope):
        return {
            k: {
                "editor": v,
                "backend": OLD if k.startswith("glowfer/") else v,
                "healthy": True,
            }
            for k, v in self.live.items()
            if k.split("/")[0] in scope
        }

    def prepare(self, targets):
        self.events.append(("prepare", *targets))

    def deploy(self, targets):
        self.events.append(("deploy", *targets))
        for k in targets:
            self.live[k] = PIN

    def verify(self, target, state):
        self.events.append(("verify", target))
        return True


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.f = Fleet()

    def test_interrupted_then_retry(self):
        def interrupted(target, state):
            raise KeyboardInterrupt

        self.f.verify = interrupted
        with self.assertRaises(KeyboardInterrupt):
            release(self.f, PIN)
        done = {k for k, v in self.f.live.items() if v == PIN}
        self.assertTrue(done)
        self.f.events.clear()
        del self.f.verify
        release(self.f, PIN)
        for k in self.f.live:
            self.assertIn(("verify", k), self.f.events)
        for action, *targets in self.f.events:
            if action == "deploy":
                self.assertFalse(done.intersection(targets))

    def test_silent_miss_is_incomplete(self):
        original = self.f.deploy

        def skip(targets):
            original([k for k in targets if k != "yente"])

        self.f.deploy = skip
        with self.assertRaisesRegex(Incomplete, "yente"):
            release(self.f, PIN)

    def test_canary_failure_stops_fleet(self):
        self.f.verify = lambda k, s: k not in CANARIES
        with self.assertRaises(Incomplete):
            release(self.f, PIN)
        self.assertEqual(self.f.live["glowfer/extra"], OLD)

    def test_registry_change_is_incomplete(self):
        def change(k, s):
            self.f.live.pop("glowfer/extra", None)
            return True

        self.f.verify = change
        with self.assertRaises(Incomplete):
            release(self.f, PIN)

    def test_dry_run_and_explicit_scope(self):
        release(self.f, PIN, dry=True)
        self.assertEqual([], self.f.events)
        release(self.f, PIN, scope=("yente",))
        self.assertEqual(
            [("prepare", "yente"), ("deploy", "yente"), ("verify", "yente")],
            self.f.events,
        )

    def test_shared_editor_with_older_backend_is_rechecked(self):
        self.f.live = dict.fromkeys(self.f.live, PIN)
        release(self.f, PIN, scope=("glowfer",))
        self.assertEqual(
            set(self.f.events),
            {("verify", k) for k in self.f.live if k.startswith("glowfer/")},
        )
