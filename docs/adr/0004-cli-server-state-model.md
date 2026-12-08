# 0004: CLI Server State Model

## Context

The CLI starts or reuses a local server so `roughdraft open <file.md>` works without manual process management.

## Decision

The server state file records the managed background process, port, URL, and start time. The CLI should reuse healthy managed servers, recover from stale state, and avoid claiming ownership of unrelated processes unless explicitly requested.

## Consequences

State handling must remain deterministic and testable. Stale-write protection and local-file boundary checks belong in the core server path.

## What This Explicitly Does Not Mean

The state file is not a project database, collaboration backend, sync system, or persistent document model.

## Clarification (2026-04-30): Remote Document Sessions

Remote document mode (see `docs/plans/2026-04-30-001-feat-remote-document-mode-plan.md`) introduces in-memory session state on the server: a map of registered remote-document sessions, each holding a CLI-supplied markdown file's bytes for the lifetime of the SSE connection.

This state is **deliberately not persisted in the state file**. Sessions live only in the running server process and are evicted on disconnect or server restart. The state file's role — managed background process, port, URL, start time — is unchanged. Treating remote-document sessions as transient in-memory state preserves the boundary above: the state file does not become a document model just because the server now hosts other machines' edits.

### Trust model and `ROUGHDRAFT_TOKEN`

The hosted Roughdraft is a write-capable peer for every connected CLI: a PUT to a session causes the CLI on the source machine to atomically rewrite the registered file on disk. Loopback-only deployments can rely on the OS for trust, but the moment the server binds to a non-loopback host (e.g. `ROUGHDRAFT_BIND_HOST=0.0.0.0` for Tailscale access), anyone reachable on that interface can register, read, or PUT.

The mitigation is a shared bearer token, `ROUGHDRAFT_TOKEN`:

- The server reads `ROUGHDRAFT_TOKEN` at startup. When set, all `/api/remote-document/*` endpoints require it (Authorization: Bearer header, or `?token=` query for the SSE endpoint specifically since `EventSource` can't set headers).
- `createServer()` refuses to bind to any non-loopback host without a token, returning a clear actionable error before listening.
- The CLI sends the same token via `Authorization: Bearer` on its register POST and SSE GET, and surfaces a 401 explicitly (suggesting the user set `ROUGHDRAFT_TOKEN`).
- The viewerUrl printed by the CLI includes `?token=...` so the browser tab can authenticate. The frontend forwards the token as a header on fetches and as `?token=` on the EventSource.

Loopback-only deployments stay back-compatible: no token required, no behavior change. The token is the contract that lets non-loopback deployments be safe; the secure-by-default startup guard is the contract that lets us ship the feature without expecting users to read documentation before exposing the endpoints.

## Exact-server connection amendment

Unified review commands accept an explicit `--server URL`. This selects an existing capable server exactly and performs no local discovery, automatic startup, port fallback, or process ownership change. Implicit local startup retains checkout isolation. `--port` remains a startup preference and reports the effective connection when fallback occurs.

The status response identifies each running app instance, advertises file-comparison capability, and optionally supplies a trusted canonical public address. A public frontend may proxy another local API address, but a successful review handoff must verify the saved review and its server through the final public address. A display-only public-address override cannot establish that relationship.

The repository's `pnpm preview` owns preparation and retention of one shared durable development preview server per slot through `devservers` (`roughdraft-preview` by default, or `roughdraft-preview-<slot>` via `--slot <name>`). Opening another document reuses the running server and shared `comparisons/` store without restarting; `--fresh` starts a new comparison record on the same shared server. Document inputs and relative assets live in content-addressed immutable snapshot directories (`documents/`), built app bundles live under `releases/` behind an atomically swapped relative `current` symlink so rebuilds upgrade the slot in place with bounded pruning while preserving existing reviews and documents outside disposable worktrees. Connecting to or keeping such a preview does not authorize production installation or service changes.

## Durable original-file access amendment

Configured source-host file access is separate from CLI process discovery and from the retired transient remote-document sessions described above. A supervised service owns access to authorized original paths over a private Unix socket; the CLI can exit immediately after opening a persisted review. The backend retains review state and publication intents, while the source retains bounded operation outcomes needed to resolve interrupted publications. Neither changes the process state file into a document database. The retired remote-document endpoints remain unavailable.
