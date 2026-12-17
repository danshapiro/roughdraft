# Realtime Human and Agent Co-Editing

Roughdraft supports concurrent editing between an open browser user and a headless coding agent (such as Yente) on bound `mode: "document"`, `editor: "unified"` reviews. Changes made by an agent to the bound Markdown file propagate live into an already-open browser session without reloading, reopening, accepting an import prompt, or changing the review URL, and browser edits converge back to the bound file and subsequent agent reads.

## How Synchronization Works

1. **Agent file edit to open browser**:
   - The server watches the bound file via `DocumentWatcherRegistry` and emits compact version hints over `/api/comparisons/events`.
   - Browser tabs share that stream through `SharedWorker` (`LIVE_TRANSPORT_PROTOCOL = 2`). When a tab is backgrounded (`visibilityState !== "visible"`), the tab reports `{ type: "visibility", hidden: true }` so the worker extends its TTL to `120_000` ms (`10_000` ms for silent visible tabs) and probes with `{ type: "ping" }` every `6_000` ms, which hidden tabs answer with `{ type: "heartbeat" }` even when periodic timers are throttled.
   - Upon receiving a change hint, `RevisionSession` fetches `/state`, performs a detached three-way merge against the last acknowledged disk snapshot while preserving comments, suggestion anchors, selection, and `cleanBaseline` block-separator parity, and applies non-overlapping updates seamlessly.

2. **Browser edit to disk and next agent read**:
   - Browser edits save via `/reconcile`, which atomically updates the bound file (`savedText`, `destinationVersion`) and persists the review record.
   - When an agent calls `roughdraft comparison "FULL_URL" --read --json` (`GET /api/comparisons/:id`) or reopens with `roughdraft edit` (`POST /api/comparisons/document`) on an actively bound document (`autosave !== "none"`, no pending save/publication, and server prose matching `savedText`), the server runs headless RFM adoption (`adoptReviewDisk` in `@roughdraft/rfm`) to merge any new disk edits with stored comments, suggestions, decisions, and history before returning the response.
   - If the user has unpersisted browser edits or a complex frontmatter/code encoding that requires the TipTap projection, headless adoption leaves `targetChanged: true` so the open browser reconciles or surfaces any genuine conflict safely without silent overwrites.

3. **Conflicts, detached comments, and outdated suggestions**:
   - Editing an unrelated paragraph preserves anchored inline comments (`{#c1}`), attributed suggestions (`{#s1}`), and editor selection.
   - Editing across an anchored comment detaches it into `reviewComments` (`scope: "document"`, `originalQuote`, `detachedReason`) and YAML endmatter so feedback is never silently lost.
   - Editing across an attributed pending suggestion moves it to `outdatedSuggestions` with attribution preserved.
   - Simultaneous edits to the same passage open `RevisionConflictBanner` with side-by-side comparison and lossless recovery checkpoints instead of silently clobbering either writer.

## Container Proxy Boundary (Expected `HTTP 403`)

On deployments behind Caddy (such as `shapiroserver2` for Yente), requests from the container bridge subnet (`172.18.0.1`) are intentionally limited to:

- `GET /api/status`
- `POST /api/comparisons`
- `POST /api/comparisons/document`
- `GET ^/api/comparisons/[uuid]$`

Browser synchronization endpoints such as `/api/comparisons/:id/state` and `/api/comparisons/:id/reconcile` return `HTTP 403` to containers by design. That `403` is expected workspace isolation—Yente and similar agents must never call `/state` or `/reconcile`.

## Yente Agent Workflow

1. **Open or bind the workspace Markdown file**:
   ```bash
   roughdraft edit /workspace/agent/roughdraft/draft.md \
     --autosave /workspace/agent/roughdraft/draft.md \
     --json
   ```
   Share the returned `url` unchanged with the human reviewer.

2. **Edit the file directly on disk**:
   Write updates directly to `/workspace/agent/roughdraft/draft.md` (prefer writing a temporary sibling file and atomically renaming it into place). Open browsers update automatically; no reopen, reload, or new review link is needed.

3. **Read converged human text, comments, and suggestions**:
   ```bash
   roughdraft comparison "FULL_REVIEW_URL" --read --json
   ```
   Read `comparison.savedText` / `comparison.draft.cleanMarkdown` (or the bound file on disk), `comparison.reviewComments`, `comparison.outdatedSuggestions`, and `comparison.draft.markdown`.
   - When `targetChanged: false`, disk and review are converged.
   - If `targetChanged: true` persists (for instance while an unpersisted browser conflict is open), wait for the human to resolve the conflict banner in the browser rather than forcing blind overwrites.

## Rollout Notes

1. Merge and release through [the release command](release.md) (`scripts/release`) across all configured installations (`garageserver`, Glowfer, and Yente on `shapiroserver2`). A merge to `main` alone does not update running containers or host installs.
2. **Operational note for `shapiroserver2` (`comments.mjs`)**: The external comment poller (`shapiroserver2/srv/roughdraft/comments.mjs`, line 44) compares `cleanRoughdraftMarkdown(draft.markdown)` directly against `draft.cleanMarkdown`. When an editor session retains original disk block-separator spelling (such as `# Heading\n\n![Image](img.png)` in `savedText` / `draft.cleanMarkdown` while serialized `draft.markdown` uses `\n`), `savedText === draft.cleanMarkdown` remains exact even when `cleanRoughdraftMarkdown(draft.markdown)` differs by that separator; updating that check to compare `draft.cleanMarkdown` against `savedText` (or normalize block spacing) avoids false dirty flags in the poller.
