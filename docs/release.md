# Release Roughdraft from garageserver

Use `scripts/release` for the shared application. A release includes the local
editor, the Glowfer registry and Yente. The command prints JSON lines. Only
`complete` with exit status zero establishes a full release.

## Prepare the source

1. Start independent T3 worktrees at freshly fetched `origin/main` with
   `startFromOrigin: true`. Outside T3 use `scripts/fresh-branch NAME` and
   switch to that branch in a dedicated checkout. The helper leaves the current
   checkout untouched. In the shared clone, main tracks Dan's fork, pulls
   fast-forward only and a plain push targets the current branch on origin.
   For a deliberate import use `git fetch upstream` and review the diff first.
2. Include a Playwright assertion for the change in
   `scripts/rollout/feature.mjs`. It runs on each real editor
   after an edit, reload and Revert on a disposable comparison with autosave
   disabled. Return true only after proving the behavior. Run
   `python3 -B -m unittest discover -s scripts/rollout` and, after building,
   `node scripts/rollout/browser_test.mjs`. Merge and push the app first.
3. From the clean checkout at the fork tip, run `scripts/release --dry-run`.
   This reads running containers, the registration list and active editor
   manifests. It neither creates reviews nor qualifies or switches a release.
   It compares exact commits, so even documentation commits can show as updates.
4. Follow the owner review and publication rules for every changed installation.
   Use the same full app SHA throughout. The release command discovers clean
   worktrees at each owner's freshly fetched published main. It never commits
   or pushes another project's changes. To select prepared checkouts explicitly,
   set `ROUGH_GARAGE`, `ROUGH_GLOWFER` or `ROUGH_YENTE` to their absolute paths.
   Keep the packaging repositories' installed dependencies available.

| Owner runbook | Reviewed inputs |
| --- | --- |
| machines, garageserver/docs/roughdraft.md | Dedicated worktree, garageserver/roughdraft/source.json and matching immutable Compose tag. Keep wrapper, source configuration and units unchanged for this app-only lane. |
| nanoclaw-glowforge-slack, docs/operations/roughdraft.md | roughdraft/source.json and the existing shared gateway. Complete owner gates and any prerequisite platform rollout first. |
| shapiroserver2, srv/roughdraft/DEPLOY.md | Dockerfile revision and matching codeload SHA256, docker-compose.yml image tag and reviewed mounts. Keep a running threaded Yente agent available for its installed helper. |

## Activate and verify

Run `scripts/release`. Get Dan's explicit outage approval before a backend
replacement and use `scripts/release --approved-outage` for that release.
The command runs the fork checks and smoke suite, qualifies packages and
takes installation locks. A compatible Glowfer update uses the shared editor
without restarting private backends. Both canaries must pass before the rest.
The owning ship command takes its own locks and snapshots for each batch.
The installer verifies browser asset hashes and saved comparison behavior
through the local LAN URL, each bot's signed HTTPS prefix and the separate
Yente HTTPS host. The fixture uses installed helpers without sending messages.
Keep signed links, reviewer data and child output private.

Only use `--only garage`, `--only glowfer` or `--only yente` for explicitly
limited work. These runs can report `scope_verified` only.

## Interrupted or failed runs

1. Treat any failure, interruption, missing bot or registry change as incomplete.
   Inspect the last stage and the owning system's private diagnostics. Never
   bypass an owner lock or overwrite a mismatched artifact. Resolve live drift
   or failed preservation checks before retrying.
2. Rerun from the same clean SHA. If main advanced, check out the original
   release and pass `--revision FULL_SHA`. The command keeps retry metadata
   in the shared Git directory under `roughdraft-releases/FULL_SHA`, checks
   the registry again and runs browser proofs even for unchanged targets.
   A previously registered bot that disappeared requires reconciliation.
   If a tooling fix is needed mid-release, keep the original clean app worktree.
   From the clean, committed tooling checkout run `scripts/release --revision FULL_SHA --source-checkout /absolute/path/to/original-worktree` with the same approval and scope.
   Both worktrees must share the fork. The command records both revisions, runs
   the repaired rollout tests and uses the original app for package builds,
   application tests, asset hashes and the release-specific browser proof.
3. If service recovery is needed, follow the owning rollback runbook with the
   recorded release key. Local rollback inputs are in the runtime's releases
   directory. Yente backups are under /home/dan/roughdraft-deploy-rollbacks
   on shapiroserver2. Glowfer retains immutable archives and selections plus
   its release logs and snapshots. Restore code and configuration only.
   Preserve current originals, comparison state and installation identity.
   Never restore old user data automatically.
