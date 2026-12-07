import type {
  Mark as ProseMirrorMark,
  Node as ProseMirrorNode,
} from "@tiptap/pm/model";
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

export interface ResolveContextMenuChangeIdsOptions {
  clickedChangeId: string | null;
  selectedChangeIds: readonly string[];
  caretChangeIds: readonly string[];
  pendingIds?: ReadonlySet<string>;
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

/** Resolve which pending changes a right-click context menu should act on. */
export function resolveContextMenuChangeIds({
  clickedChangeId,
  selectedChangeIds,
  caretChangeIds,
  pendingIds,
}: ResolveContextMenuChangeIdsOptions): string[] {
  const onlyPending = (ids: readonly string[]) =>
    pendingIds ? ids.filter((id) => pendingIds.has(id)) : [...ids];
  const clicked =
    clickedChangeId && (!pendingIds || pendingIds.has(clickedChangeId))
      ? clickedChangeId
      : null;
  const selected = onlyPending(selectedChangeIds);
  const caret = onlyPending(caretChangeIds);

  if (clicked && !selected.includes(clicked)) return [clicked];
  if (selected.length > 0) return selected;
  if (clicked) return [clicked];
  return caret;
}
