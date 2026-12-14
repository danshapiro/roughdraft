# Roughdraft
A local-first markdown editor and viewer for working with AI.

{==Open one markdown file on your machine. Review it, comment on it, and suggest edits.==}{>>What does this mean?<<}{id="c3" by="user" at="2026-04-30T20:18:51.163Z"}{>>It means Roughdraft works with a normal local Markdown file: you open one .md file from your computer, read it in the app, leave inline comments, and propose edits that are saved back into the Markdown using CriticMarkup.<<}{id="c4" by="AI" at="2026-04-30T20:19:39.000Z" re="c3"}{>>cjool<<}{id="c5" by="user" at="2026-05-07T20:38:25.621Z" re="c4"}

Paste this into your coding agent:

```text
Install Roughdraft for me using `npm i -g roughdraft`, then read https://roughdraft.md/setup.md and set yourself up to use it.
```

Or install and open a file yourself:

```bash
npm i -g roughdraft
roughdraft edit /absolute/path/to/file.md
```
## What is this?
Roughdraft is a local-first markdown editor and viewer that runs on your computer.

Its job is to make markdown files easy to open, read, edit, review, and discuss with your AI agent without moving them into a proprietary format or a hosted app.

Roughdraft edits one Markdown document at a time, with optional comments, suggestions, and a comparison reference.
## How it works
- **Local-first markdown editor** — Open normal `.md` files from your machine and edit them directly
  
- **Works with your AI agent** — Tell your local agent to open a file in Roughdraft on your computer, then keep collaborating from there
  
- **Comments & suggested changes** — Review inline without adding annotations to the Markdown file
  
- **Markdown files on disk** — Everything stays as regular markdown files you can also edit in VS Code, Vim, Cursor, or anywhere else
  
- **No cloud, no account, no telemetry** — Runs entirely on your machine
  
## Open the editor

```bash
roughdraft edit ./draft.md
roughdraft edit ./new-note.md  # create this file if it does not exist
roughdraft edit ./draft.md --autosave none  # not saved to a file
```

Roughdraft starts its local server if needed, checks that the complete review link reaches the saved review, prints it, and returns immediately. Use `--no-open` on a headless machine. Tell your agent in chat when you are ready for it to read your feedback.

New documents require a filename. **New document** asks for it before creating an empty file and opening the editor; edits then autosave to that file. An existing file is never replaced by this action. The CLI also requires a filename. An existing review whose file was deleted keeps its recovery options instead of silently creating an empty replacement.

- **Read** prevents accidental document edits. **Edit** puts your typing in the document. **Suggest** records proposed wording, formatting, paragraph and list edits for review. The selected mode survives refresh. **Keep** adds a suggestion to the document; **Revert** discards it.
- Right-click text for your browser’s spelling suggestions and clipboard actions. Select text to comment or review changes. Use **Suggest** to propose edits.
- **Paste Markdown** inserts formatted text at the cursor or replaces your selection. In the formatted editor, use the toolbar (under **More** on smaller screens), **Ctrl+Alt+V** on Windows or Linux, or **Cmd+Option+V** on Mac. If the browser blocks clipboard access, paste into the field and choose **Insert**.
- Pending green text is editable in **Edit** and **Suggest**. Typing there revises the proposal without accepting it. **Keep** uses your revised wording; **Revert** restores the original. Pending wording is saved in the review and stays out of the file until accepted.
- YAML frontmatter appears in a distinct text block at the top of the formatted document. Click its fields to edit, suggest or comment using the same controls as the rest of the document. Undo, History, autosave and outcome previews include those fields. YAML punctuation stays literal, and temporary incomplete values are allowed while you type. Use Markdown source to change its opening or closing fence.
- The **Changes** dropdown also offers **Original** and **Final**. These are read-only previews of the complete outcomes, including YAML fields, earlier decisions and pending suggestions. Switching views never changes your decisions or writes the preview to a file. Copy exports the visible preview while you are in a preview; Download always asks which version you want.
- The file named by `edit`, `propose` or `review` is the default autosave destination. An agent can choose another destination or explicitly choose `none`. **Not saved to a file** means work is preserved in the review without changing a Markdown file. **Review details** shows the source paths and destination; saving failures remain visible. The document follows changes made on disk or in another saved review. Independent edits are combined automatically; overlapping edits show the recovery actions below.
- **Download Markdown** asks whether to download with all revisions accepted or download the file as it currently exists on disk. This choice is independent of the selected preview. The first option produces clean Markdown; the second preserves the actual file bytes, including any markup already in that file. A review with no selected source or destination cannot download a disk file. In **Changes**, **Copy Markdown** uses the clean working text without pending suggestions or comments. The **Markdown** icon opens the full document source, including inline review markup. Source is editable in Edit; Read, Suggest and outcome previews keep it read-only. Toggle the icon again to return to the formatted document.
- **Undo** and **Redo** cover document edits and Keep/Revert choices while the editor stays open, including after a save. **History** (inside **More** on smaller screens) lets you inspect and reopen decisions after refreshing. Reopening scrolls to the restored passage. Related overlapping changes are reviewed together. Reopening preserves unrelated later edits; a passage rewritten after its decision cannot be reopened over that newer text. Earlier suggestions may be unavailable in outcome previews after a passage is rewritten. Comment history is separate. Document edits save as you type. Unfinished comment drafts are preserved; Save or Ctrl/Cmd+Enter publishes the comment. Cancel keeps the previously saved comment.

## Keyboard shortcuts

These follow [Google Docs keyboard shortcuts](https://support.google.com/docs/answer/179738?hl=en). Use the first column of keys on Windows, Linux and ChromeOS. Formatting and document navigation work in the formatted editor. Markdown source keeps its own text editing keys. Your browser or operating system may reserve some shortcuts.

| Action | Windows, Linux and ChromeOS | Mac |
| --- | --- | --- |
| Edit, Suggest, Read | Ctrl+Alt+Shift+Z, X, C | ⌘+Option+Shift+Z, X, C |
| Undo, redo | Ctrl+Z, Ctrl+Shift+Z | ⌘+Z, ⌘+Shift+Z |
| Save now | Ctrl+S | ⌘+S |
| Cut, copy, paste | Ctrl+X, C, V | ⌘+X, C, V |
| Paste plain text | Ctrl+Shift+V | ⌘+Shift+V |
| Bold, italic | Ctrl+B, I | ⌘+B, I |
| Strikethrough | Alt+Shift+5 | ⌘+Shift+X |
| Clear text formatting, keeping links and feedback | Ctrl+\ (also Ctrl+Space outside ChromeOS) | ⌘+\ |
| Normal text, headings 1 through 6 | Ctrl+Alt+0 through 6 | ⌘+Option+0 through 6 |
| Numbered list, bullets, checklist | Ctrl+Shift+7, 8, 9 | ⌘+Shift+7, 8, 9 |
| Indent or outdent a list item | Ctrl+], Ctrl+[ | ⌘+], ⌘+[ |
| Insert or edit a link | Ctrl+K | ⌘+K |
| Open a link | Alt+Enter | Option+Enter |
| Comment on selected text | Ctrl+Alt+M | ⌘+Option+M |
| Open decision History | Ctrl+Alt+Shift+H | ⌘+Option+Shift+H |
| Context menu | Shift+F10, Ctrl+Shift+X or Ctrl+Shift+\ | Shift+F10 or ⌘+Shift+\ |

On a focused comment, press **J** for next, **K** for previous, **R** to reply or **U** to return to the document. These letters type normally in a reply. Google’s **E** resolves a comment. Roughdraft has no Resolve action, so **E** never deletes a thread.

For two-key sequences, **hold Ctrl+Alt** (Mac **Control+⌘**) while pressing both keys in order. For example, press N then C for the next comment.

1. Press **N** for next or **P** for previous, then **C** for a comment, **U** for a suggestion, **R** for an edit, **H** for a heading, **1–6** for a heading level, **L** for a link, **F** for an endnote reference, **G** for an image, **O** for a list or **I** for an item in the current list. Suggestions and comparison edits share one navigation order. Outside macOS, Ctrl+Alt+K and Ctrl+Alt+J also move to the next and previous change.
2. Press **E** then **C** to enter the current comment or **E** then **F** to follow an endnote reference. Press **O** then **U** to review changes.
3. Add **Shift** to the held keys for list selection and tables. Press **E** then **I** to select the current item or **O** to select its list. Press **N** or **P** then **T** for the next or previous table.
4. Still holding Shift and the navigation keys, press **T** then **S/D** for the start/end of the table, **J/L** for the start/end of a row, **I/K** for the start/end of a column, **B/V** for the next/previous column, **M/G** for the next/previous row or **E** to exit the table.

**Roughdraft exceptions.** Markdown supports list nesting instead of arbitrary paragraph indentation. Google’s guide omits the ChromeOS checklist binding, so Roughdraft uses the Windows keys. History shows reviewed decisions. Comments stay beside the text and have no separate discussion window. Save respects the review’s autosave destination, including “none.”

Google lists no equivalent for Roughdraft’s individual Keep and Revert actions. Use **Ctrl+Alt+A/R** (Mac **⌘+Option+A/R**) on the current change. In a comment draft, **Ctrl+Enter** (Mac **⌘+Enter**) publishes it. Inline code uses **Ctrl+E** and blockquote uses **Ctrl+Shift+B** (use ⌘ instead of Ctrl on Mac). Use the on-screen controls for Markdown source, Original and Final previews, bulk decisions, reopening a decision, Markdown copy and download, sending feedback and file conflicts.

## When the document changes elsewhere

An agent's file edits and another tab's saved feedback appear in the open review without refreshing. Your selection, reading position and unfinished typing stay in place. Saved comments remain available when their quoted passage changes; a suggestion that no longer fits stays as feedback for the agent. A direct `edit FILE --autosave none` can follow the source without writing to it. Comparisons keep their original version references.

For `edit FILE --autosave none`, `comparison "FULL_REVIEW_URL" --read --json` reports `targetChanged` and `liveSourceChanged` when the source has changed since the saved review. The returned draft is the saved feedback; read the current source file too before making further edits. If Roughdraft cannot reliably detect outside replacements of a shared file, it pauses file saving and preserves your draft in recovery. You can keep editing, retry, or save a separate copy.

Files can also stay at their original location when the editor runs in a container. An installation can connect to a small service on the machine holding the originals, with permission for selected files or folders. It follows outside replacements at the original path and saves there without copying the files into the container. A disconnected source pauses file saving while retaining your draft and feedback. Reconnection checks the current file before saving resumes. Allowing one file does not allow access to its neighbors.

Installation configuration is described in [Original-file source service](docs/source-file-service.md). Ordinary local files need no service or additional setup. Source connections support unified editing, proposals, copies, new files and direct relative assets; older file-writing APIs and site-configuration asset lookup through a source are refused explicitly. Existing review links and feedback remain in the editor's review store. As with ordinary file editing, another program can race the final version check and replacement; this is not simultaneous character-by-character collaboration.

If both sides changed the same passage or review item, saving pauses while you keep editing. **Compare changes** shows your version and the latest version before you choose:

1. **Discard my changes** uses the latest version of the overlapping parts. Unrelated edits and feedback from both sides stay.
2. **Overwrite with my changes** uses your version of the overlapping parts after confirmation. Unrelated incoming work stays.
3. **Save separately** opens a path dialog for a new Markdown file and its complete Roughdraft review. The suggested file is in the current folder when possible. After saving, the popup shows the actual saved path and a link to the new review. The Markdown file contains clean working text; comments, pending suggestions and History remain in the new review.

These actions use the working draft even while **Original** or **Final** is displayed. Save separately is also available when the file is unavailable, an outside update cannot be applied safely, or a previous save's result cannot be recovered. Changing the copy's folder can affect relative links; the dialog explains the affected links before saving. Paths refer to the server running Roughdraft, with a named Documents folder on installations that restrict file access.

Save separately also preserves unfinished comment and reply drafts. Open **Recovery copies** in Review details to inspect them or restore them to their editors. Changed comment passages stay in the recovery copy for inspection.

**Review update** stays in the header when an update needs attention, including near the end of a long document. It opens the waiting update and its recovery actions in any document view.

If your autosave file was deleted, **Recreate file** asks you to confirm its exact path before creating it from the working draft. Your review feedback stays intact. If a file appears there first, Roughdraft stops without replacing it. Reviews with autosave `none` do not offer this action.

Recovery copies also offers work left by quiet browser tabs. Inspect it, then choose **Restore browser work** to bring its document and unfinished feedback into the editor. Your current unsaved work is preserved first. **Dismiss this copy** asks for confirmation and removes only that browser recovery copy; it does not change the open review or saved file. If a publication did not finish, **Recover** restores the saved review without repeating the file write.

While a connection is unavailable, your work stays in the open tab as Roughdraft reconnects. An uncertain save is checked before retrying so it cannot create duplicate suggestions or files. A mounted file that cannot expose outside changes shows that limitation explicitly.

## Review file changes

A comparison shows inline highlights and **Keep**/**Revert** cards in the same editor. **Keep** chooses the revised wording for that passage; **Revert** chooses the original wording. The agent selects the save destination, so reading, commenting, suggesting, editing, and decisions need no file-selection step. With `--autosave none`, all of that stays in the saved review and neither input file changes.

For a proposal, opening the review leaves the original file untouched; Keep and direct edits save the accepted text to the target. For changes already made, Keep retains the current text and Revert saves the restored passage. Comparing two files defaults to **Not saved to a file**, because neither input is implicitly selected for writing.

Nearby wording changes within a paragraph share one **Keep**/**Revert** card when only a short unchanged phrase separates them. Clearly separated edits, code and separate paragraphs remain separate. Existing decisions and comment anchors stay attached to their passages.

| What you want to review | Command |
| --- | --- |
| A proposed update | `roughdraft propose AGENTS.md --after AGENTS.proposed.md --title "Review the agent working instructions" --autosave AGENTS.md` |
| Changes already made | `roughdraft review AGENTS.md --before AGENTS.before.md --title "Review the updated agent instructions" --autosave AGENTS.md` |
| Any two versions, without writing either | `roughdraft compare BEFORE.md AFTER.md --title "Compare the product page revisions" --before-label Original --after-label Revised --autosave none` |

Use `roughdraft snapshot AGENTS.md --out AGENTS.before.md` before making changes you plan to review. A snapshot preserves the exact bytes and won't overwrite an existing snapshot. A new autosave output starts from the revised version; use `--autosave-base old` to start from the original. Existing unrelated output files are never replaced implicitly.

Agents should always provide a title understandable to someone new to the project and an explicit `--autosave PATH` or `--autosave none`. Keep the review request in chat. Friendly version labels appear in the header; full paths are available on hover and through keyboard-accessible **Review details**.

An agent can also provide `--copy-directory PATH` to suggest a folder for Save separately. The path is a folder on the selected server, either an absolute local path or a logical path inside a restricted installation's Documents folder. The server validates it; the user does not need to configure a recovery folder.

Keep the complete returned URL unchanged. When the user returns to chat, read the current saved review with `roughdraft comparison "FULL_REVIEW_URL" --read --json`. The URL selects both the review and the server that owns it, even from another checkout. Bare IDs remain available for local workflows. This returns `comparison.read` with the complete review, including its latest `draft`, `reviewComments`, decisions, save destination, and current file state. Preserved copies are included in `recoveredReviews`. It opens no browser, waits for no button, and freezes no snapshot. Reread the destination before any separately authorized changes; reading feedback does not imply approval to apply suggestions.

Integrations that need a button can explicitly pass `--watch`. Those reviews show **Send feedback**, which freezes a snapshot and returns `comparison.completed` with `comparison.feedback`. Sending does not itself write a Markdown file. Use `--timeout SECONDS` to change the 30-minute wait; a timeout is not approval. `roughdraft comparison "FULL_REVIEW_URL" --watch` reopens the original review for this button flow. Older saved waiting sessions retain their button.

Older comparison links still open their saved review. The old `open`, standalone `watch`, and Done Reviewing workflow has been removed. Use `edit FILE` and retrieve feedback with `comparison "FULL_REVIEW_URL" --read --json`. MCP helpers still support reading and editing inline CriticMarkup; saved review feedback is retrieved through the comparison command.

## Open a review on an existing server

Use `--server` when a preview or integration has already started the server:

```bash
roughdraft edit ./draft.md --server https://your-preview-server/ --title "Review the customer welcome guide" --autosave none --json
roughdraft comparison "https://your-preview-server/?comparison=REVIEW_ID" --read --json
```

`--server` uses that exact existing server or reports an error. It never starts another server or chooses a different port. The server must support file reviews and have access to the supplied paths. Connecting does not give the CLI ownership of that server.

`--port` remains a preferred port for automatic local startup. It can choose another port when the requested one belongs to another checkout; use `--server` to select an existing destination exactly.

Roughdraft checks the saved review and the application route through the final browser address before reporting a successful link. `ROUGHDRAFT_PUBLIC_URL` can name a public alias, but that address must reach the same review server. If creation succeeds and the public check fails, the error retains the created review ID and actual server so it can be recovered without creating another review.

## Local development

Use `--server URL` for an existing server that has access to the document paths.
Installation wrappers translate workspace paths where needed. The old workflow
that kept a CLI running to mirror a remote file has been removed. Follow the
installation's deployment instructions for its file access and proxy settings.

```bash
./scripts/setup.sh
./scripts/run.sh
```

`./scripts/setup.sh` installs workspace dependencies and builds the app and server. `./scripts/run.sh` serves the built app at `http://localhost:7373`.

The two scripts coordinate through a lock file, so it's safe to start `./scripts/run.sh` while `./scripts/setup.sh` is still in progress. `run` will wait for setup to finish, or trigger setup itself if nothing has been built yet.

If you prefer package scripts, the same commands are available as `pnpm setup` and `pnpm start`.

Running `pnpm setup` also installs a per-worktree dev CLI wrapper into `~/.local/bin` by default, using the current worktree directory name. For example, this checkout might install `roughdraft-dev-lyon-v2`, which points at this worktree's local code while leaving the published global `roughdraft` command untouched.

Each dev wrapper keeps its own server state under `~/.roughdraft/dev/<wrapper-name>` by default, so opening a file from one worktree will not accidentally reuse a backend started from another worktree. `roughdraft-dev-<worktree> edit FILE.md` can start its own background server as needed; you do not need to run `pnpm dev` first just to open files in Roughdraft.

You can refresh that wrapper manually with:

```bash
pnpm dev:install-cli
pnpm dev:install-cli --name api-redesign
```

To review changes to Roughdraft itself, run:

```bash
pnpm preview
```

This builds the updated app and maintains one shared durable preview server across documents (`roughdraft-preview` by default), opening the real README in the unified editor with feedback saved in the shared server review store. Opening a different document reuses the already-running preview server with no restart; rebuilding upgrades that shared server in place while keeping existing reviews, comments, and immutable document snapshots intact and pruning older unused releases automatically. Pass `--fresh` to open a brand-new comparison record for the same document, or `--slot <name>` only when an isolated parallel preview server is genuinely needed. Run it again with the same inputs to reopen the existing review.

Choose another document or a more specific title when useful:

```bash
pnpm preview --document ./README.md --title "Review Roughdraft editing and review links"
pnpm preview --document ./docs/spec/fixtures/editing-review.md --slot feature-x
pnpm --silent preview --json
```

The preview command uses the installed `devservers` helper and preserves the shared runtime, release history (bounded), immutable document snapshots, linked Markdown, and referenced local assets outside the task worktree. Unsupported absolute local links or images above a document’s folder are reported before a preview starts. Return its URL unchanged. For agents, `pnpm --silent preview --json` also supplies a `readCommand` argument array; retain and execute it to retrieve feedback through the shared runtime and its connection settings. The full URL remains the review handle. Production installation rollouts remain separate.

When editing files in a Hugo checkout, Roughdraft resolves site-root image paths using the nearest `hugo.toml` or `hugo.json`, its `baseURL` path and its `staticDir` (normally `static`). For example, a site published under `/blog/` can load `/blog/images/chart.png` from `static/images/chart.png`. Document-relative images still resolve beside their Markdown file. The saved Markdown keeps its original image paths; images outside an installation's allowed folders stay unavailable.

Quality checks:

```bash
pnpm lint
pnpm test
pnpm check
```

`pnpm check` is the same command the pull request workflow runs before merge.
## Releasing Dan’s fork

Start independent work from a fresh fetch of `danshapiro/roughdraft` on
`origin/main`. Keep `upstream` for deliberate imports from Lex-Inc.

Run `scripts/release --dry-run` on garageserver to see each installed editor
and backend. The [release command](docs/release.md) covers garageserver,
every registered Glowfer bot and Yente on shapiroserver2. Repeat the same
command after an interruption to recheck healthy editors and finish the rest.

## Publishing
Roughdraft publishes from `main` when the root `package.json` version is newer than the current npm `latest` version.

Release flow:

1. Bump the root `package.json` version in a pull request.
  
2. Merge the pull request to `main`.
  
3. The `Publish to npm` GitHub Actions workflow runs `pnpm check`, publishes the package if that exact version is not already on npm and is newer than `latest`, then creates a `v<version>` git tag.
  

The workflow uses npm trusted publishing, so npm must be configured with this trusted publisher:

```text
Owner: Lex-Inc
Repository: roughdraft
Workflow filename: publish.yml
```

No `NPM_TOKEN` secret is required.
## Files on disk
```
my-essay/
  draft-1.md            # A normal markdown file on disk
  draft-2.md            # Another file you can open separately
```

Roughdraft reads and writes the selected Markdown file directly. It keeps comments, suggestions, and review progress in its server state under `comparisons/` (by default `~/.roughdraft/comparisons/`), so they reopen with the review without adding files to your project.
## Agent setup
If you want your local agent to remember the Roughdraft workflow, ask it to read the live setup prompt:

```text
Install Roughdraft for me using `npm i -g roughdraft`, then read https://roughdraft.md/setup.md and set yourself up to use it.
```

Use `roughdraft help`, `roughdraft help agent`, or `roughdraft help criticmarkup` if you need a local refresher.
## CLI reference
```text
roughdraft [flags] <command> [args]
roughdraft <path>
```

Commands:

```text
edit <path>        Open or create a named file; return the review URL and ID
review <path>      Review edits against --before SNAPSHOT
propose <path>     Review proposed text from --after PROPOSED
compare <a> <b>    Compare two versions
comparison <url|id> Reopen a review; --read --json retrieves feedback
snapshot <path>    Copy exact file bytes to --out before making edits
start              Start or reuse the background server
status             Show server status
stop               Stop the managed background server
mcp                Start the experimental stdio MCP server
doctor [path]      Diagnose setup or validate Markdown
help agent         Print the agent setup prompt
help criticmarkup  Show CriticMarkup examples
agent-setup        Print the agent setup prompt
criticmarkup       Show CriticMarkup examples
```

Global flags:

```text
-h, --help         Show help
--version          Print version
--json             Print JSON for supported commands
--no-color         Disable color
```

Useful command flags:

```text
roughdraft edit <path> --no-open --json
roughdraft edit <path> --autosave none
roughdraft comparison "FULL_REVIEW_URL" --read --json
roughdraft comparison "FULL_REVIEW_URL" --watch
roughdraft start --port <port>
roughdraft status --json
roughdraft stop --all
roughdraft doctor --json
roughdraft doctor ./draft.md
roughdraft doctor ./draft.md --json
```

Usage errors return exit code `2`. Runtime failures return exit code `1`. `roughdraft status --json` returns exit code `0` even when the JSON says `"running": false`.

Supported environment variables:

```text
ROUGHDRAFT_PORT
  Preferred server port.

PORT
  Legacy preferred server port. Used only when ROUGHDRAFT_PORT is unset.

ROUGHDRAFT_NO_OPEN=1
  Disable browser/app opening.

ROUGHDRAFT_STATE_FILE
  Exact path to the server state JSON file.

ROUGHDRAFT_STATE_DIR
  Directory containing server.json.
```

Development-only environment variables:

```text
ROUGHDRAFT_DEV_FRONTEND_STATE_FILE
ROUGHDRAFT_DEV_BIN_DIR
ROUGHDRAFT_DEV_STATE_BASE_DIR
ROUGHDRAFT_DEV_WRAPPER_NAME
ROUGHDRAFT_DEV_WRAPPER_PATH
ROUGHDRAFT_DEV_WRAPPER_REPO_ROOT
```
## Markdown format

Roughdraft uses **CommonMark with GitHub Flavored Markdown (GFM)** extensions (tables, task lists, strikethrough, fenced code blocks, and autolinks), plus **YAML frontmatter** (`---`), **endnotes** (`[^name]` references with `[^name]: definition`), and **Roughdraft Flavored Markdown (CriticMarkup)** for inline review annotations. Always put a blank line between prose paragraphs—a single newline stays inside the same paragraph (use two trailing spaces or a trailing `\` only for an explicit line break inside a paragraph).

## Roughdraft-flavored CriticMarkup
Roughdraft uses [CriticMarkup](https://criticmarkup.com) as the readable review layer inside normal Markdown files. It supports the standard markers for comments, highlights, insertions, deletions, and substitutions:

The canonical Roughdraft Flavored Markdown spec is published at [roughdraft.md/spec/roughdraft-flavored-markdown.md](https://roughdraft.md/spec/roughdraft-flavored-markdown.md). The review-index JSON Schema is published at [roughdraft.md/spec/roughdraft-flavored-markdown.schema.json](https://roughdraft.md/spec/roughdraft-flavored-markdown.schema.json).

```markdown
This is {--deleted--} text.
This is {++inserted++} text.
This is {~~old~>new~~} substituted text.
This is {>>a comment<<} in the margin.
This is {==highlighted==} text.
```

Roughdraft extends those markers with compact id references so review state can round-trip through the file. Root comments and suggestions keep an inline anchor such as `{#c1}` or `{#s1}`, while metadata lives in final YAML endmatter:

```markdown
Please revisit {==this sentence==}{>>Needs a source<<}{id="c1" by="user" at="2026-06-14T06:38:34.897Z"}{>><<}{id="c6" by="user" at="2026-06-14T06:48:16.819Z" re="c1"}. --- comments: c1: by: user at: "2026-04-28T12:00:00.000Z"
```

Supported attributes:

- `id` is the compact inline reference after the comment or suggested change.
  
- `by` records the reviewer or agent that created it.
  
- `at` records an ISO timestamp.
  
- `re` links a reply to another comment or suggestion id.
  

Replies are stored in endmatter with a `body` and `re` pointer:

```markdown
Please revisit {==this sentence==}{>>Needs a source<<}{id="c1" by="user" at="2026-06-14T06:38:34.897Z"}{>><<}{id="c6" by="user" at="2026-06-14T06:48:16.819Z" re="c1"}. --- comments: c1: by: user at: "2026-04-28T12:00:00.000Z" c2: body: I can add one from the intro. by: AI at: "2026-04-28T12:05:00.000Z" re: c1
```

Suggested changes can also carry ids and discussion:

```markdown
Add {++one concrete example++}{#s1}.
Remove {--vague phrasing--}{#s2}.
Use {~~rough~>specific~~}{#s3} wording.

---
suggestions:
  s1:
    by: AI
    at: "2026-04-28T12:10:00.000Z"
  s2:
    by: user
    at: "2026-04-28T12:13:00.000Z"
  s3:
    by: AI
    at: "2026-04-28T12:14:00.000Z"
```

Older inline metadata such as `{id="c1" by="user" at="..."}` and legacy `{@id:c1; by:user; at:...@}` blocks are still accepted for compatibility.

CriticMarkup inside inline code and fenced code blocks is treated as literal example text, not live review feedback:

````markdown
Inline code stays literal: `{==not a comment==}`.

```text
{++not a suggestion++}
```
````

This matters because the main workflow is often:

- The AI writes a doc
  
- The user opens it in Roughdraft
  
- The user leaves comments and suggested changes
  
- The AI reads those comments and responds in the same markdown file
  
## Try the demo
Don't want to install anything? Try the [live demo](https://roughdraft.md) — it runs entirely in your browser using local storage.
## License
MIT

* * *

Built by [Nathan Baschez](https://twitter.com/nbashaw)
