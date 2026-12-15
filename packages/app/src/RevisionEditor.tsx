import { isApplePlatform } from "./comment-shortcuts";
import { useDocsShortcuts, isSaveShortcut } from "./docs-shortcuts";
import {
  closeHistory,
  isHistoryTransaction,
  redoDepth,
  undoDepth,
} from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  type Transaction,
} from "@tiptap/pm/state";
import { DecorationSet } from "@tiptap/pm/view";
import type { Editor } from "@tiptap/react";
import { changedPasteTarget, pasteAtSelection } from "./editor-paste";
import {
  Check,
  ClipboardPaste,
  Copy,
  Download,
  FileCode2,
  Info,
  MessageSquare,
  MoreHorizontal,
  Redo2,
  Undo2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiBackend } from "./api-backend";
import { getParentDirectory, isAbsoluteFilesystemPath } from "./app-navigation";
import { useComparisonReadingPosition } from "./comparison-reading-position";
import type {
  ComparisonReviewComment,
  ComparisonReviewData,
} from "./comparison-types";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemText,
  SelectTrigger,
  SelectValue,
} from "./components/ui/select";
import { Textarea } from "./components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./components/ui/tooltip";
import {
  type CriticComment,
  criticMarkdownToEditorState,
  editorStateToCriticMarkdown,
} from "./critic-markup";
import { MarkdownCodeEditor } from "./DeferredMarkdownCodeEditor";
import {
  criticChangeHighlightPluginKey,
  explicitReviewEdit,
  readCriticBlockChange,
} from "./editor-extensions";
import { cn } from "./lib/utils";
import { splitYamlDocumentMetadata } from "./markdown";
import {
  type DocumentInteractionMode,
  RichTextEditorSurface,
} from "./PageCard";
import { RevisionConflictBanner } from "./RevisionConflictBanner";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { RevisionDownloadDialog } from "./RevisionDownloadDialog";
import { RevisionOutdatedFeedback } from "./RevisionOutdatedFeedback";
import { RevisionRecoveryDialog } from "./RevisionRecoveryDialog";
import { RevisionReviewBar } from "./RevisionReviewBar";
import { RevisionSaveCopyDialog } from "./RevisionSaveCopyDialog";
import {
  applySuggestionDecisions,
  type ReviewDecision,
  reviewShortcut,
} from "./review-decisions";
import { syncBrowserTextSelection } from "./review-selection";
import {
  decideReviewChanges,
  decideSelectedReviewChanges,
  suggestionDetail,
} from "./revision-bulk";
import {
  cleanRevisionNode,
  cleanSourceFromNode,
  projectCleanRevisionNode,
} from "./revision-clean-cache";
import {
  type CommentHistoryEntry,
  remapCommentHistory,
  restoreCommentHistory,
} from "./revision-comment-history";
import {
  type NativeDecisionSpelling,
  RevisionDecisionSpelling,
} from "./revision-decision-spelling";
import {
  adoptRevisionDisk,
  adoptRevisionDiskAsync,
} from "./revision-disk-adoption";
import {
  acceptedRevisionDownload,
  downloadRevisionDiskFile,
} from "./revision-download";
import { equalRevisionDraft } from "./revision-draft";
import {
  recordReviewedChange,
  reopenReviewedChange,
  reviewedChanges,
  serializedReviewedChanges,
} from "./revision-history";
import {
  cleanRevisionMarkdown,
  cleanRevisionSourceMarkdown,
  copyRevisionMarkdown,
  createSourceSpellingPreserver,
  downloadRevisionMarkdown,
  editableMarkdownOptions,
} from "./revision-markdown";
import {
  documentMetadata,
  sameMetadata,
  withDocumentMetadata,
} from "./revision-metadata";
import { outcomeDocument } from "./revision-outcomes";
import { preparePendingCandidateDraft } from "./revision-pending-candidate";
import { measureRevision, measureRevisionAsync } from "./revision-performance";
import {
  type RevisionView,
  useRevisionPreferences,
} from "./revision-preferences";
import { prepareRevisionEditorDraft } from "./revision-prepare";
import {
  containsReviewIdentity,
  resolvePrivateCommentAnchor,
} from "./revision-private-anchors";
import { publicRevisionNode } from "./revision-private-comments";
import { suggestionPositions } from "./revision-projection";
import {
  createReferenceComparison,
  type FrozenComparison,
  revisedPendingIds,
  type ReferenceChange,
  referenceChangeIds,
  referenceDecorations,
  revertReferenceChange,
} from "./revision-reference";
import { serializeRevisionNode } from "./revision-review-cache";
import {
  reviewDocumentJSON,
  reviewState,
  setReviewState,
} from "./revision-review-state";
import type { RevisionRemoteAdapter } from "./revision-session";
import {
  type InspectedDestination,
  type RevisionDraft,
  useRevisionSession,
} from "./revision-session";
import {
  RevisionCanonicalSpellingProof,
  RevisionSpellingProof,
} from "./revision-spelling-proof";
import {
  type CommentDraftState,
  commentDraftMatchesTarget,
  privateRootTarget,
  RevisionUiDraftContext,
  RevisionUiDraftStore,
} from "./revision-ui-drafts";
import { useRevisionToolbar } from "./useRevisionToolbar";
import "./RevisionEditor.css";

const referenceKey = new PluginKey<ReferenceChange[]>(
  "roughdraftFixedReference",
);
const referenceDecision = "roughdraftReferenceDecision";
const noChanges: ReferenceChange[] = [];

function kept(doc: ProseMirrorNode): string[] {
  return reviewState(doc).kept ?? [];
}

function rebaseCommentSnapshots(
  snapshots: ComparisonReviewComment[][],
  previous: ComparisonReviewComment[],
  current: ComparisonReviewComment[],
) {
  const before = new Map(previous.map((comment) => [comment.id, comment]));
  const moves = new Map(
    current.flatMap((comment) => {
      const old = before.get(comment.id);
      return old &&
        (old.parentCommentId ?? null) !== (comment.parentCommentId ?? null)
        ? [
            [
              comment.id,
              { from: old.parentCommentId, to: comment.parentCommentId },
            ] as const,
          ]
        : [];
    }),
  );
  if (!moves.size) return snapshots;
  return snapshots.map((snapshot) => {
    let changed = false;
    const moved = snapshot.map((comment) => {
      const move = moves.get(comment.id);
      if (!move || (comment.parentCommentId ?? null) !== (move.from ?? null))
        return comment;
      changed = true;
      return { ...comment, parentCommentId: move.to };
    });
    if (!changed) return snapshot;
    const byId = new Map(moved.map((comment) => [comment.id, comment]));
    return moved.map((comment) => ({
      ...comment,
      changeId:
        byId.get(comment.parentCommentId ?? "")?.parentCommentId ??
        comment.parentCommentId ??
        "document",
    }));
  });
}

function referenceDocument(schema: Editor["schema"], markdown: string) {
  const parsed = criticMarkdownToEditorState(markdown, editableMarkdownOptions);
  return schema.nodeFromJSON({
    ...parsed.doc,
    attrs: {
      ...parsed.doc.attrs,
      sourceMetadata: {
        markdown,
        frontmatter: parsed.frontmatter,
        endmatter: parsed.endmatter,
      },
    },
  });
}

function useReference(
  editor: Editor | null,
  reference: FrozenComparison | null,
  mode: DocumentInteractionMode,
) {
  const modeRef = useRef(mode);
  modeRef.current = mode;
  useEffect(() => {
    if (!editor || !reference) return;
    const compare = reference.changes;
    let previousDecorations:
      | {
          content: ProseMirrorNode["content"];
          changes: ReferenceChange[];
          decisions: string[];
          activeId?: string | null;
          hoveredId?: string | null;
          set: DecorationSet;
        }
      | undefined;
    editor.registerPlugin(
      new Plugin({
        key: referenceKey,
        state: {
          init: (_, state) => compare(state.doc),
          apply: (transaction, previous) =>
            transaction.docChanged &&
            (!transaction.before.content.eq(transaction.doc.content) ||
              reviewState(transaction.before).kept !==
                reviewState(transaction.doc).kept ||
              reviewState(transaction.before).reviewed !==
                reviewState(transaction.doc).reviewed ||
              reviewState(transaction.before).materializedReferences !==
                reviewState(transaction.doc).materializedReferences)
              ? compare(transaction.doc)
              : previous,
        },
        appendTransaction: (transactions, previous, current) => {
          // Keep follows the changed wording. Remove stale IDs, and mark only
          // changes made directly by the user. Undo carries the IDs in its step.
          if (
            !transactions.some((tr) => tr.docChanged) ||
            transactions.some(isHistoryTransaction) ||
            transactions.some((tr) => tr.getMeta("roughdraftRemote"))
          )
            return null;
          const old = referenceKey.getState(previous) ?? noChanges;
          const changes = referenceKey.getState(current) ?? noChanges;
          if (old === changes) return null;
          const ids = new Set(changes.flatMap(referenceChangeIds));
          const currentKept = kept(current.doc);
          const next = new Set(
            currentKept.filter(
              (id) => ids.has(id) || id === "document-metadata",
            ),
          );
          const explicit = transactions.some((tr) =>
            tr.getMeta(explicitReviewEdit),
          );
          if (
            !transactions.some((tr) => tr.getMeta(referenceDecision)) &&
            (modeRef.current === "editing" || explicit)
          ) {
            const previousIds = new Set(old.flatMap(referenceChangeIds));
            const revised = revisedPendingIds(old, changes, kept(previous.doc));
            for (const id of ids) {
              if (!previousIds.has(id) && !revised.has(id)) next.add(id);
            }
          }
          return currentKept.length === next.size &&
            currentKept.every((id) => next.has(id))
            ? null
            : setReviewState(current.tr, "kept", [...next]).setMeta(
                explicitReviewEdit,
                true,
              );
        },
        props: {
          decorations: (state) => {
            const changes = referenceKey.getState(state) ?? noChanges;
            if (!changes.length) return DecorationSet.empty;
            const decisions = kept(state.doc);
            const highlighted = criticChangeHighlightPluginKey.getState(state);
            const activeId = highlighted?.selectedChangeId;
            const hoveredId = highlighted?.hoveredChangeId;
            const { content } = state.doc;
            if (
              previousDecorations?.content === content &&
              previousDecorations.changes === changes &&
              previousDecorations.decisions === decisions &&
              previousDecorations.activeId === activeId &&
              previousDecorations.hoveredId === hoveredId
            )
              return previousDecorations.set;
            const choices = new Set(decisions);
            const set = referenceDecorations(
              state.doc,
              changes.filter((change) => !choices.has(change.item.changeId)),
              { activeId, hoveredId },
            );
            previousDecorations = {
              content,
              changes,
              decisions,
              activeId,
              hoveredId,
              set,
            };
            return set;
          },
        },
      }),
    );
    return () => {
      if (!editor.isDestroyed) editor.unregisterPlugin(referenceKey);
    };
  }, [editor, reference]);
}

function pathLeaf(path: string) {
  return path.split(/[\\/]/).pop() || "Untitled.md";
}

function TipButton({
  tip,
  children,
  ...props
}: React.ComponentProps<typeof Button> & { tip: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button type="button" {...props} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

export function RevisionEditor({ initial }: { initial: ComparisonReviewData }) {
  const seed = useMemo<RevisionDraft>(() => {
    const parsed = measureRevision("seed-parse", () =>
      criticMarkdownToEditorState(initial.afterText),
    );
    return {
      markdown: initial.afterText,
      cleanMarkdown: cleanRevisionMarkdown(initial.afterText),
      decisions: {},
      reviewComments: [...parsed.comments.values()].map((comment) => ({
        ...comment,
        changeId: comment.parentCommentId ?? "document",
      })),
    };
  }, [initial.afterText]);
  const {
    session,
    draft,
    updateDraft,
    readDraft,
    run,
    inspect,
    recoveryError,
    browserRecoveryWarning,
    recoveryPending,
    fileWritePending,
    writePaused,
    reviewChanged,
    flush,
    conflict: liveConflict,
    notice: syncNotice,
    copyLocked,
    registerAdapter,
    resolveConflict,
    reloadFromFile,
    retrySync,
    inspectCopy,
    saveCopy,
    setCopyLocked,
    checkCopyStatus,
    acknowledgeCopyResult,
    orphans,
    inspectRecovery,
    inspectOrphan,
    restoreOrphan,
    dismissOrphan,
    restoreRecoveryUi,
    recoverPublication,
    recreateFile,
  } = useRevisionSession(initial, seed);
  const markdownFlushRef = useRef<(() => void) | null>(null);
  const [markdownQueued, setMarkdownQueued] = useState(false);
  const onMarkdownQueued = useCallback(() => setMarkdownQueued(true), []);
  const currentDraft = useCallback(() => {
    markdownFlushRef.current?.();
    return readDraft();
  }, [readDraft]);
  useEffect(() => {
    const preserve = () => {
      markdownFlushRef.current?.();
      void flush().catch((error: unknown) => {
        setActionError(error instanceof Error ? error.message : String(error));
      });
    };
    const preserveWhenHidden = () => {
      if (document.visibilityState === "hidden") preserve();
    };
    document.addEventListener("visibilitychange", preserveWhenHidden);
    window.addEventListener("pagehide", preserve);
    window.addEventListener("blur", preserve);
    return () => {
      document.removeEventListener("visibilitychange", preserveWhenHidden);
      window.removeEventListener("pagehide", preserve);
      window.removeEventListener("blur", preserve);
    };
  }, [flush]);
  const [{ original: originalSource, prepared: source }] = useState(() => ({
    original: draft,
    prepared: preparePendingCandidateDraft(initial, draft),
  }));
  useEffect(() => {
    if (source !== originalSource) updateDraft(() => source);
    // These snapshots stay fixed: later user drafts come from the live model.
  }, [source, originalSource, updateDraft]);
  const [uiDraftStore] = useState(() => new RevisionUiDraftStore());
  const [copyOpen, setCopyOpen] = useState(false);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [attentionOpen, setAttentionOpen] = useState(false);
  useEffect(() => {
    if (!liveConflict) setAttentionOpen(false);
  }, [liveConflict]);
  const remoteUpdateRef = useRef<RevisionRemoteAdapter["apply"] | null>(null);
  const commentHistory = useRef<{
    past: CommentHistoryEntry[];
    future: CommentHistoryEntry[];
  }>({ past: [], future: [] });
  const reviewComments = draft.reviewComments ?? [];
  const commentMap = useMemo(
    () => new Map(reviewComments.map((comment) => [comment.id, comment])),
    [reviewComments],
  );
  const updateComments = useCallback(
    (next: Map<string, CriticComment>, origin?: "document") => {
      updateDraft((current) => {
        const previous = current.reviewComments ?? [];
        const comments = [...next.values()]
          .filter((comment) => comment.content.trim())
          .map((comment) => ({
            ...comment,
            changeId:
              next.get(comment.parentCommentId ?? "")?.parentCommentId ??
              comment.parentCommentId ??
              "document",
          }));
        if (JSON.stringify(comments) === JSON.stringify(previous))
          return current;
        if (origin === "document") {
          // Parent moves belong to document history. Rebase both comment stacks
          // so older text edits keep their attachment through document Undo.
          const rebase = (entry: CommentHistoryEntry) => {
            const [before, after] = rebaseCommentSnapshots(
              [entry.before, entry.after],
              previous,
              comments,
            );
            return { before, after };
          };
          commentHistory.current.past = commentHistory.current.past.map(rebase);
          commentHistory.current.future =
            commentHistory.current.future.map(rebase);
        } else {
          commentHistory.current.past.push({
            before: previous,
            after: comments,
          });
          commentHistory.current.future = [];
        }
        return { ...current, reviewComments: comments };
      });
    },
    [updateDraft],
  );
  function moveCommentHistory(direction: "past" | "future") {
    const history = commentHistory.current;
    const entry = history[direction].at(-1);
    if (!entry) return;
    updateDraft((current) => {
      const next = restoreCommentHistory(
        current.reviewComments,
        entry,
        direction === "past" ? "undo" : "redo",
      );
      if (!next) {
        setActionError(
          "That comment changed in another page. Its current feedback is preserved; this older comment step cannot be restored safely.",
        );
        return current;
      }
      history[direction].pop();
      history[direction === "past" ? "future" : "past"].push(entry);
      return { ...current, reviewComments: next };
    });
  }
  const [initialClean] = useState(() =>
    initial.draft
      ? (source.cleanMarkdown ?? cleanRevisionMarkdown(source.markdown))
      : measureRevision("initial-source-projection", () =>
          cleanRevisionSourceMarkdown(source.markdown),
        ),
  );
  const exactClean = useRef(initialClean);
  const lastCleanProjection = useRef<{
    canonical: string;
    source: string;
  } | null>(null);
  const canonicalCleanBaseline = useRef<string | null>(null);
  const preserveSource = useRef<ReturnType<
    typeof createSourceSpellingPreserver
  > | null>(null);
  const exactReview = useRef(source.markdown);
  const reviewSpelling = useRef<ReturnType<
    typeof createSourceSpellingPreserver
  > | null>(null);
  const acceptedSpellingProof = useRef(new RevisionSpellingProof());
  const canonicalSpellingProof = useRef(new RevisionCanonicalSpellingProof());
  const reviewSpellingProof = useRef(new RevisionSpellingProof());
  const decisionSpelling = useRef(new RevisionDecisionSpelling());
  const serializedSourceMetadata = useRef<unknown>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [preferences, setPreferences] = useRevisionPreferences(session.id);
  const { interaction, formatted, view } = preferences;
  const previewing = view !== "changes";
  const [historyOpen, setHistoryOpen] = useState(false);
  const reopenedPassage = useRef<{
    position: number;
    metadata: boolean;
  } | null>(null);
  const [sourceReading, setSourceReading] = useState<{
    quote: string[];
    offset: number;
  } | null>(null);
  const sourceUpdateRef = useRef<
    ((markdown: string, previous?: string) => void) | null
  >(null);
  const [, bump] = useState(0);
  const [actionError, setActionError] = useState("");
  const [blocked, setBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [manualPaste, setManualPaste] = useState<{
    text: string;
    target: EditorState;
    error?: string;
  } | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const {
    containerRef: toolbarContainerRef,
    toolsRef,
    measureRef: measuredToolsRef,
    compact: compactTools,
    visible: visibleTools,
  } = useRevisionToolbar();
  const moreLayoutRef = useRef(visibleTools);
  useEffect(() => {
    if (moreLayoutRef.current !== visibleTools) {
      moreLayoutRef.current = visibleTools;
      setMoreOpen(false);
    }
  }, [visibleTools]);
  const [disk, setDisk] = useState<InspectedDestination | null>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [comment, setComment] = useState("");
  const [activeChange, setActiveChange] = useState<string | null>(null);
  const [activeChangeFocusNonce, setActiveChangeFocusNonce] = useState(0);
  const lastActiveIndexRef = useRef(0);
  const pendingScrollToActiveRef = useRef(false);
  const decidedIdRef = useRef<string | null>(null);
  const [hasReviewRail, setHasReviewRail] = useState(
    () =>
      reviewComments.length > 0 ||
      initial.mode !== "document" ||
      /\{\+\+|\{--|\{~~|\{>>|\{==/.test(source.markdown),
  );
  const documentRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const reviewBarRef = useRef<HTMLDivElement | null>(null);
  const camera = useComparisonReadingPosition(
    documentRef,
    headerRef,
    `${formatted}-${view}`,
  );
  const captures = useRef(camera);
  captures.current = camera;
  const destination = session.destinationPath ?? null;
  const downloadFilePath =
    destination ??
    session.targetPath ??
    session.liveSourcePath ??
    session.savedPath ??
    null;
  const baseSide = session.baseVersion ?? "new";
  const reference =
    initial.mode === "document"
      ? null
      : baseSide === "old"
        ? initial.afterText
        : initial.beforeText;
  const sourcePath =
    destination ??
    (baseSide === "old" ? initial.beforePath : initial.afterPath) ??
    initial.baseOptions?.[baseSide] ??
    initial.targetPath ??
    "";
  const beforePath = initial.beforePath ?? initial.baseOptions?.old ?? null;
  const afterPath = initial.afterPath ?? initial.baseOptions?.new ?? null;
  const beforeLabel = isAbsoluteFilesystemPath(initial.beforeLabel)
    ? pathLeaf(initial.beforeLabel)
    : initial.beforeLabel;
  const afterLabel = isAbsoluteFilesystemPath(initial.afterLabel)
    ? pathLeaf(initial.afterLabel)
    : initial.afterLabel;
  const buttonHandoff = session.handoff !== "chat";
  const backend = useMemo(
    () =>
      new ApiBackend({
        kind: "local-files",
        label: "Local files",
        detail: sourcePath,
        projectPath: getParentDirectory(sourcePath),
      }),
    [sourcePath],
  );
  const previewPath =
    view === "rejected"
      ? (beforePath ?? sourcePath)
      : (afterPath ?? sourcePath);
  const previewBackend = useMemo(
    () =>
      new ApiBackend({
        kind: "local-files",
        label: "Local files",
        detail: previewPath,
        projectPath: getParentDirectory(previewPath),
      }),
    [previewPath],
  );
  const page = useMemo(
    () => ({ id: initial.id, title: initial.title, content: source.markdown }),
    [initial, source.markdown],
  );
  const ownEditor = useRef<Editor | null>(null);
  const receiveEditor = useCallback(
    (next: Editor | null) => {
      ownEditor.current = next;
      if (next && !reviewSpelling.current) {
        const parsed = criticMarkdownToEditorState(
          exactReview.current,
          editableMarkdownOptions,
        );
        const comments = new Map(
          readDraft().reviewComments.map((comment) => [comment.id, comment]),
        );
        const canonical = serializeRevisionNode(
          next.state.doc,
          comments,
          {
            frontmatter: parsed.frontmatter,
            endmatter: parsed.endmatter,
          },
          uiDraftStore.privateCommentIds(comments),
        );
        reviewSpelling.current = measureRevision("review-spelling-align", () =>
          createSourceSpellingPreserver(exactReview.current, canonical),
        );
        reviewSpellingProof.current.matches(
          exactReview.current,
          publicRevisionNode(
            next.state.doc,
            uiDraftStore.privateCommentIds(comments),
          ),
          next.state,
        );
        const accepted = projectCleanRevisionNode(next.state.doc);
        if (
          !acceptedSpellingProof.current.matches(
            exactClean.current,
            accepted,
            next.state,
          )
        ) {
          // Prepare the existing fallback once while the document opens, so
          // its first plain edit does not validate the complete source again.
          canonicalSpellingProof.current.matches(
            exactClean.current,
            cleanRevisionNode(next.state.doc),
            accepted,
            next.state,
          );
        }
      }
      if (next)
        canonicalCleanBaseline.current ??= cleanRevisionNode(next.state.doc);
      setEditor(next);
    },
    [readDraft, uiDraftStore],
  );

  useEffect(() => {
    if (!editor) return;
    const adapter: RevisionRemoteAdapter = {
      rebasesBufferedDocument: true,
      prepare: (draft, options) =>
        measureRevision("detached-prepare", () =>
          prepareRevisionEditorDraft(draft, editor, options),
        ),
      canRestorePrivateComment: (id, value) => {
        const draft = value as CommentDraftState;
        const root = privateRootTarget(id, draft);
        if (!root || !draft.anchor) return false;
        const existing = uiDraftStore.getSnapshot().comments[id];
        if (
          containsReviewIdentity(editor.state.doc, id) &&
          (!privateRootTarget(id, existing) ||
            !commentDraftMatchesTarget(existing, root) ||
            JSON.stringify(existing.anchor) !== JSON.stringify(draft.anchor))
        )
          return false;
        return Boolean(
          resolvePrivateCommentAnchor(editor.state.doc, draft.anchor),
        );
      },
      apply: (next, options) => {
        const result =
          remoteUpdateRef.current?.(next, {
            ...options,
            currentCleanMarkdown: readDraft().cleanMarkdown,
          }) ?? null;
        if (result) {
          if (options?.idRemap && Object.keys(options.idRemap).length) {
            const remap = (entry: CommentHistoryEntry) =>
              remapCommentHistory(entry, options.idRemap ?? {});
            commentHistory.current.past =
              commentHistory.current.past.map(remap);
            commentHistory.current.future =
              commentHistory.current.future.map(remap);
          }
          exactReview.current = result.markdown;
          exactClean.current = result.cleanMarkdown ?? result.markdown;
          canonicalCleanBaseline.current = cleanRevisionNode(editor.state.doc);
          lastCleanProjection.current = {
            canonical: canonicalCleanBaseline.current,
            source: exactClean.current,
          };
          preserveSource.current = measureRevision(
            "remote-accepted-align",
            () =>
              createSourceSpellingPreserver(
                exactClean.current,
                canonicalCleanBaseline.current as string,
              ),
          );
          const metadata = reviewState(editor.state.doc).sourceMetadata;
          reviewSpelling.current = measureRevision("remote-review-align", () =>
            createSourceSpellingPreserver(
              result.markdown,
              serializeRevisionNode(
                editor.state.doc,
                new Map(
                  result.reviewComments.map((comment) => [comment.id, comment]),
                ),
                {
                  frontmatter: metadata?.frontmatter,
                  endmatter: metadata?.endmatter,
                },
                uiDraftStore.privateCommentIds(
                  new Map(
                    result.reviewComments.map((comment) => [
                      comment.id,
                      comment,
                    ]),
                  ),
                ),
              ),
            ),
          );
        }
        return result;
      },
      adopt: (base, markdown, force, diskBase) =>
        measureRevision("disk-adoption", () =>
          adoptRevisionDisk(
            base,
            markdown,
            editor.schema,
            force,
            diskBase,
            editor.state.doc,
          ),
        ),
      adoptAsync: (base, markdown, force, diskBase, compare) =>
        measureRevisionAsync("disk-adoption", () =>
          adoptRevisionDiskAsync(
            base,
            markdown,
            editor.schema,
            force,
            diskBase,
            editor.state.doc,
            compare,
          ),
        ),
      readUiDrafts: uiDraftStore.read,
      restoreUiDrafts: uiDraftStore.restore,
      subscribeUiDrafts: uiDraftStore.subscribe,
      flush: () => markdownFlushRef.current?.(),
    };
    registerAdapter(adapter);
    const blockedHistory = () =>
      setActionError(
        "That older undo step cannot be safely restored after the review IDs changed. Your current work and recovery copy are preserved.",
      );
    window.addEventListener("roughdraft-history-blocked", blockedHistory);
    return () => {
      registerAdapter(null);
      window.removeEventListener("roughdraft-history-blocked", blockedHistory);
    };
  }, [editor, registerAdapter, uiDraftStore, readDraft]);

  const originalBase =
    baseSide === "new" ? initial.afterText : initial.beforeText;
  const frozenComparison = useMemo(() => {
    if (!editor || reference === null) return null;
    const doc = referenceDocument(editor.schema, reference);
    return {
      doc,
      changes: createReferenceComparison(
        doc,
        baseSide,
        referenceDocument(editor.schema, originalBase),
      ),
    };
  }, [editor, reference, baseSide, originalBase]);
  useReference(editor, frozenComparison, interaction);

  useEffect(() => {
    if (!editor) return;
    const touch = () => bump((revision) => revision + 1);
    editor.on("update", touch);
    touch();
    return () => {
      editor.off("update", touch);
    };
  }, [editor]);

  const changeMarkdown = useCallback(
    (markdown: string, origin?: "source") =>
      measureRevision("draft-change", () => {
        setMarkdownQueued(false);
        const editorState = ownEditor.current?.state;
        if (!editorState) return;
        const current = editorState.doc;
        const previous = readDraft();
        const privateIds = uiDraftStore.privateCommentIds(
          new Map(
            previous.reviewComments.map((comment) => [comment.id, comment]),
          ),
        );
        const publicCurrent = publicRevisionNode(current, privateIds);
        const sourceMetadata = reviewState(current).sourceMetadata;
        const metadataRestored =
          sourceMetadata !== serializedSourceMetadata.current;
        serializedSourceMetadata.current = sourceMetadata;
        const exactSpelling =
          metadataRestored &&
          sourceMetadata?.decisionSpelling === true &&
          typeof sourceMetadata?.sourceSpelling === "string"
            ? sourceMetadata.sourceSpelling
            : undefined;
        const decisionSource =
          typeof exactSpelling === "string"
            ? decisionSpelling.current.restore(
                exactSpelling,
                editorState,
                new Map(
                  previous.reviewComments.map((comment) => [
                    comment.id,
                    comment,
                  ]),
                ),
                privateIds,
                sourceMetadata?.decisionCleanSpelling,
              )
            : null;
        const nextMarkdown =
          decisionSource?.markdown ??
          (exactSpelling !== undefined
            ? serializeRevisionNode(
                current,
                new Map(
                  previous.reviewComments.map((comment) => [
                    comment.id,
                    comment,
                  ]),
                ),
                {
                  frontmatter: sourceMetadata?.frontmatter,
                  endmatter: sourceMetadata?.endmatter,
                },
                privateIds,
              )
            : markdown);
        const sourceBacked = origin === "source" || decisionSource !== null;
        const metadata = documentMetadata(nextMarkdown);
        const previousMetadata = documentMetadata(exactClean.current);
        const metadataChanged = current.attrs.frontmatterInContent
          ? metadata.endmatter !== previousMetadata.endmatter
          : !sameMetadata(metadata, previousMetadata);
        const canonicalClean = measureRevision("accepted-cache", () =>
          cleanRevisionNode(current),
        );
        const result =
          decisionSource?.cleanMarkdown ??
          (sourceBacked
            ? cleanSourceFromNode(
                nextMarkdown,
                current,
                new Map(previous.reviewComments.map((item) => [item.id, item])),
                privateIds,
              )
            : canonicalClean);
        preserveSource.current ??= measureRevision(
          "accepted-spelling-align",
          () =>
            createSourceSpellingPreserver(
              exactClean.current,
              canonicalCleanBaseline.current ?? canonicalClean,
            ),
        );
        let cleanMarkdown = result;
        const unchangedAccepted =
          !sourceBacked &&
          !metadataChanged &&
          lastCleanProjection.current?.canonical === canonicalClean;
        if (unchangedAccepted && lastCleanProjection.current)
          cleanMarkdown = lastCleanProjection.current.source;
        const preserved =
          sourceBacked || unchangedAccepted
            ? null
            : measureRevision(
                "accepted-spelling",
                () => preserveSource.current?.(canonicalClean) ?? null,
              );
        if (preserved !== null) {
          if (
            preserved === canonicalClean ||
            measureRevision("accepted-parse", () =>
              acceptedSpellingProof.current.matches(
                preserved,
                measureRevision("accepted-model", () =>
                  projectCleanRevisionNode(current),
                ),
                editorState,
              ),
            ) ||
            canonicalSpellingProof.current.matches(
              preserved,
              canonicalClean,
              projectCleanRevisionNode(current),
              editorState,
            )
          )
            cleanMarkdown = preserved;
        }
        if (metadataChanged && !sourceBacked)
          cleanMarkdown = withDocumentMetadata(cleanMarkdown, {
            ...metadata,
            // Editable YAML is already projected from the accepted model.
            // Only out-of-tree endmatter may be restored from review source.
            frontmatter: current.attrs.frontmatterInContent
              ? documentMetadata(cleanMarkdown).frontmatter
              : metadata.frontmatter,
          });
        if (sourceBacked || metadataChanged) {
          exactClean.current = cleanMarkdown;
          canonicalCleanBaseline.current = canonicalClean;
          preserveSource.current = null;
        }
        lastCleanProjection.current = {
          canonical: canonicalClean,
          source: cleanMarkdown,
        };
        let reviewMarkdown = nextMarkdown;
        if (!sourceBacked) {
          const retained = measureRevision("review-spelling", () =>
            reviewSpelling.current?.(nextMarkdown),
          );
          if (
            retained != null &&
            (retained === nextMarkdown ||
              measureRevision("review-parse", () =>
                reviewSpellingProof.current.matches(
                  retained,
                  publicCurrent,
                  editorState,
                ),
              ))
          )
            reviewMarkdown = retained;
        } else {
          exactReview.current = nextMarkdown;
          const sourceMetadata = reviewState(current).sourceMetadata;
          const canonicalReview = serializeRevisionNode(
            current,
            new Map(
              readDraft().reviewComments.map((comment) => [
                comment.id,
                comment,
              ]),
            ),
            {
              frontmatter: sourceMetadata?.frontmatter,
              endmatter: sourceMetadata?.endmatter,
            },
            privateIds,
          );
          reviewSpelling.current = createSourceSpellingPreserver(
            nextMarkdown,
            canonicalReview,
          );
        }
        updateDraft(
          (previous) => ({
            ...previous,
            markdown: reviewMarkdown,
            cleanMarkdown,
            decisions: Object.fromEntries(
              kept(current).map((id) => [id, "kept"]),
            ),
            reviewed: serializedReviewedChanges(publicCurrent, reviewMarkdown),
            ...(reviewState(publicCurrent).materializedReferences?.length
              ? {
                  materializedReferences:
                    reviewState(publicCurrent).materializedReferences,
                }
              : {}),
          }),
          { readyToSave: origin !== "source" },
        );
        setBlocked(false);
      }),
    [updateDraft, readDraft, uiDraftStore],
  );

  const beginNativeDecision = useCallback(
    (ids: string[], decision: ReviewDecision) => {
      const live = ownEditor.current;
      if (!live) return null;
      const previous = readDraft();
      const comments = new Map(
        previous.reviewComments.map((comment) => [comment.id, comment]),
      );
      const prepared = measureRevision("decision-source-prepare", () =>
        decisionSpelling.current.begin(
          previous.markdown,
          live.state,
          ids,
          decision,
          comments,
          uiDraftStore.privateCommentIds(comments),
          previous.cleanMarkdown,
        ),
      );
      if (!prepared) return null;
      // Source history needs the exact pre-decision spelling, including edits
      // just flushed from the native buffer. This baseline is not a save/edit.
      const metadata = splitYamlDocumentMetadata(prepared.before.markdown);
      live.view.dispatch(
        closeHistory(
          setReviewState(live.state.tr, "sourceMetadata", {
            ...reviewState(live.state.doc).sourceMetadata,
            markdown: prepared.before.markdown,
            sourceSpelling: prepared.before.markdown,
            decisionSpelling: true,
            decisionCleanSpelling: prepared.before.cleanMarkdown,
            sourceComments: [...comments.values()],
            frontmatter: metadata.frontmatter,
            endmatter: metadata.endmatter,
          }),
        )
          .setMeta("addToHistory", false)
          .setMeta("roughdraftProjection", true),
      );
      return prepared;
    },
    [readDraft, uiDraftStore],
  );

  const finishNativeDecision = useCallback(
    (prepared: NativeDecisionSpelling | null, transaction: Transaction) => {
      const live = ownEditor.current;
      if (!prepared || !live) return;
      const comments = new Map(
        readDraft().reviewComments.map((comment) => [comment.id, comment]),
      );
      const completed = measureRevision("decision-source-complete", () =>
        decisionSpelling.current.complete(
          prepared,
          transaction.doc,
          live.state,
          comments,
          uiDraftStore.privateCommentIds(comments),
        ),
      );
      if (!completed) return;
      const metadata = splitYamlDocumentMetadata(completed.markdown);
      setReviewState(transaction, "sourceMetadata", {
        ...reviewState(transaction.doc).sourceMetadata,
        markdown: completed.markdown,
        sourceSpelling: completed.markdown,
        decisionSpelling: true,
        decisionCleanSpelling: completed.cleanMarkdown,
        sourceComments: [...comments.values()],
        frontmatter: metadata.frontmatter,
        endmatter: metadata.endmatter,
      });
    },
    [readDraft, uiDraftStore],
  );

  const deciding = useCallback(
    (changeId: string, keep: boolean) => {
      const live = ownEditor.current;
      if (!live) return false;
      markdownFlushRef.current?.();
      if (changeId === "document-metadata" && reference !== null) {
        const transaction = decideReviewChanges(
          live.state,
          frozenComparison,
          baseSide,
          keep ? "accept" : "reject",
          true,
          "metadata",
        );
        live.view.dispatch(
          closeHistory(transaction)
            .setMeta(referenceDecision, true)
            .setMeta(explicitReviewEdit, true),
        );
        live.view.dispatch(closeHistory(live.state.tr));
        return true;
      }
      const change = referenceKey
        .getState(live.state)
        ?.find((item) => item.item.changeId === changeId);
      const detail = change
        ? { ...change.item, from: change.from, to: change.to }
        : suggestionDetail(live.state.doc, changeId);
      if (!change && !suggestionPositions(live.state.doc).has(changeId))
        return false;
      const spelling = !change
        ? beginNativeDecision([changeId], keep ? "accept" : "reject")
        : null;
      const leaveAsIs = keep === (baseSide === "new");
      const transaction = !change
        ? live.state.tr
        : leaveAsIs
          ? setReviewState(live.state.tr, "kept", [
              ...new Set([
                ...kept(live.state.doc),
                ...referenceChangeIds(change),
              ]),
            ])
          : revertReferenceChange(live.state, change);
      if (
        transaction &&
        !change &&
        !applySuggestionDecisions(
          transaction,
          [changeId],
          keep ? "accept" : "reject",
        )
      )
        return true;
      if (transaction) {
        recordReviewedChange(
          transaction,
          {
            decision: keep ? "accept" : "reject",
            oldText: detail.oldText,
            newText: detail.newText,
            keptIds: change ? referenceChangeIds(change) : [changeId],
          },
          detail,
        );
        finishNativeDecision(spelling, transaction);
        live.view.dispatch(
          closeHistory(transaction)
            .setMeta(referenceDecision, Boolean(change))
            .setMeta(explicitReviewEdit, true),
        );
        live.view.dispatch(closeHistory(live.state.tr));
      }
      return true;
    },
    [
      baseSide,
      reference,
      frozenComparison,
      beginNativeDecision,
      finishNativeDecision,
    ],
  );

  const decideAll = useCallback(
    (decision: ReviewDecision) => {
      const live = ownEditor.current;
      if (!live) return;
      try {
        markdownFlushRef.current?.();
        const spelling = beginNativeDecision(
          [...suggestionPositions(live.state.doc).keys()],
          decision,
        );
        const other = frozenComparison;
        const transaction = decideReviewChanges(
          live.state,
          other,
          baseSide,
          decision,
          true,
        );
        if (!transaction.docChanged) return;
        finishNativeDecision(spelling, transaction);
        live.view.dispatch(
          closeHistory(transaction).setMeta(explicitReviewEdit, true),
        );
        live.view.dispatch(closeHistory(live.state.tr));
        lastActiveIndexRef.current = 0;
        setActiveChange(null);
        setActionError("");
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    },
    [baseSide, frozenComparison, beginNativeDecision, finishNativeDecision],
  );

  const decideMany = useCallback(
    (changeIds: string[], decision: ReviewDecision): boolean => {
      const live = ownEditor.current;
      if (!live) return false;
      const ids = [...new Set(changeIds)];
      if (!ids.length) return false;
      const singleId = ids.length === 1 ? ids[0] : undefined;
      if (singleId !== undefined) {
        return deciding(singleId, decision === "accept");
      }
      try {
        markdownFlushRef.current?.();
        const selectedSet = new Set(ids);
        const nativeIds = [
          ...suggestionPositions(live.state.doc).keys(),
        ].filter((id) => selectedSet.has(id));
        const spelling = nativeIds.length
          ? beginNativeDecision(nativeIds, decision)
          : null;
        const other = frozenComparison;
        const cachedRefs = referenceKey.getState(live.state) ?? noChanges;
        const transaction = decideSelectedReviewChanges(
          live.state,
          other,
          baseSide,
          decision,
          selectedSet,
          true,
          cachedRefs,
        );
        if (!transaction.docChanged) return false;
        finishNativeDecision(spelling, transaction);
        const hasRefs = cachedRefs.some(
          (change) =>
            !change.overlapsSuggestion &&
            (selectedSet.has(change.item.changeId) ||
              referenceChangeIds(change).some((id) => selectedSet.has(id))),
        );
        live.view.dispatch(
          closeHistory(transaction)
            .setMeta(referenceDecision, hasRefs)
            .setMeta(explicitReviewEdit, true),
        );
        live.view.dispatch(closeHistory(live.state.tr));
        setActionError("");
        return true;
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error));
        return false;
      }
    },
    [
      baseSide,
      beginNativeDecision,
      deciding,
      finishNativeDecision,
      frozenComparison,
    ],
  );

  const renderedChanges = editor
    ? (referenceKey.getState(editor.state) ?? noChanges)
    : noChanges;
  const decisions = editor
    ? kept(editor.state.doc)
    : Object.keys(source.decisions);
  const visibleChanges = useMemo(() => {
    const decided = new Set(decisions);
    return renderedChanges
      .filter(
        (change) =>
          !change.overlapsSuggestion && !decided.has(change.item.changeId),
      )
      .map((change) => change.item);
  }, [renderedChanges, decisions]);
  const decisionsDisabled =
    interaction === "viewing" ||
    previewing ||
    !formatted ||
    busy ||
    sendOpen ||
    Boolean(disk) ||
    copyLocked;
  const editorDoc = editor?.state.doc;
  const workingSource =
    (editorDoc && reviewState(editorDoc).sourceMetadata?.markdown) ??
    draft.markdown;
  const workingMetadata = useMemo(
    () => documentMetadata(workingSource),
    [workingSource],
  );
  const referenceMetadata = useMemo(
    () => (reference === null ? null : documentMetadata(reference)),
    [reference],
  );
  const metadataPending =
    referenceMetadata !== null &&
    !decisions.includes("document-metadata") &&
    workingMetadata.endmatter !== referenceMetadata.endmatter;
  const metadataOld =
    baseSide === "new"
      ? (referenceMetadata ?? workingMetadata)
      : workingMetadata;
  const metadataNew =
    baseSide === "new"
      ? workingMetadata
      : (referenceMetadata ?? workingMetadata);
  const reviewed = editorDoc
    ? reviewedChanges(editorDoc)
    : (source.reviewed ?? []);
  const preview = useMemo(() => {
    if (!editorDoc || view === "changes") return null;
    try {
      const other = frozenComparison;
      const doc = outcomeDocument(
        editorDoc,
        other,
        baseSide,
        view === "accepted" ? "accept" : "reject",
      );
      const metadata =
        reviewState(doc).sourceMetadata ??
        criticMarkdownToEditorState(draft.markdown);
      return {
        doc: reviewDocumentJSON(doc),
        markdown: editorStateToCriticMarkdown(
          reviewDocumentJSON(doc),
          new Map(),
          {
            frontmatter: metadata.frontmatter,
            endmatter: metadata.endmatter,
          },
        ),
        error: "",
      };
    } catch (error) {
      return {
        doc: null,
        markdown: "",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }, [editorDoc, frozenComparison, baseSide, view, draft.markdown]);
  const navigation = useMemo(() => {
    const positions = new Map<string, number>();
    if (metadataPending) positions.set("document-metadata", -1);
    const ignored = new Set(decisions);
    for (const change of renderedChanges) {
      const id = change.item.changeId;
      if (!change.overlapsSuggestion && !ignored.has(id))
        positions.set(id, change.from);
    }
    if (editorDoc) {
      for (const [id, pos] of suggestionPositions(editorDoc))
        positions.set(id, pos);
    }
    return [...positions.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([id]) => id);
  }, [decisions, editorDoc, renderedChanges, metadataPending]);
  const count = navigation.length;
  const explicitActiveIndex = activeChange
    ? navigation.indexOf(activeChange)
    : -1;
  const effectiveActiveIndex =
    explicitActiveIndex >= 0
      ? explicitActiveIndex
      : count > 0
        ? Math.min(Math.max(0, lastActiveIndexRef.current), count - 1)
        : -1;
  const effectiveActiveChange =
    effectiveActiveIndex >= 0
      ? (navigation[effectiveActiveIndex] ?? null)
      : null;
  if (effectiveActiveIndex >= 0) {
    lastActiveIndexRef.current = effectiveActiveIndex;
  }
  const handleActiveChangeSelect = useCallback(
    (id: string | null) => {
      if (!id) return;
      const index = navigation.indexOf(id);
      if (index < 0) return;
      lastActiveIndexRef.current = index;
      setActiveChange(id);
    },
    [navigation],
  );
  const pendingChangeIds = useMemo(() => new Set(navigation), [navigation]);
  const hasReviewColumn =
    hasReviewRail ||
    reviewComments.length > 0 ||
    count > 0 ||
    visibleChanges.length > 0;
  const reviewSurface = useMemo(
    () => ({
      suggestions: visibleChanges,
      disabled: decisionsDisabled,
      activeChangeId: effectiveActiveChange,
      activeChangeFocusNonce,
      onActiveChangeIdChange: handleActiveChangeSelect,
      referenceChanges: renderedChanges,
      pendingChangeIds,
      orderedChangeIds: navigation,
      decisions,
      reviewed: source.reviewed,
      materializedReferences: source.materializedReferences,
      sourceUpdateRef,
      remoteUpdateRef,
      uiDraftStore,
      cleanMarkdown: draft.cleanMarkdown,
      copyLocked,
      markdownFlushRef,
      onMarkdownQueued,
      comments: commentMap,
      onCommentsChange: updateComments,
      onAccept: (id: string) => deciding(id, true),
      onReject: (id: string) => deciding(id, false),
      onDecideMany: decideMany,
      onBlockedSuggestionEdit: () => setBlocked(true),
    }),
    [
      commentMap,
      activeChangeFocusNonce,
      copyLocked,
      decideMany,
      deciding,
      decisions,
      decisionsDisabled,
      draft.cleanMarkdown,
      effectiveActiveChange,
      handleActiveChangeSelect,
      navigation,
      onMarkdownQueued,
      pendingChangeIds,
      renderedChanges,
      source.materializedReferences,
      source.reviewed,
      uiDraftStore,
      updateComments,
      visibleChanges,
    ],
  );
  const persistedDraft = session.draft ?? seed;
  const reviewSaved =
    !markdownQueued &&
    !recoveryPending &&
    !recoveryError &&
    equalRevisionDraft(draft, {
      ...persistedDraft,
      reviewComments: session.draft
        ? (session.reviewComments ?? [])
        : seed.reviewComments,
    });
  const saved =
    reviewSaved &&
    !fileWritePending &&
    (!destination || destination === session.savedPath) &&
    !writePaused &&
    !session.targetChanged;
  const filename = pathLeaf(destination ?? (sourcePath || "Untitled.md"));

  const findChangeElement = useCallback((id: string): HTMLElement | null => {
    const root = documentRef.current;
    if (!root) return null;
    const anchors = [
      ...root.querySelectorAll<HTMLElement>("[data-critic-change-id]"),
    ].filter((anchor) => anchor.dataset.criticChangeId === id);
    const visibleAnchor =
      anchors.find((anchor) => anchor.getBoundingClientRect().height > 0) ??
      anchors[0];
    if (visibleAnchor) return visibleAnchor;
    const blockAnchor = [
      ...root.querySelectorAll<HTMLElement>("[data-critic-block]"),
    ].find((element) => readCriticBlockChange(element)?.changeId === id);
    if (blockAnchor) return blockAnchor;
    return root.querySelector<HTMLElement>(
      `[data-review-rail-anchor="${CSS.escape(id)}"]`,
    );
  }, []);

  const isElementInReadingBand = useCallback((element: HTMLElement | null) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const headerBottom =
      (headerRef.current?.getBoundingClientRect().bottom ?? 0) + 8;
    const barTop =
      (reviewBarRef.current?.getBoundingClientRect().top ??
        window.innerHeight) - 12;
    if (rect.height > Math.max(0, barTop - headerBottom)) {
      return rect.top >= headerBottom && rect.top <= barTop;
    }
    return rect.top >= headerBottom && rect.bottom <= barTop;
  }, []);

  const scrollToChange = useCallback(
    (id: string, options?: { onlyIfOutsideBand?: boolean }) => {
      const target = findChangeElement(id);
      if (!target) return;
      if (options?.onlyIfOutsideBand && isElementInReadingBand(target)) return;
      const top =
        target.getBoundingClientRect().top +
        window.scrollY -
        (headerRef.current?.offsetHeight ?? 0) -
        16;
      window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
    },
    [findChangeElement, isElementInReadingBand],
  );

  function navigate(direction: -1 | 1) {
    if (!count) return;
    let targetIndex: number;
    const firstChange = navigation[0];
    if (
      direction === 1 &&
      activeChange === null &&
      firstChange !== undefined &&
      !isElementInReadingBand(findChangeElement(firstChange))
    ) {
      targetIndex = 0;
    } else {
      targetIndex = (effectiveActiveIndex + direction + count) % count;
    }
    const id = navigation[targetIndex];
    if (!id) return;
    lastActiveIndexRef.current = targetIndex;
    setActiveChange(id);
    setActiveChangeFocusNonce((current) => current + 1);
    scrollToChange(id);
  }

  function jumpToCurrentChange() {
    if (!effectiveActiveChange) return;
    setActiveChange(effectiveActiveChange);
    setActiveChangeFocusNonce((current) => current + 1);
    scrollToChange(effectiveActiveChange);
  }

  function decideCurrent(decision: ReviewDecision) {
    if (!effectiveActiveChange || decisionsDisabled) return;
    const currentId = effectiveActiveChange;
    const nextIndex =
      effectiveActiveIndex + 1 < count ? effectiveActiveIndex : 0;
    lastActiveIndexRef.current = nextIndex;
    pendingScrollToActiveRef.current = true;
    decidedIdRef.current = currentId;
    if (!deciding(currentId, decision === "accept")) {
      pendingScrollToActiveRef.current = false;
      decidedIdRef.current = null;
    }
  }

  useEffect(() => {
    if (!pendingScrollToActiveRef.current) return;
    if (decidedIdRef.current && navigation.includes(decidedIdRef.current)) {
      return;
    }
    pendingScrollToActiveRef.current = false;
    decidedIdRef.current = null;
    if (!effectiveActiveChange) {
      setActiveChange(null);
      return;
    }
    setActiveChange(effectiveActiveChange);
    setActiveChangeFocusNonce((current) => current + 1);
    const id = effectiveActiveChange;
    const frame = requestAnimationFrame(() =>
      scrollToChange(id, { onlyIfOutsideBand: true }),
    );
    return () => cancelAnimationFrame(frame);
  }, [effectiveActiveChange, navigation, scrollToChange]);

  function revealReopenedPassage() {
    const passage = reopenedPassage.current;
    reopenedPassage.current = null;
    if (!passage || !editor || editor.isDestroyed || !formatted) return;
    const offset = (headerRef.current?.offsetHeight ?? 0) + 16;
    const position = Math.min(passage.position, editor.state.doc.content.size);
    const resolved = editor.state.doc.resolve(position);
    const yamlPosition =
      resolved.parent.type.name === "yamlFrontmatter"
        ? resolved.before()
        : resolved.nodeAfter?.type.name === "yamlFrontmatter"
          ? position
          : null;
    const yaml =
      yamlPosition === null ? null : editor.view.nodeDOM(yamlPosition);
    // YAML's visible fences and padding sit outside its text coordinates.
    const top = passage.metadata
      ? (documentRef.current
          ?.querySelector<HTMLElement>(
            '[data-review-rail-anchor="document-metadata"]',
          )
          ?.getBoundingClientRect().top ?? 0)
      : yaml instanceof HTMLElement
        ? yaml.getBoundingClientRect().top
        : editor.view.coordsAtPos(position).top;
    window.scrollTo({
      top: Math.max(0, top + window.scrollY - offset),
      behavior: "instant",
    });
  }

  const reportError = (error: unknown) =>
    setActionError(error instanceof Error ? error.message : String(error));
  async function save() {
    setBusy(true);
    setActionError("");
    try {
      await run("sync", currentDraft());
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    setBusy(true);
    setActionError("");
    try {
      await run("send", currentDraft(), { comment: comment.trim() });
      setSendOpen(false);
      setComment("");
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  const canPasteMarkdown =
    formatted && !previewing && interaction !== "viewing";
  const pasteDisabled = decisionsDisabled || !editor;
  async function pasteMarkdown() {
    if (pasteDisabled || !editor || !editor.isEditable) return;
    setMoreOpen(false);
    setActionError("");
    syncBrowserTextSelection(editor);
    const target = editor.state;
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      if (!editor.isDestroyed) setManualPaste({ text: "", target });
      return;
    }
    if (!pasteAtSelection(editor, target, text, editableMarkdownOptions))
      setActionError(changedPasteTarget);
  }

  useEffect(() => {
    if (pasteDisabled || !editor || editor.isDestroyed) return;
    const dom = editor.view.dom;
    const onPaste = (event: KeyboardEvent) => {
      if (
        event.code !== "KeyV" ||
        !event.altKey ||
        event.shiftKey ||
        event.getModifierState("AltGraph") ||
        event.metaKey !== isApplePlatform() ||
        event.ctrlKey === isApplePlatform() ||
        event.isComposing ||
        event.defaultPrevented
      )
        return;
      event.preventDefault();
      void pasteMarkdown();
    };
    dom.addEventListener("keydown", onPaste);
    return () => dom.removeEventListener("keydown", onPaste);
  });

  useEffect(() => {
    const onSave = (event: KeyboardEvent) => {
      if (!isSaveShortcut(event)) return;
      event.preventDefault();
      if (!busy && !sendOpen && !disk && !writePaused) void save();
    };
    document.addEventListener("keydown", onSave);
    return () => document.removeEventListener("keydown", onSave);
  });

  const fileState = liveConflict
    ? "Review update"
    : saved
      ? destination
        ? "Saved to file"
        : "Not saved to a file"
      : session.targetChanged
        ? "File changed"
        : writePaused
          ? "Paused"
          : "Saving…";
  const secondaryTools = (measuring = false, overflow = false) => {
    const show = (index: number) =>
      measuring || (overflow ? index >= visibleTools : index < visibleTools);
    return (
      <>
        {(show(0) || show(1) || show(2)) && (
          <div
            className="revision-tool-group"
            role="group"
            aria-label="Document view"
          >
            {show(0) && (
              <TipButton
                tip={
                  formatted
                    ? "Show full Markdown source, including suggestions and comments. Source editing requires Edit mode."
                    : "Show the formatted document."
                }
                data-testid={measuring ? undefined : "revision-format"}
                data-toolbar-secondary={measuring ? "format" : undefined}
                aria-label={
                  formatted ? "Show Markdown" : "Show formatted document"
                }
                aria-pressed={!formatted}
                size="icon"
                variant="ghost"
                onClick={() => {
                  setMoreOpen(false);
                  setSourceReading(captures.current() ?? null);
                  if (formatted) currentDraft();
                  setPreferences({ formatted: !formatted });
                }}
              >
                <FileCode2 aria-hidden="true" />
              </TipButton>
            )}
            {show(1) && (
              <TipButton
                tip={
                  previewing
                    ? "Copy the visible outcome preview as Markdown."
                    : "Copy Markdown without pending suggestions or comments."
                }
                aria-label="Copy Markdown"
                data-testid={measuring ? undefined : "revision-copy"}
                data-toolbar-secondary={measuring ? "copy" : undefined}
                variant="ghost"
                size="icon"
                onClick={() => {
                  const draft = previewing ? null : currentDraft();
                  void copyRevisionMarkdown(
                    previewing
                      ? (preview?.markdown ?? "")
                      : (draft?.cleanMarkdown ?? draft?.markdown ?? ""),
                  ).then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1400);
                  }, reportError);
                }}
              >
                {copied ? <Check /> : <Copy />}
              </TipButton>
            )}
            {show(2) && (
              <TipButton
                tip="Choose an accepted version or the current file on disk to download."
                aria-label="Download Markdown"
                data-testid={measuring ? undefined : "revision-download"}
                data-toolbar-secondary={measuring ? "download" : undefined}
                variant="ghost"
                size="icon"
                onClick={() => {
                  setMoreOpen(false);
                  setDownloadOpen(true);
                }}
              >
                <Download />
              </TipButton>
            )}
          </div>
        )}
        {show(3) && (
          <TipButton
            tip="Inspect reviewed changes and reopen a decision."
            aria-label="History"
            data-testid={measuring ? undefined : "revision-reviewed"}
            data-toolbar-secondary={measuring ? "history" : undefined}
            variant="ghost"
            disabled={!reviewed.length}
            onClick={() => {
              setMoreOpen(false);
              setHistoryOpen(true);
            }}
          >
            History{reviewed.length ? ` (${reviewed.length})` : ""}
          </TipButton>
        )}
        {buttonHandoff && show(4) && (
          <div
            className="revision-tool-group"
            aria-label="Send feedback"
            role="group"
          >
            <TipButton
              tip="Send a snapshot and comments to the agent. This does not write a file."
              data-testid={measuring ? undefined : "revision-send"}
              data-toolbar-secondary={measuring ? "send" : undefined}
              variant="outline"
              disabled={busy || reviewChanged}
              onClick={() => {
                setMoreOpen(false);
                setActionError("");
                setSendOpen(true);
              }}
            >
              Send feedback
            </TipButton>
          </div>
        )}
        {canPasteMarkdown && show(buttonHandoff ? 5 : 4) && (
          <TipButton
            tip={
              isApplePlatform()
                ? "Paste Markdown (Cmd+Option+V)"
                : "Paste Markdown (Ctrl+Alt+V)"
            }
            aria-label="Paste Markdown"
            aria-keyshortcuts="Control+Alt+V Meta+Alt+V"
            data-testid={measuring ? undefined : "revision-paste-markdown"}
            data-toolbar-secondary={measuring ? "paste" : undefined}
            variant="ghost"
            size={overflow ? "default" : "icon"}
            disabled={pasteDisabled}
            onClick={() => void pasteMarkdown()}
          >
            <ClipboardPaste />
            {overflow && "Paste Markdown"}
          </TipButton>
        )}
      </>
    );
  };
  const showReviewBar = formatted && !previewing && count > 0;
  function changeMode(mode: DocumentInteractionMode) {
    currentDraft();
    setPreferences({ interaction: mode });
    setBlocked(false);
  }
  useDocsShortcuts({
    history: reviewed.length
      ? () => {
          setMoreOpen(false);
          setHistoryOpen(true);
        }
      : undefined,
    mode: previewing ? undefined : changeMode,
    navigate: showReviewBar ? navigate : undefined,
    review: showReviewBar ? jumpToCurrentChange : undefined,
  });
  const conflictBanner = liveConflict && (
    <RevisionConflictBanner
      conflict={liveConflict}
      local={draft}
      disabled={copyLocked}
      viewLabel={
        previewing ? (view === "accepted" ? "Final" : "Original") : undefined
      }
      onResolve={resolveConflict}
      onSaveSeparately={() => {
        setAttentionOpen(false);
        setCopyOpen(true);
      }}
      onRetry={retrySync}
      onReload={reloadFromFile}
      onRecover={recoverPublication}
      onRecreate={recreateFile}
      onInspect={
        destination
          ? () => {
              setAttentionOpen(false);
              void inspect().then(setDisk, reportError);
            }
          : undefined
      }
    />
  );
  const conflictExplainsObservation =
    liveConflict?.kind === "file" &&
    (liveConflict.state?.disk?.availability === "unobservable" ||
      (liveConflict.state?.disk?.availability === "available" &&
        liveConflict.state.disk.observation === "unobservable"));
  return (
    <RevisionUiDraftContext.Provider value={uiDraftStore}>
      <TooltipProvider delay={300}>
        <header
          className="revision-header comparison-header-bar"
          ref={headerRef}
          data-testid="revision-header"
        >
          <div
            className="revision-header-inner"
            ref={toolbarContainerRef}
            data-compact-tools={compactTools}
            data-visible-tools={visibleTools}
          >
            <div className="revision-identity" data-testid="revision-identity">
              <div className="revision-title-copy">
                <h1 data-testid="revision-path" title={initial.title}>
                  {initial.title}
                </h1>
                {reference !== null && (
                  <div className="revision-version-labels">
                    <span
                      data-testid="revision-before-label"
                      title={beforePath ?? beforeLabel}
                    >
                      {beforeLabel}
                    </span>
                    <span aria-hidden="true">→</span>
                    <span
                      data-testid="revision-after-label"
                      title={afterPath ?? afterLabel}
                    >
                      {afterLabel}
                    </span>
                  </div>
                )}
              </div>
              <Popover open={detailsOpen} onOpenChange={setDetailsOpen}>
                <PopoverTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Review details"
                      data-testid="revision-details"
                      title="Review details and file paths"
                    />
                  }
                >
                  <Info aria-hidden="true" />
                </PopoverTrigger>
                <PopoverContent
                  align="start"
                  collisionPadding={8}
                  aria-label="Review details"
                  data-testid="revision-details-content"
                >
                  <p className="mb-3 font-semibold">{initial.title}</p>
                  <dl className="revision-details-list">
                    {reference !== null && (
                      <>
                        <dt>{beforeLabel}</dt>
                        <dd data-testid="revision-details-before">
                          {beforePath ?? "Text supplied by the agent"}
                        </dd>
                      </>
                    )}
                    <dt>{afterLabel}</dt>
                    <dd data-testid="revision-details-after">
                      {afterPath ?? "Text supplied by the agent"}
                    </dd>
                    <dt>Autosave</dt>
                    <dd data-testid="revision-details-autosave">
                      {destination ??
                        "Not saved to a file. Your review is saved for the agent."}
                    </dd>
                  </dl>
                  <Button
                    className="mt-3 min-h-11"
                    variant="outline"
                    data-testid="revision-recovery-copies"
                    onClick={() => {
                      setDetailsOpen(false);
                      setRecoveryOpen(true);
                    }}
                  >
                    Recovery copies
                    {session.recoveryCheckpoints?.length
                      ? ` (${session.recoveryCheckpoints.length})`
                      : ""}
                  </Button>
                </PopoverContent>
              </Popover>
              <KeyboardShortcuts />
              {liveConflict ? (
                <Button
                  className="min-h-11 shrink-0"
                  variant="outline"
                  data-testid="revision-update-attention"
                  aria-haspopup="dialog"
                  aria-expanded={attentionOpen}
                  onClick={() => setAttentionOpen(true)}
                >
                  <span
                    role="status"
                    data-testid="revision-file-status"
                    aria-label={fileState}
                  >
                    Review update
                  </span>
                </Button>
              ) : (
                <span
                  className="revision-file-status"
                  data-testid="revision-file-status"
                  role="status"
                  aria-label={fileState}
                  title={
                    saved
                      ? destination
                        ? `Saved to ${destination}`
                        : "Not saved to a file. Your review is saved for the agent."
                      : fileState
                  }
                >
                  {saved ? <Check aria-hidden="true" /> : fileState}
                </span>
              )}
            </div>
            <div className="revision-tools" ref={toolsRef}>
              <Select<DocumentInteractionMode>
                value={interaction}
                onValueChange={(mode) => {
                  if (
                    mode !== "editing" &&
                    mode !== "suggesting" &&
                    mode !== "viewing"
                  )
                    return;
                  changeMode(mode);
                }}
              >
                <SelectTrigger
                  data-toolbar-primary
                  data-testid="revision-mode"
                  aria-label="Editing mode"
                  className="revision-mode-select"
                  disabled={previewing}
                  title={
                    blocked
                      ? "This edit could not be recorded as a suggestion. Try again, or use Edit."
                      : "Read without editing, edit directly, or suggest changes for review."
                  }
                >
                  <SelectValue>
                    {interaction === "suggesting"
                      ? "Suggest"
                      : interaction === "viewing"
                        ? "Read"
                        : "Edit"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem
                    value="viewing"
                    label="Read"
                    data-testid="revision-mode-read"
                    className="min-h-11 text-sm"
                  >
                    <SelectItemText>Read</SelectItemText>
                  </SelectItem>
                  <SelectItem
                    value="editing"
                    label="Edit"
                    data-testid="revision-mode-edit"
                    className="min-h-11 text-sm"
                  >
                    <SelectItemText>Edit</SelectItemText>
                  </SelectItem>
                  <SelectItem
                    value="suggesting"
                    label="Suggest"
                    data-testid="revision-mode-suggest"
                    className="min-h-11 text-sm"
                  >
                    <SelectItemText>Suggest</SelectItemText>
                  </SelectItem>
                </SelectContent>
              </Select>
              <Select<RevisionView>
                value={view}
                onValueChange={(next) => {
                  if (
                    next !== "changes" &&
                    next !== "accepted" &&
                    next !== "rejected"
                  )
                    return;
                  setSourceReading(captures.current() ?? null);
                  currentDraft();
                  setPreferences({ view: next });
                  setMoreOpen(false);
                }}
              >
                <SelectTrigger
                  data-toolbar-primary
                  data-testid="revision-view"
                  aria-label="Document view"
                  className="revision-mode-select"
                  title="Preview the original or final document without changing the review or file."
                >
                  <SelectValue>
                    {view === "accepted"
                      ? "Final"
                      : view === "rejected"
                        ? "Original"
                        : "Changes"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem
                    value="changes"
                    data-testid="revision-view-changes"
                    label="Changes"
                    className="min-h-11 text-sm"
                  >
                    <SelectItemText>Changes</SelectItemText>
                  </SelectItem>
                  <SelectItem
                    value="rejected"
                    data-testid="revision-view-rejected"
                    label="Original"
                    className="min-h-11 text-sm"
                  >
                    <SelectItemText>Original</SelectItemText>
                  </SelectItem>
                  <SelectItem
                    value="accepted"
                    data-testid="revision-view-accepted"
                    label="Final"
                    className="min-h-11 text-sm"
                  >
                    <SelectItemText>Final</SelectItemText>
                  </SelectItem>
                </SelectContent>
              </Select>
              <div
                data-toolbar-primary
                className="revision-tool-group"
                aria-label="Document history"
                role="group"
              >
                <TipButton
                  tip="Undo document edit or review choice"
                  aria-label="Undo"
                  data-testid="revision-undo"
                  variant="ghost"
                  size="icon"
                  disabled={
                    !editor ||
                    previewing ||
                    interaction === "viewing" ||
                    busy ||
                    copyLocked ||
                    undoDepth(editor.state) === 0
                  }
                  onClick={() => editor?.commands.undo()}
                >
                  <Undo2 />
                </TipButton>
                <TipButton
                  tip="Redo document edit or review choice"
                  aria-label="Redo"
                  data-testid="revision-redo"
                  variant="ghost"
                  size="icon"
                  disabled={
                    !editor ||
                    previewing ||
                    interaction === "viewing" ||
                    busy ||
                    copyLocked ||
                    redoDepth(editor.state) === 0
                  }
                  onClick={() => editor?.commands.redo()}
                >
                  <Redo2 />
                </TipButton>
              </div>
              {secondaryTools()}
              {compactTools && (
                <Popover open={moreOpen} onOpenChange={setMoreOpen}>
                  <PopoverTrigger
                    render={
                      <Button
                        variant="outline"
                        aria-label="More actions"
                        data-testid="revision-more"
                        className="revision-more-button"
                      />
                    }
                  >
                    <MoreHorizontal />
                    <span className="revision-more-label">More</span>
                  </PopoverTrigger>
                  <PopoverContent
                    className="revision-more-actions"
                    data-testid="revision-more-actions"
                    aria-label="More actions"
                  >
                    {secondaryTools(false, true)}
                  </PopoverContent>
                </Popover>
              )}
            </div>
            <div className="revision-toolbar-measure" aria-hidden="true" inert>
              <div
                className="revision-tools revision-measured-tools"
                ref={measuredToolsRef}
              >
                <div className="revision-tool-group" />
                {secondaryTools(true)}
                <Button
                  variant="outline"
                  data-toolbar-overflow
                  className="revision-more-button"
                >
                  <MoreHorizontal />
                  <span className="revision-more-label">More</span>
                </Button>
              </div>
            </div>
          </div>
        </header>
        <main
          className={cn(
            "revision-page comparison-page",
            showReviewBar && "revision-page--with-review-bar",
          )}
          data-testid="revision-page"
        >
          {(recoveryError || (actionError && !sendOpen)) && (
            <p
              role="alert"
              className="comparison-error"
              data-testid="revision-error"
            >
              {actionError || recoveryError}
            </p>
          )}
          {browserRecoveryWarning && (
            <p
              role="status"
              className="comparison-conflict text-sm"
              data-testid="revision-browser-recovery-warning"
            >
              {browserRecoveryWarning}
            </p>
          )}
          {!attentionOpen && conflictBanner}
          {session.fileObservationWarning && !conflictExplainsObservation && (
            <p
              role="status"
              className="comparison-conflict text-sm"
              data-testid="revision-file-observation-warning"
            >
              {session.fileObservationWarning}
            </p>
          )}
          {syncNotice && (
            <div role="status" className="comparison-error">
              {syncNotice}
              {syncNotice.includes("Recovery copies") && (
                <Button
                  className="ml-2 min-h-11"
                  variant="outline"
                  onClick={() => setRecoveryOpen(true)}
                >
                  Recovery copies
                </Button>
              )}
            </div>
          )}
          {orphans.length > 0 && (
            <section className="comparison-conflict">
              <p>
                This work may still be open in another tab. A quiet tab has
                recoverable edits.
              </p>
              <Button
                className="min-h-11"
                variant="outline"
                onClick={() => setRecoveryOpen(true)}
                data-testid="revision-browser-recovery-inspect"
              >
                Inspect recoverable work
              </Button>
            </section>
          )}
          <div ref={documentRef}>
            <div hidden={!formatted || previewing}>
              {metadataPending && (
                <section
                  className="revision-metadata-change"
                  data-testid="revision-metadata"
                  data-review-rail-anchor="document-metadata"
                >
                  <h2>Document metadata</h2>
                  <p>Document endmatter changed between these versions.</p>
                  <div className="revision-metadata-versions">
                    <div>
                      <strong>Before</strong>
                      <pre>
                        {[metadataOld.endmatter].filter(Boolean).join("\n") ||
                          "No metadata"}
                      </pre>
                    </div>
                    <div>
                      <strong>After</strong>
                      <pre>
                        {[metadataNew.endmatter].filter(Boolean).join("\n") ||
                          "No metadata"}
                      </pre>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <Button
                      data-testid="revision-metadata-accept"
                      disabled={decisionsDisabled}
                      onClick={() => deciding("document-metadata", true)}
                    >
                      Keep
                    </Button>
                    <Button
                      variant="outline"
                      data-testid="revision-metadata-reject"
                      disabled={decisionsDisabled}
                      onClick={() => deciding("document-metadata", false)}
                    >
                      Revert
                    </Button>
                  </div>
                </section>
              )}
              <RichTextEditorSurface
                page={page}
                activeDocumentPath={sourcePath ? pathLeaf(sourcePath) : null}
                selected
                layout="default"
                focusRequestKey={null}
                sourceMarkdown={source.markdown}
                onMarkdownChange={changeMarkdown}
                interactionMode={previewing ? "viewing" : interaction}
                beforeNavigate={async () => {
                  try {
                    currentDraft();
                    return await flush();
                  } catch (error) {
                    reportError(error);
                    return false;
                  }
                }}
                backend={backend}
                onEditorReady={receiveEditor}
                onCommentRailPresenceChange={setHasReviewRail}
                reserveReviewColumn={hasReviewColumn}
                editableReview={reviewSurface}
              />
              {(commentHistory.current.past.length > 0 ||
                commentHistory.current.future.length > 0) && (
                <div
                  className="revision-comment-history"
                  role="group"
                  aria-label="Comment history"
                >
                  <MessageSquare
                    aria-hidden="true"
                    className="size-3.5 text-muted-foreground"
                  />
                  <TipButton
                    tip="Undo comment change"
                    aria-label="Undo comment change"
                    data-testid="revision-comment-undo"
                    variant="ghost"
                    size="icon"
                    disabled={!commentHistory.current.past.length}
                    onClick={() => moveCommentHistory("past")}
                  >
                    <Undo2 />
                  </TipButton>
                  <TipButton
                    tip="Redo comment change"
                    aria-label="Redo comment change"
                    data-testid="revision-comment-redo"
                    variant="ghost"
                    size="icon"
                    disabled={!commentHistory.current.future.length}
                    onClick={() => moveCommentHistory("future")}
                  >
                    <Redo2 />
                  </TipButton>
                </div>
              )}
            </div>
            {previewing && (
              <div data-testid="revision-preview">
                <p className="revision-preview-label" role="status">
                  {view === "accepted" ? "Final" : "Original"} · Read-only
                  preview
                </p>
                {preview?.error && <p role="alert">{preview.error}</p>}
                {reviewed.some((change) => change.stale) && (
                  <p className="revision-preview-label">
                    Some older decisions cannot be replayed because their
                    passages changed.
                  </p>
                )}
                {formatted && preview?.doc && (
                  <RichTextEditorSurface
                    page={{ ...page, id: `${page.id}-preview` }}
                    activeDocumentPath={
                      previewPath ? pathLeaf(previewPath) : null
                    }
                    selected
                    layout="default"
                    focusRequestKey={null}
                    sourceMarkdown={preview.markdown}
                    onMarkdownChange={() => {}}
                    interactionMode="viewing"
                    backend={previewBackend}
                    reserveReviewColumn={hasReviewColumn}
                    controlledReview={{
                      doc: preview.doc,
                      suggestions: [],
                      comments: new Map(),
                      blockHighlights: [],
                      canDecide: false,
                      disabled: true,
                      acceptLabel: "Keep",
                      rejectLabel: "Revert",
                      onAccept: () => {},
                      onReject: () => {},
                      onCreateComment: () => null,
                      onUpdateComment: () => {},
                      onDeleteComment: () => {},
                    }}
                  />
                )}
              </div>
            )}
            {!formatted && (
              <>
                <div hidden={previewing}>
                  <div
                    className={cn(
                      "review-layout-grid",
                      !hasReviewColumn && "review-layout-grid--centered",
                    )}
                  >
                    <div
                      className="review-layout-main revision-markdown"
                      data-comparison-anchor="unit-0"
                    >
                      <MarkdownCodeEditor
                        key="working-source"
                        sourceHistory={{
                          undo: () => {
                            if (
                              !previewing &&
                              interaction !== "viewing" &&
                              !busy &&
                              !disk &&
                              !sendOpen
                            )
                              editor?.commands.undo();
                          },
                          redo: () => {
                            if (
                              !previewing &&
                              interaction !== "viewing" &&
                              !busy &&
                              !disk &&
                              !sendOpen
                            )
                              editor?.commands.redo();
                          },
                        }}
                        readingPosition={previewing ? null : sourceReading}
                        testId="revision-markdown"
                        className="revision-source-text"
                        value={draft.markdown}
                        onCompositionEnd={() => {
                          if (liveConflict?.kind === "waiting")
                            void retrySync().catch(reportError);
                        }}
                        readOnly={
                          previewing || interaction !== "editing" || copyLocked
                        }
                        onChange={(next) => {
                          if (!previewing && interaction === "editing")
                            sourceUpdateRef.current?.(
                              next,
                              readDraft().markdown,
                            );
                        }}
                      />
                      {interaction === "suggesting" && (
                        <p className="text-sm text-muted-foreground">
                          Switch to Edit to change Markdown source. Suggest in
                          the formatted document.
                        </p>
                      )}
                    </div>
                  </div>
                </div>
                {previewing && (
                  <div
                    className={cn(
                      "review-layout-grid",
                      !hasReviewColumn && "review-layout-grid--centered",
                    )}
                  >
                    <div
                      className="review-layout-main revision-markdown"
                      data-comparison-anchor="unit-0"
                    >
                      <MarkdownCodeEditor
                        key="outcome-source"
                        readingPosition={sourceReading}
                        testId="revision-preview-markdown"
                        className="revision-source-text"
                        value={preview?.markdown ?? ""}
                        readOnly
                        onChange={() => {}}
                      />
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
          <RevisionOutdatedFeedback draft={draft} />
        </main>
        {showReviewBar ? (
          <RevisionReviewBar
            barRef={reviewBarRef}
            currentIndex={effectiveActiveIndex}
            total={count}
            canDecide={interaction !== "viewing"}
            disabled={decisionsDisabled}
            onPrevious={() => navigate(-1)}
            onNext={() => navigate(1)}
            onJumpToCurrent={jumpToCurrentChange}
            onAcceptCurrent={() => decideCurrent("accept")}
            onRejectCurrent={() => decideCurrent("reject")}
            onAcceptAll={() => decideAll("accept")}
            onRejectAll={() => decideAll("reject")}
            onShortcutKeyDown={(event) => {
              const decision = reviewShortcut(event.nativeEvent);
              if (!decision || decisionsDisabled) return;
              event.preventDefault();
              if (!event.repeat) decideCurrent(decision);
            }}
          />
        ) : (
          <span className="sr-only" data-testid="revision-pending">
            {count || ""}
          </span>
        )}
        <Dialog
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          onOpenChangeComplete={(open) => {
            if (!open) revealReopenedPassage();
          }}
        >
          <DialogContent
            className="max-w-2xl"
            data-testid="revision-reviewed-dialog"
          >
            <DialogTitle>History</DialogTitle>
            <DialogDescription>
              Inspect previous decisions. Reopen a change to review it again;
              unrelated edits stay in place.
            </DialogDescription>
            <div className="revision-reviewed-list">
              {reviewed.map((change) => (
                <section
                  key={change.id}
                  className="revision-reviewed-item"
                  data-testid="revision-reviewed-entry"
                >
                  <strong>
                    {change.decision === "accept" ? "Accepted" : "Rejected"}
                  </strong>
                  {change.oldText && (
                    <p>
                      <span className="text-muted-foreground">Before: </span>
                      {change.oldText}
                    </p>
                  )}
                  {change.newText && (
                    <p>
                      <span className="text-muted-foreground">After: </span>
                      {change.newText}
                    </p>
                  )}
                  {change.stale && (
                    <p className="text-sm text-muted-foreground">
                      This passage was edited after the decision. Reopening
                      would overwrite those edits.
                    </p>
                  )}
                  <Button
                    variant="outline"
                    disabled={change.stale || decisionsDisabled}
                    data-testid="revision-reopen-change"
                    onClick={() => {
                      if (!editor) return;
                      const transaction = reopenReviewedChange(
                        editor.state,
                        change.id,
                      );
                      if (!transaction) {
                        setActionError(
                          "This passage changed. Your newer edits have been preserved.",
                        );
                        return;
                      }
                      reopenedPassage.current = {
                        position: transaction.mapping.map(
                          change.guard.from,
                          -1,
                        ),
                        metadata: Boolean(change.metadata),
                      };
                      editor.view.dispatch(
                        closeHistory(transaction)
                          .setMeta(referenceDecision, true)
                          .setMeta(explicitReviewEdit, true),
                      );
                      editor.view.dispatch(closeHistory(editor.state.tr));
                      setHistoryOpen(false);
                    }}
                  >
                    Reopen change
                  </Button>
                </section>
              ))}
            </div>
          </DialogContent>
        </Dialog>
        <Dialog
          open={disk !== null}
          onOpenChange={(open) => {
            if (!open) setDisk(null);
          }}
        >
          <DialogContent className="max-w-2xl">
            <DialogTitle>{disk?.path}</DialogTitle>
            <DialogDescription className="sr-only">
              The current Markdown on disk.
            </DialogDescription>
            <pre
              data-testid="revision-disk-version"
              className="max-h-[55vh] overflow-auto whitespace-pre-wrap rounded border p-3"
            >
              {disk?.markdown ?? "This file is missing."}
            </pre>
          </DialogContent>
        </Dialog>
        <Dialog
          open={buttonHandoff && sendOpen}
          onOpenChange={(open) => {
            if (!busy) setSendOpen(open);
          }}
        >
          <DialogContent>
            <DialogTitle>Send feedback</DialogTitle>
            <DialogDescription className="sr-only">
              Send the current review without writing to disk.
            </DialogDescription>
            <Textarea
              data-testid="revision-feedback"
              aria-label="Overall comment"
              placeholder="Add an overall comment (optional)"
              value={comment}
              onChange={(event) => setComment(event.target.value)}
            />
            {actionError && (
              <p role="alert" className="text-destructive">
                {actionError}
              </p>
            )}
            <DialogFooter>
              <Button
                data-testid="revision-send-confirm"
                title="Send the current snapshot without writing the file"
                disabled={busy}
                onClick={() => void send()}
              >
                Send snapshot
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <div className="sr-only" role="status">
          {copied
            ? "Markdown copied."
            : session.feedback
              ? "Feedback sent."
              : ""}
        </div>
        <Dialog
          open={manualPaste !== null}
          onOpenChange={(open) => {
            if (!open) setManualPaste(null);
          }}
        >
          <DialogContent finalFocus={false}>
            <DialogHeader>
              <DialogTitle>Paste Markdown</DialogTitle>
              <DialogDescription>
                Paste your Markdown below to insert it as formatted text.
              </DialogDescription>
            </DialogHeader>
            <Textarea
              aria-label="Markdown"
              className="max-h-[40dvh] text-base md:text-base"
              data-testid="paste-markdown-text"
              value={manualPaste?.text ?? ""}
              onChange={(event) => {
                if (manualPaste)
                  setManualPaste({ ...manualPaste, text: event.target.value });
              }}
            />
            {manualPaste?.error && (
              <p
                data-testid="paste-markdown-error"
                role="alert"
                className="text-destructive"
              >
                {manualPaste.error}
              </p>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => setManualPaste(null)}>
                Cancel
              </Button>
              <Button
                data-testid="paste-markdown-apply"
                disabled={
                  !manualPaste?.text ||
                  pasteDisabled ||
                  Boolean(manualPaste.error)
                }
                onClick={() => {
                  if (!editor || !manualPaste) return;
                  if (
                    pasteAtSelection(
                      editor,
                      manualPaste.target,
                      manualPaste.text,
                      editableMarkdownOptions,
                    )
                  )
                    setManualPaste(null);
                  else
                    setManualPaste({
                      ...manualPaste,
                      error: changedPasteTarget,
                    });
                }}
              >
                Insert
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <RevisionDownloadDialog
          open={downloadOpen}
          onOpenChange={setDownloadOpen}
          filePath={downloadFilePath}
          onAccepted={() => {
            currentDraft();
            const current = ownEditor.current?.state.doc;
            if (!current)
              throw new Error("The document is still loading. Try again.");
            const other = frozenComparison;
            downloadRevisionMarkdown(
              acceptedRevisionDownload(current, other, baseSide),
              filename,
            );
          }}
          onDisk={(signal) =>
            downloadRevisionDiskFile(
              session.id,
              downloadFilePath ? pathLeaf(downloadFilePath) : filename,
              signal,
            )
          }
        />
        <RevisionSaveCopyDialog
          open={copyOpen}
          onOpenChange={setCopyOpen}
          inspect={inspectCopy}
          save={saveCopy}
          unlock={() => setCopyLocked(false)}
          checkStatus={checkCopyStatus}
          onSavedResultShown={acknowledgeCopyResult}
          viewLabel={
            previewing
              ? view === "accepted"
                ? "Final"
                : "Original"
              : undefined
          }
        />
        <Dialog
          open={Boolean(attentionOpen && liveConflict)}
          onOpenChange={setAttentionOpen}
        >
          <DialogContent
            data-testid="revision-update-dialog"
            className="max-w-4xl"
          >
            <DialogTitle>Review update</DialogTitle>
            <DialogDescription>
              Inspect the waiting update and choose what to keep. Your working
              draft and unfinished feedback stay here.
            </DialogDescription>
            {attentionOpen && conflictBanner}
          </DialogContent>
        </Dialog>
        <RevisionRecoveryDialog
          open={recoveryOpen}
          onOpenChange={setRecoveryOpen}
          copies={session.recoveryCheckpoints ?? []}
          orphans={orphans}
          onInspect={inspectRecovery}
          onInspectOrphan={inspectOrphan}
          onClaimOrphan={restoreOrphan}
          onDismissOrphan={dismissOrphan}
          onRestore={restoreRecoveryUi}
        />
      </TooltipProvider>
    </RevisionUiDraftContext.Provider>
  );
}
