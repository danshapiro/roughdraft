import type {
  Mark as ProseMirrorMark,
  Node as ProseMirrorNode,
} from "@tiptap/pm/model";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { readCriticBlockChange } from "./editor-extensions";
import type { ReferenceChange } from "./revision-reference";

export interface CollectSelectedReviewChangeIdsOptions {
  doc: ProseMirrorNode;
  selection: { from: number; to: number; empty: boolean };
  referenceChanges?: ReadonlyArray<
    Pick<ReferenceChange, "from" | "to" | "overlapsSuggestion" | "item">
  >;
  pendingIds?: ReadonlySet<string>;
  domSelection?: Selection | null;
  editorDom?: HTMLElement | null;
  orderedIds?: readonly string[];
}

/** Find the nearest Critic/reference change ID from a DOM node inside an editor container. */
export function findChangeIdFromElement(
  node: Node | null,
  container?: HTMLElement | null,
): string | null {
  if (!node) return null;
  const element = node instanceof Element ? node : node.parentElement;
  if (!element) return null;
  const changeElement = element.closest<HTMLElement>(
    "[data-critic-change-id], [data-critic-block]",
  );
  if (!changeElement || (container && !container.contains(changeElement))) {
    return null;
  }
  return (
    changeElement.dataset.criticChangeId ??
    readCriticBlockChange(changeElement)?.changeId ??
    null
  );
}

/** Collect pending review change IDs intersecting the active ProseMirror and DOM selection. */
export function collectSelectedReviewChangeIds({
  doc,
  selection,
  referenceChanges,
  pendingIds,
  domSelection,
  editorDom,
  orderedIds,
}: CollectSelectedReviewChangeIdsOptions): string[] {
  const found = new Set<string>();
  const addId = (id: unknown) => {
    if (typeof id !== "string" || id.length === 0) return;
    if (pendingIds && !pendingIds.has(id)) return;
    found.add(id);
  };
  const collectMarkIds = (marks: readonly ProseMirrorMark[]) => {
    for (const mark of marks) {
      if (mark.type.name === "criticChange") addId(mark.attrs.changeId);
    }
  };
  const collectBlockAncestors = (pos: number) => {
    const clamped = Math.min(Math.max(0, pos), doc.content.size);
    const resolved = doc.resolve(clamped);
    for (let depth = resolved.depth; depth >= 1; depth -= 1) {
      const ancestor = resolved.node(depth);
      if (ancestor.type.name === "criticChangeBlock") {
        addId(ancestor.attrs.change?.changeId);
      }
    }
  };

  const hasDomRange = Boolean(
    domSelection &&
      domSelection.rangeCount > 0 &&
      !domSelection.isCollapsed &&
      editorDom,
  );

  if (!selection.empty && selection.from < selection.to) {
    doc.nodesBetween(selection.from, selection.to, (node) => {
      if (node.type.name === "criticChangeBlock") {
        addId(node.attrs.change?.changeId);
      }
      collectMarkIds(node.marks);
    });
    collectBlockAncestors(selection.from);
    collectBlockAncestors(selection.to);

    for (const change of referenceChanges ?? []) {
      if (change.overlapsSuggestion) continue;
      // When a live DOM range is present, avoid grabbing adjacent zero-width
      // deletion widgets that sit just outside the user's actual DOM drag.
      const overlaps =
        change.from < change.to
          ? selection.from < change.to && change.from < selection.to
          : hasDomRange
            ? selection.from < change.from && change.from < selection.to
            : selection.from <= change.from && change.from <= selection.to;
      if (overlaps) addId(change.item.changeId);
    }
  } else {
    const clamped = Math.min(Math.max(0, selection.from), doc.content.size);
    const $from = doc.resolve(clamped);
    collectMarkIds($from.marks());
    if ($from.nodeBefore) collectMarkIds($from.nodeBefore.marks);
    if ($from.nodeAfter) collectMarkIds($from.nodeAfter.marks);
    collectBlockAncestors(clamped);

    for (const change of referenceChanges ?? []) {
      if (change.overlapsSuggestion) continue;
      if (
        change.from < change.to &&
        change.from <= clamped &&
        clamped <= change.to
      ) {
        addId(change.item.changeId);
      }
    }
  }

  if (hasDomRange && domSelection && editorDom) {
    const elements = editorDom.querySelectorAll<HTMLElement>(
      "[data-critic-change-id], [data-critic-block]",
    );
    for (let index = 0; index < domSelection.rangeCount; index += 1) {
      const range = domSelection.getRangeAt(index);
      if (typeof range.intersectsNode !== "function") continue;
      for (const element of elements) {
        try {
          if (range.intersectsNode(element)) {
            addId(
              element.dataset.criticChangeId ??
                readCriticBlockChange(element)?.changeId,
            );
          }
        } catch {
          // Skip elements outside the active document tree.
        }
      }
    }
  }

  const ids = [...found];
  if (!orderedIds?.length || ids.length <= 1) return ids;
  const order = new Map(orderedIds.map((id, index) => [id, index]));
  return ids.sort(
    (left, right) =>
      (order.get(left) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(right) ?? Number.MAX_SAFE_INTEGER),
  );
}

export function currentBrowserTextSelection(editor: Editor) {
  const { view } = editor;
  const selection = view.dom.ownerDocument.getSelection();
  if (
    view.composing ||
    !view.hasFocus() ||
    editor.state.selection instanceof NodeSelection ||
    !selection?.anchorNode ||
    !selection.focusNode ||
    !view.dom.contains(selection.anchorNode) ||
    !view.dom.contains(selection.focusNode)
  )
    return null;

  const insideNonEditable = (node: Node) => {
    const element = node instanceof Element ? node : node.parentElement;
    return Boolean(element?.closest('[contenteditable="false"]'));
  };
  if (
    insideNonEditable(selection.anchorNode) ||
    insideNonEditable(selection.focusNode)
  )
    return null;

  // A click or navigation key can move the caret before ProseMirror receives
  // selectionchange, including into empty paragraph elements (<p><br></p>).
  // Highlights and shortcuts should follow the visible caret.
  try {
    const $anchor = editor.state.doc.resolve(
      view.posAtDOM(selection.anchorNode, selection.anchorOffset),
    );
    const $focus = editor.state.doc.resolve(
      view.posAtDOM(selection.focusNode, selection.focusOffset),
    );
    if (!$anchor.parent.isTextblock || !$focus.parent.isTextblock) return null;
    return TextSelection.between($anchor, $focus);
  } catch {
    return null;
  }
}

export function syncBrowserTextSelection(editor: Editor | null): boolean {
  if (!editor || editor.isDestroyed || !editor.isEditable) return false;
  const nextSelection = currentBrowserTextSelection(editor);
  if (!nextSelection || nextSelection.eq(editor.state.selection)) return false;
  editor.view.dispatch(editor.state.tr.setSelection(nextSelection));
  return true;
}
