import { useState, useEffect } from "react";
import type { Editor } from "@tiptap/react";
import type { CommentThreadRailItem } from "./document-comments";
import { createNavigationMatcher } from "./docs-shortcuts";

// A thread can span multiple text nodes. Compare document positions, not rail
// coordinates: two independent comments can start on the same line.
function commentDestination(
  editor: Editor,
  threads: CommentThreadRailItem[],
  current: string | undefined,
  direction: "n" | "p" | "e",
) {
  const roots = new Map<string, string>();
  for (const thread of threads)
    for (const id of thread.commentIds) roots.set(id, thread.rootCommentId);

  const positions = new Map<string, { from: number; to: number }>();
  editor.state.doc.descendants((node, pos) => {
    for (const mark of node.marks) {
      if (mark.type.name !== "commentRef") continue;
      for (const id of mark.attrs.commentIds) {
        const root = roots.get(id);
        if (!root) continue;
        const from = positions.get(root)?.from ?? pos;
        positions.set(root, { from, to: pos + node.nodeSize });
      }
    }
  });
  const ids = [...positions.keys()];
  for (const { rootCommentId } of threads)
    if (!positions.has(rootCommentId)) ids.push(rootCommentId);
  if (current) {
    const index = ids.indexOf(current);
    if (index < 0) return;
    return ids[index + (direction === "n" ? 1 : direction === "p" ? -1 : 0)];
  }

  const { from, to } = editor.state.selection;
  if (direction === "p")
    return ids
      .reverse()
      .find((id) => (positions.get(id)?.to ?? Infinity) < from);
  if (direction === "n")
    return ids.find((id) => (positions.get(id)?.from ?? Infinity) > to);
  return ids.find((id) => {
    const range = positions.get(id);
    return range && range.from <= to && range.to >= from;
  });
}

export function useCommentNavigation(
  editor: Editor | null,
  threads: CommentThreadRailItem[],
  focus: (id: string, moveSelection: boolean) => void,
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
      const id = commentDestination(editor, threads, current, direction);
      if (!id) return;
      focus(id, true);
      // Tiptap focuses its selection on the next frame. Hand keyboard focus
      // to the expanded card after that and after windowed cards have mounted.
      requestAnimationFrame(() => {
        if (editor.isDestroyed) return;
        const cards = shell.querySelectorAll<HTMLElement>(
          `[data-comment-thread-root-id="${CSS.escape(id)}"]`,
        );
        for (const card of cards) {
          if (!card.getClientRects().length) continue;
          card.focus();
          break;
        }
      });
    };
    shell.addEventListener("keydown", onKeyDown, true);
    return () => shell.removeEventListener("keydown", onKeyDown, true);
  }, [editor, threads, focus, exit, navigation]);
}
