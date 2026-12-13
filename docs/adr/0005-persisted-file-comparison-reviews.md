# 0005: Persisted File Comparison Reviews

## Context

Reviewing two versions of a Markdown file needs a stable before version, an after version, and decisions that do not rewrite the active file while the user is reviewing. A proposed edit, an edit already made, and a comparison with no destination have different write semantics. The review also needs to survive server restarts.

## Decision

File comparisons use separate, persisted JSON review records. Each record holds frozen source snapshots, exact-source change blocks, choices, comments, an optional explicit destination, and a durable completion result. These records live in `ROUGHDRAFT_COMPARISONS_DIR`, defaulting to `~/.roughdraft/comparisons`, separately from the CLI process state file.

Ordinary Markdown editing and CriticMarkup reviews keep their existing representation. This is a focused extension to ADR 0002 and ADR 0004: comparison choices and comments belong to the comparison record because saving them into the destination would itself change the file under review. The process state file retains only its existing process-management role.

Proposals write accepted blocks only after the explicit final apply action. Already-applied reviews write selected reversions only after the explicit final revert action. Comparisons without destinations never write source files. Ending a review without applying records completion without writing a Markdown file.

The server constructs output from the exact source blocks, preserving line endings and the absence of a final newline. It checks the destination version before writing. If the destination changed, the write is blocked; only an explicit refresh replaces the relevant snapshot and carries forward decisions for unchanged blocks. A comparison can become a new proposal only after the user names a destination matching the frozen before version.

The comparison route reuses the native rendered editor and suggestion rail through a controlled, read-only adapter. It builds display documents at complete Markdown block boundaries, explicitly linking source changes when one rendered block contains several. Display choices map back to persisted source IDs; rich-text serialization never participates in a destination write. Native comments and replies live in the review record. Refresh preserves historical feedback even when its source anchor disappears, presenting detached threads as document feedback. Resolved changes show their selected content; showing reviewed changes restores the original highlights and controls.

Within a source group, rendered nodes are aligned so unchanged blocks and inline text appear once. Word-level differences and formatting/attribute changes receive native marks; structural changes receive block highlights. This display refinement does not split or reset persisted source decisions. A sticky header keeps mode, navigation, save/conflict status and the explicit final action available while scrolling; it uses the same write guards as the rest of the review.

## Consequences

Comparison records must be preserved along with other application data. They contain source text and review comments, so their filesystem access follows the application's local-file trust model. They are not a global document index, collaboration service, or version-control database.

Agents can consume the complete record through the comparison API or CLI JSON output, including whether a file was actually written. CLI waiting polls durable completion rather than relying on an in-memory event. A timeout never implies approval. Source preparation, commits, skill installation, and deployments remain explicit operations outside the comparison review.

## Single editor amendment

File editing and comparisons use the same rendered editor. A comparison begins with no selected file. Reading, commenting and suggesting are available immediately. Editing and a first Keep/Revert decision require a file: the old input, the new input, or a new file seeded from one of them. Keep selects New for one passage; Revert selects Old. A no-op decision persists in the review without rewriting the selected file.

Direct edits and text-changing decisions autosave to the selected file after a version check. Save As requires inspection and explicit replacement of existing files, switches the active file, and retains the in-session undo history. Undo and redo write to the current file. A write conflict preserves the working text and pauses writes. Comments, pending suggestions, recovery text and review decisions live in the server's `comparisons/` sidecar; no adjacent metadata files are needed. Copy and Download exclude pending suggestions and comments. Comment history is separate from document history.

Send feedback freezes the current text, reference, comments and saved status. It does not authorize an agent to write. Existing comparison links and the original inline CriticMarkup editor remain supported.

## Agent review workflow amendment

This amendment supersedes the initial file chooser, Save As, and mandatory Send feedback behavior in the single editor amendment above. Legacy comparison and inline CriticMarkup links retain their existing behavior.

The invoking agent supplies a title understandable outside the project, friendly version labels, and an explicit autosave path or `none`. The review request stays in the agent conversation. Actual source paths remain separate from labels, are available on hover and in keyboard-accessible file details, and determine relative-link resolution. The compact header uses a quiet saved icon, an Edit/Suggest dropdown and an icon Markdown toggle. Errors and conflicts remain visible.

Creation binds the selected destination using existing version guards. It can be an input or a new output seeded from Old or New (default New). An existing unrelated output cannot be overwritten implicitly. Comparisons without an explicit choice default to `none` for compatibility; direct `edit FILE` defaults to that explicit file. With `none`, document edits and decisions remain available and persist in the sidecar without file writes or destination prompts. The normal UI has no Save As or destination chooser. Existing guarded save/fork APIs remain available to integrations.

New unified reviews default to `handoff: chat`. Edits, comment drafts, suggestions and decisions persist continuously. The CLI returns the URL and ID immediately. `comparison ID --read --json` reads the latest stored review without launching a browser, freezing a snapshot or completing a review. Returning to chat is the normal handoff. An explicitly requested `--watch` uses `handoff: button` and the existing Send feedback snapshot. Old persisted records missing handoff normalize to button so an already-waiting integration still works. Changing handoff on an existing review is an explicit revision-guarded operation.

Review-only persistence and file autosave are distinct. Source conflicts pause file writes while preserving the draft; concurrent review revisions never silently overwrite another browser's feedback. Preserve this review creates a durable detached review with comments, suggestions and decisions, without a Markdown file. Reading the original review includes all recovered descendants as a flat `recoveredReviews` list. An identical already-saved sync snapshot is acknowledged rather than misreported as a second browser conflict. Small pending sync requests may finish when the tab closes; browser recovery remains necessary for large drafts or a network failure. Reading feedback never implies authorization to apply suggestions or deploy source.

## Verified review link amendment

A review ID is scoped to its server's persisted review store. The complete review URL is the agent handoff handle: read, reopen and explicit watch can derive the original server and ID from that URL without discovering or starting another server. Bare IDs remain supported for existing local workflows.

Before emitting a successful browser link, the CLI verifies the saved review through the final public address, confirms its association with the selected app instance, and checks the application route. Different development frontend/API origins are allowed when they reach the same app. An invalid public alias or an unreachable document is a failed handoff even if the app is otherwise healthy.

Creation and public verification have separate failure outcomes. If the review was created but its browser link could not be verified, retain it and return a non-success result with its ID and actual server for recovery. Do not publish a success event, automatically create a duplicate, discard the review, or silently change the intended destination.

## Complete review workflow amendment

The unified editor separates interaction (Read, Edit, Suggest) from outcome view (Changes, Original, Final). Browser preferences are scoped to a review and survive refresh. Outcome views run the same decision algorithm as bulk actions in detached editor state; they never dispatch to the live editor or save queue. They include prior review decisions when the passage is still safely restorable. YAML fields form one reviewable metadata change with durable decisions and reopening. Body and metadata choices share the same bulk/preview outcome. Relative assets in an outcome use the corresponding input path, with the working path as fallback. Copy and Download export the visible outcome while previewing, and the clean working draft otherwise.

Reviewed decisions persist in the sidecar as guarded before/after passage snapshots, independent of the in-session undo stack. Their positions map through unrelated edits. A newer edit to the affected passage makes reopening unavailable rather than overwriting that edit. Overlapping reference changes and native suggestions decided together share one archive entry, so their restoration remains coherent. Outcome previews identify older decisions that can no longer be replayed safely.

Nearby prose differences share one reference decision when their unchanged gap has at most two words and 24 characters, is no larger than either neighboring edit, and contains no line or sentence boundary. Grouping stays inside a paragraph and stops at code, inline atoms, suggestions, inline comments and earlier decisions. Rendered comparisons apply the same conservative gap policy. Atomic source IDs remain stable: a group's primary ID is its first member, while Keep and reopening persist every member ID. Comments attached to any member appear on the group. Revert restores the complete original fragment, including formatting and link destinations.

Markdown source is a full editing surface in Edit and read-only in Read, Suggest and outcome views. Source edits retain their chosen spelling, update the rendered document, and synchronize YAML and represented comments. Detached feedback remains in the sidecar. Source and rich-text edits share document undo; source-origin metadata restores with its document transaction. Read-only source previews use a separate editor, and external value synchronization never enters editable source history. The formatted read-only document remains focusable so clicking it cannot leave keyboard input on the mode dropdown.

## Live updates and guarded recovery amendment

Unified reviews follow their bound source/destination and saved review through shared directory watchers and bounded notifications. Direct `edit FILE` sessions may explicitly bind a live source with autosave none; comparison input snapshots remain frozen. Notifications and GET requests read committed state without recovering or rewriting unfinished save intents. Process ownership and explicit recovery decide whether an abandoned publication can be finalized; a read cannot decide that a writer crashed.

Independent document and feedback changes merge against a jointly acknowledged base. A true overlap pauses shared writes while preserving typing, comments, suggestions and recovery. Discard my changes and Overwrite with my changes select the incoming or local value of overlapping items only; independent changes on either side survive. Confirmation is guarded by the inspected overlapping values and disk state, so unrelated typing does not repeatedly invalidate it. Saved annotations whose passages move are mapped or retained as detached/outdated feedback, rather than mistaken for unsaved competing work.

This supersedes detached no-file preservation as the main unified recovery action. Save separately explicitly creates an unused Markdown file plus a complete associated review, preserving the original review and destination. It defaults to an unused path in the same folder, keeps relative destinations as written, and shows the returned user-facing path after success. Original/Final views do not change what is saved: it is always the working draft. Lost responses are resolved by operation identity; a late success cannot move newer typing into an older copy. Automatic recovery checkpoints remain review-only, are separate from agent feedback descendants, and follow bounded cleanup without deleting unique unresolved work.

Every new publication records a discoverable intent before file effects and an outcome with its authoritative record update. Committed and rejected outcomes survive request expiry until acknowledged or explicitly pruned under recovery retention. A read-only status lookup cannot prove a delayed request will never execute; a serialized resolve operation fences an unrecorded live request, or recognizes that its expired/prior-process context already prevents execution. Known-pruned/lost results stay indeterminate. This operational journal prevents accidental duplicate saves; it is not an audit archive. Existing version and local-file guards still apply, including with a native-free synchronous process lock where supported.

The server rebases independent changes only within bounded work and verified annotated/clean projection parity. Other cases return a browser merge reservation; the server never renumbers the submitting page's new annotation IDs. Browser merges update every local reference and recovery snapshot before retrying. History positions are mapped and validated against the resulting document before reopening is enabled; uncertainty disables reopening rather than trusting repeated text at an old position.

One multiplexed browser stream carries version hints for supported clients. A visible-tab conditional-request fallback avoids one persistent HTTP/1 connection per tab. Caches, subscriptions, workers, operation results and checkpoints have explicit lifetimes. Incoming editor transactions retain unchanged blocks and local Undo, and never become user suggestions or undo steps. Legacy comparison, inline CriticMarkup and remote-CLI storage contracts remain compatible with their stated capabilities.

## Named files and explicit downloads amendment

This amendment replaces the implicit no-file defaults and unnamed document creation described above. A modern proposal or applied-change review uses its named target as the default autosave destination. Opening the review does not write that existing target. Direct edits and accepted or reverted passages save the resulting working text; comments and pending suggestions remain in the saved review. An explicit `none` destination remains available and is presented as “Not saved to a file.” A pure comparison retains that default because neither input is implicitly a destination.

New documents require a filename before an editor opens. Explicit creation makes an empty Markdown file and binds autosave to that path. It refuses an existing file, a different or disabled autosave destination, and a missing file that still belongs to a saved document review. Existing missing-file recovery remains explicit. Stored older unnamed reviews remain readable; this rule applies to starting new work. A new-file proposal that waits for approval before creating its file is a distinct, currently unsupported workflow.

Download always asks between all revisions accepted and the file as it currently exists on disk, independently of the visible outcome preview. The accepted outcome uses the existing detached outcome engine. Disk download reads exact current bytes from the bound destination or the review's unique source, without saving the review or applying pending changes. A pure comparison with no selected destination does not silently choose one input. A missing or unavailable disk file is an error, never a fallback to draft text. Copy retains its visible-outcome/clean-working-text behavior.

The old inline `open`/standalone file `watch`, Done Reviewing event handoff, window-open channel and CLI remote-file mirror are retired. Named filename shorthand uses the modern editor. Modern comparison read/watch and saved comparison records remain supported, as do CriticMarkup parsing and inline-format helpers. Integrations must retrieve the original full review URL so saved drafts, comments and decisions are available even when nothing was written to a Markdown file. Deployment proxy and wrapper acceptance must test that read from the actual agent network, not only a browser route.

## Amendment: editing pending comparison text

In an old-file proposal, pending inserted or replacement text is part of the
editable review model. Typing within that text revises the proposal and keeps it
pending. The revised wording survives refresh; Keep accepts that wording and
Revert restores the original passage. Removing the whole insertion removes it
from the proposal. Direct edits to surrounding accepted text continue to save
normally, excluding pending proposals. Already-applied changes remain ordinary
editable file text. The saved review records which frozen comparison passages
have entered the editable model so earlier wording does not reappear.

## Amendment: mounted-file observation

An individually mounted file can remain attached to an obsolete filesystem
object after its host replaces the original path. Readable bytes and unchanged
versions inside that mount cannot authorize writing the original file. Unified
autosave pauses and preserves drafts and unfinished feedback in recovery when
replacement observation is unavailable. The server also rejects file-write
requests from older clients, including legacy save and apply routes. A separate
copy may be saved to an observable destination. Observation failure is distinct
from content drift and must not claim that unchanged text changed on disk.

Installations should expose an appropriate containing directory for documents
that must follow replacement. Do not broaden access to a folder containing
credentials merely to make an isolated file writable. This change does not add
a host file-access helper or change the existing live merge algorithm.

## Amendment: original-file source connections

The mounted-file pause above remains the fallback when authoritative access is unavailable. An installation may now configure a private source-host service for arbitrary exact files or directory roots. The helper follows the original pathname, including atomic replacement, without exposing the containing directory of an exact-file grant. The container connects through a mounted socket directory, which survives socket replacement on helper restart. No file mirror or new network listener is introduced.

Review records retain source identity, original path and the initial authorized resolved target. Removing or changing that connection cannot read or write an obsolete local mount, replace the saved draft on reopen, or silently retarget an existing review. Native file access keeps its direct implementation and performance. Source snapshots feed the existing notification, merge and recovery paths; comparison references stay frozen.

Asynchronous publication uses a durable review intent under a short synchronous lock, then source I/O outside that lock, followed by reloading and completing the same operation under the lock. The source retains operation-specific staged identity and publication evidence. Equal current bytes do not establish ownership; a later outside edit is never identified as our publication or overwritten during recovery. Explicit resolution fences an unreceived request through its acceptance deadline. Durable acknowledgments are retried and permit bounded cleanup; unresolved work produces storage pressure instead of silent loss.

Unified editing, exclusive creation, rebinding and separate copies use this boundary. Legacy file-writing routes and unsupported filesystem operations refuse source-backed paths; they never fall through to native access. Ordinary granted relative assets are supported, while source-backed site-configuration lookup is explicitly unsupported. Arbitrary outside programs do not participate in these locks, so the final OS check-to-replace race remains. The transport does not add collaborative text operations.

See [source service configuration and lifecycle](../source-file-service.md) for installation responsibilities and limits.
