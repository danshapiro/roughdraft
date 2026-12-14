import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createNavigationMatcher } from "./docs-shortcuts";
import type { CommentThreadRailItem } from "./document-comments";
import { currentBrowserTextSelection } from "./review-selection";
import type { ReferenceChange } from "./revision-reference";

type NavigationThread = Pick<
  CommentThreadRailItem,
  "rootCommentId" | "commentIds"
>;
type Range = { from: number; to: number };

// A thread can span multiple text nodes. Compare document positions, not rail
// coordinates: two independent comments can start on the same line.
function commentDestination(
  editor: Editor,
  threads: NavigationThread[],
  references: readonly ReferenceChange[],
  current: string | undefined,
  direction: "n" | "p" | "e",
) {
  const roots = new Map<string, string>();
  for (const thread of threads)
    for (const id of thread.commentIds) roots.set(id, thread.rootCommentId);

  const positions = new Map<string, Range>();
  const addRange = (id: string, from: number, to: number) => {
    const root = roots.get(id);
    if (!root) return;
    const previous = positions.get(root);
    positions.set(root, {
      from: Math.min(previous?.from ?? from, from),
      to: Math.max(previous?.to ?? to, to),
    });
  };
  for (const change of references) {
    if (change.to <= editor.state.doc.content.size)
      addRange(change.item.changeId, change.from, change.to);
  }
  editor.state.doc.descendants((node, pos) => {
    const end = pos + node.nodeSize;
    if (node.type.name === "criticChangeBlock")
      addRange(node.attrs.change?.changeId, pos, end);
    for (const mark of node.marks) {
      if (mark.type.name === "criticChange")
        addRange(mark.attrs.changeId, pos, end);
      if (mark.type.name === "commentRef")
        for (const id of mark.attrs.commentIds) addRange(id, pos, end);
    }
  });
  const destinations = threads
    .map(({ rootCommentId: id }) => ({ id, range: positions.get(id) }))
    .sort(
      (left, right) =>
        (left.range?.from ?? Infinity) - (right.range?.from ?? Infinity),
    );
  if (current) {
    const index = destinations.findIndex(({ id }) => id === current);
    if (index < 0) return;
    return destinations[
      index + (direction === "n" ? 1 : direction === "p" ? -1 : 0)
    ];
  }

  const { from, to } =
    currentBrowserTextSelection(editor) ?? editor.state.selection;
  if (direction === "p")
    return destinations
      .reverse()
      .find(({ range }) => (range?.to ?? Infinity) < from);
  if (direction === "n")
    return destinations.find(({ range }) => (range?.from ?? Infinity) > to);
  return destinations.find(
    ({ range }) => range && range.from <= to && range.to >= from,
  );
}

export function useCommentNavigation(
  editor: Editor | null,
  threads: NavigationThread[],
  references: readonly ReferenceChange[],
  select: (id: string) => void,
  exit: () => void,
) {
  const [navigation] = useState(createNavigationMatcher);
  useEffect(() => {
    if (!editor) return;
    const root = editor.view.dom;
    const shell = root.closest<HTMLElement>(".document-page-shell");
    if (!shell) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        event.defaultPrevented ||
        event.isComposing ||
        target.closest(
          'input,textarea,select,[role="textbox"]:not(.ProseMirror)',
        )
      )
        return;
      const current = target.closest<HTMLElement>(
        "[data-comment-thread-root-id]",
      )?.dataset.commentThreadRootId;
      if (
        current
          ? !threads.some((thread) => thread.rootCommentId === current)
          : !root.contains(target)
      )
        return;
      const chord = navigation(event);
      const letter =
        current &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !target.isContentEditable
          ? event.key.toLowerCase()
          : null;
      if (letter === "u") {
        event.preventDefault();
        exit();
        return;
      }
      const direction =
        letter === "j"
          ? "n"
          : letter === "k"
            ? "p"
            : chord?.key === "c"
              ? chord.prefix
              : null;
      if (direction !== "n" && direction !== "p" && direction !== "e") return;
      // Even without a destination, don't let Ctrl+Alt+C toggle a code block.
      event.preventDefault();
      event.stopPropagation();
      if (!threads.length) return;
      const destination = commentDestination(
        editor,
        threads,
        references,
        current,
        direction,
      );
      if (!destination) return;
      const { id, range } = destination;
      // Mount the selected card before transferring keyboard focus. A deferred
      // editor focus can otherwise interrupt the next shortcut or reply.
      flushSync(() => {
        if (range) {
          const { doc, tr } = editor.state;
          editor.view.dispatch(
            tr.setSelection(
              TextSelection.between(
                doc.resolve(range.from),
                doc.resolve(range.to),
              ),
            ),
          );
        }
        select(id);
      });
      const cards = shell.querySelectorAll<HTMLElement>(
        `[data-comment-thread-root-id="${CSS.escape(id)}"]`,
      );
      for (const card of cards) {
        if (!card.getClientRects().length) continue;
        card.focus();
        break;
      }
    };
    shell.addEventListener("keydown", onKeyDown, true);
    return () => shell.removeEventListener("keydown", onKeyDown, true);
  }, [editor, threads, references, select, exit, navigation]);
}
