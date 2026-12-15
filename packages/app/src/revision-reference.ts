import type { JSONContent } from "@tiptap/core";
import {
  DOMSerializer,
  type Fragment,
  type Node as ProseMirrorNode,
  Slice,
} from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { ReviewedChange } from "./comparison-types";
import { criticFrontmatterToEditorState } from "./critic-markup";
import type { CriticChangeRailItem } from "./DocumentReviewRail";
import {
  createRenderedComparisonObserver,
  type RenderedSourceDifference,
  summarizeComparisonContent,
} from "./rendered-comparison-diff";
import { reviewedMetadataIncludesFrontmatter } from "./revision-history";
import {
  hasPendingSuggestions,
  projectAcceptedDocument,
} from "./revision-projection";
import { shouldMergeDiffGap } from "./semantic-diff";
import { reviewState } from "./revision-review-state";

export interface ReferenceChange {
  item: CriticChangeRailItem;
  /** Individual differences before neighboring changes are grouped for display. */
  parts?: ReferenceChange[];
  /** Identifies a frozen comparison passage in either projection. */
  pairId: string;
  baseSide: BaseSide;
  /** Coordinates in the fixed comparison file, independent of edits and whitespace alignment. */
  referenceFrom: number;
  referenceTo: number;
  from: number;
  to: number;
  structural: boolean;
  rewriteGapBefore?: boolean;
  restore: Fragment;
  expected: Fragment;
  /** True if Revert would otherwise remove or alter a pending suggestion. */
  overlapsSuggestion: boolean;
}

export type BaseSide = "old" | "new";

/** Atomic IDs stay durable even when their presentation is grouped. */
export function referenceChangeIds(change: ReferenceChange): string[] {
  return change.item.sourceChangeIds ?? [change.item.changeId];
}

/** A direct edit normally needs no review. Editing a pending passage changes
 * its ID, but the revised wording must still be available to accept or reject. */
export function revisedPendingIds(
  previous: ReferenceChange[],
  changes: ReferenceChange[],
  previousKept: readonly string[],
) {
  const revised = new Set<string>();
  if (!previous.length || !changes.length) return revised;
  const decided = new Set(previousKept);
  // The previous card was one reviewable passage, including any connecting
  // words. Compare each new part separately to exclude nearby direct edits.
  const currentIds = new Set(changes.flatMap(referenceChangeIds));
  const pending = previous.filter(
    (change) => !decided.has(change.item.changeId),
  );

  // Both lists follow document order in the fixed file. An insertion has a
  // point anchor there, even when all its editable text has been replaced.
  let index = 0;
  for (const group of changes) {
    for (const change of group.parts ?? [group]) {
      const { referenceFrom: from, referenceTo: to } = change;
      while (index < pending.length && pending[index].referenceTo < from)
        index++;
      for (
        let i = index;
        i < pending.length && pending[i].referenceFrom <= to;
        i++
      ) {
        const range = pending[i];
        // An unchanged change already owns its exact slot. A neighboring
        // replacement or point insertion belongs to the user's independent edit.
        if (
          currentIds.has(range.item.changeId) &&
          range.item.changeId !== change.item.changeId &&
          (range.referenceFrom === range.referenceTo ||
            (from === to &&
              (from === range.referenceFrom || from === range.referenceTo)))
        )
          continue;
        if (
          (range.referenceFrom < to && from < range.referenceTo) ||
          from === to ||
          range.referenceFrom === range.referenceTo
        ) {
          revised.add(change.item.changeId);
          break;
        }
      }
    }
  }
  return revised;
}

function groupReferenceChanges(
  doc: ProseMirrorNode,
  changes: ReferenceChange[],
): ReferenceChange[] {
  const groups: ReferenceChange[] = [];
  const decided = new Set<string>(reviewState(doc).kept ?? []);
  const reviewed = reviewState(doc).reviewed ?? [];
  const canMerge = (left: ReferenceChange, right: ReferenceChange) => {
    if (
      left.structural ||
      right.structural ||
      left.overlapsSuggestion ||
      right.overlapsSuggestion ||
      left.to > right.from
    )
      return false;
    if (
      [...referenceChangeIds(left), ...referenceChangeIds(right)].some((id) =>
        decided.has(id),
      )
    )
      return false;
    const parent = doc.resolve(left.from).parent;
    if (
      (parent.type.name !== "paragraph" &&
        parent.type.name !== "yamlFrontmatter") ||
      doc.resolve(left.to).parent !== parent ||
      doc.resolve(right.from).parent !== parent ||
      doc.resolve(right.to).parent !== parent
    )
      return false;
    if (
      reviewed.some(
        (entry: {
          metadata?: unknown;
          stale?: boolean;
          guard: { from: number; to: number };
        }) =>
          !entry.metadata &&
          !entry.stale &&
          (entry.guard.from === entry.guard.to
            ? left.from <= entry.guard.from && entry.guard.from <= right.to
            : left.from < entry.guard.to && entry.guard.from < right.to),
      )
    )
      return false;
    let blocked = false;
    const checkBoundary = (node: ProseMirrorNode) => {
      if (
        (node.isInline && !node.isText) ||
        node.type.name === "criticChangeBlock" ||
        node.type.name === "criticChangeBoundary" ||
        node.marks.some((mark) =>
          ["criticChange", "commentRef", "code"].includes(mark.type.name),
        )
      )
        blocked = true;
    };
    doc.nodesBetween(left.from, right.to, checkBoundary);
    left.restore.descendants(checkBoundary);
    right.restore.descendants(checkBoundary);
    if (blocked) return false;
    const gap = doc.textBetween(left.to, right.from, "");
    return (
      right.rewriteGapBefore ||
      shouldMergeDiffGap(
        gap,
        Math.max(left.restore.size, left.to - left.from),
        Math.max(right.restore.size, right.to - right.from),
      )
    );
  };
  for (const change of changes) {
    const previous = groups.at(-1);
    if (!previous || !canMerge(previous, change)) {
      groups.push(change);
      continue;
    }
    const restore = previous.restore
      .append(doc.slice(previous.to, change.from).content)
      .append(change.restore);
    const expected = doc.slice(previous.from, change.to).content;
    const old = previous.baseSide === "new" ? restore : expected;
    const next = previous.baseSide === "new" ? expected : restore;
    const formatting =
      old.textBetween(0, old.size, "") === next.textBetween(0, next.size, "");
    const kind = !old.size
      ? "addition"
      : !next.size
        ? "deletion"
        : "substitution-old";
    groups[groups.length - 1] = {
      ...previous,
      parts: [...(previous.parts ?? [previous]), change],
      to: change.to,
      referenceTo: change.referenceTo,
      restore,
      expected,
      item: {
        ...previous.item,
        kind,
        change: { ...previous.item.change, kind },
        oldText: summarizeComparisonContent(
          old.content.map((node) => node.toJSON()),
          formatting,
        ),
        newText: summarizeComparisonContent(
          next.content.map((node) => node.toJSON()),
          formatting,
        ),
        sourceChangeIds: [
          ...referenceChangeIds(previous),
          ...referenceChangeIds(change),
        ],
      },
    };
  }
  return groups;
}

const referenceAuthor = {
  authorType: "ai",
  createdAt: "1970-01-01T00:00:00Z",
} as const;
const pendingMark = (node: ProseMirrorNode) =>
  node.marks.find((mark) => mark.type.name === "criticChange");
/** Compare accepted content while retaining positions in the editable document. */
function project(doc: ProseMirrorNode) {
  const projection = projectAcceptedDocument(doc);
  // TipTap anchors the cursor after a final non-paragraph block by appending
  // an empty paragraph. It is editor furniture, not a Markdown change.
  const { lastChild, childCount } = projection.doc;
  if (
    childCount > 1 &&
    lastChild?.type.name === "paragraph" &&
    lastChild.content.size === 0 &&
    projection.doc.child(childCount - 2).type.name !== "paragraph"
  ) {
    projection.delete(
      projection.doc.content.size - lastChild.nodeSize,
      projection.doc.content.size,
    );
  }
  return projection;
}

/** FNV-1a over the existing UTF-16 representation, preserving saved IDs. */
function hashIdentity(json: string) {
  let high = 0xcbf29ce4;
  let low = 0x84222325;
  for (let index = 0; index < json.length; index++) {
    low = (low ^ json.charCodeAt(index)) >>> 0;
    // The 64-bit prime is 2^40 + 435. Use two 32-bit limbs to avoid
    // allocating several BigInts for each character of a large change.
    const product = low * 435;
    high =
      (Math.imul(high, 435) + (low << 8) + Math.floor(product / 2 ** 32)) >>> 0;
    low = product >>> 0;
  }
  return ((BigInt(high) << 32n) | BigInt(low)).toString(36);
}

type ProjectedChange = Omit<ReferenceChange, "expected" | "overlapsSuggestion">;
const inlineInsertion = (change: ProjectedChange) =>
  !change.structural && change.referenceFrom === change.referenceTo;

function frozenInsertionAnchors(
  reference: ProseMirrorNode,
  original: ProseMirrorNode,
  base: BaseSide,
) {
  const anchors = new Map<number, number[]>();
  for (const group of createReferenceComparison(reference, base)(original)) {
    for (const part of group.parts ?? [group]) {
      if (!inlineInsertion(part)) continue;
      const block = reference.resolve(part.referenceFrom).start();
      const points = anchors.get(block) ?? [];
      points.push(part.referenceFrom);
      anchors.set(block, points);
    }
  }
  return anchors;
}

/** Repeating a neighboring word can move an insertion in the raw diff. Restore
 * its original location only if deleting either copy produces identical content.
 * Keep the raw diff ID so previous saved decisions still apply. */
function alignRepeatedInsertions(
  changes: ProjectedChange[],
  fixed: ProseMirrorNode,
  edited: ProseMirrorNode,
  anchors: Map<number, number[]>,
) {
  for (const [index, change] of changes.entries()) {
    if (!inlineInsertion(change)) continue;
    const point = change.referenceFrom;
    const points = anchors.get(fixed.resolve(point).start());
    if (!points || points.includes(point)) continue;
    const previous = changes[index - 1],
      next = changes[index + 1];
    const matches = points.filter((anchor) => {
      if (
        anchor < (previous?.referenceTo ?? 0) ||
        anchor > (next?.referenceFrom ?? fixed.content.size)
      )
        return false;
      const left = Math.min(anchor - point, 0),
        right = Math.max(anchor - point, 0);
      if (
        change.from + left < (previous?.to ?? 0) ||
        change.to + right > (next?.from ?? edited.content.size)
      )
        return false;
      const unchanged = fixed.slice(point + left, point + right);
      return (
        unchanged.eq(edited.slice(change.from + left, change.from + right)) &&
        unchanged.eq(edited.slice(change.to + left, change.to + right))
      );
    });
    if (matches.length !== 1) continue;
    const delta = matches[0] - point;
    change.from += delta;
    change.to += delta;
    change.referenceFrom = change.referenceTo = matches[0];
    const side = change.baseSide === "old" ? "oldText" : "newText";
    change.item[side] = summarizeComparisonContent(
      edited
        .slice(change.from, change.to)
        .content.content.map((node) => node.toJSON()),
      false,
    );
  }
}

export function createReferenceComparison(
  reference: ProseMirrorNode,
  baseSide: BaseSide = "new",
  originalBase?: ProseMirrorNode,
): (current: ProseMirrorNode) => ReferenceChange[] {
  const opposite = project(reference).doc;
  // ProseMirror shares unchanged nodes between transactions. Keep their JSON
  // stable so the matcher can reuse text, semantic keys and alignment scores.
  const json = new WeakMap<ProseMirrorNode, JSONContent>();
  const toJson = (node: ProseMirrorNode): JSONContent => {
    const cached = json.get(node);
    if (cached) return cached;
    const value: JSONContent = { type: node.type.name };
    if (Object.keys(node.attrs).length) value.attrs = node.attrs;
    if (node.text !== undefined) value.text = node.text;
    if (node.marks.length)
      value.marks = node.marks.map((mark) => mark.toJSON());
    if (node.childCount) value.content = node.children.map(toJson);
    json.set(node, value);
    return value;
  };
  const comparison = createRenderedComparisonObserver(
    originalBase && toJson(project(originalBase).doc).content,
  );
  type LocalChange = {
    digest: string;
    kind: CriticChangeRailItem["kind"];
    restore: Fragment;
  };
  const localChanges = new WeakMap<RenderedSourceDifference, LocalChange>();
  const identity = (fragment: Fragment) =>
    comparison.identity(fragment.content.map(toJson));

  let insertionAnchors: Map<number, number[]> | undefined;
  let legacyComparison:
    | ReturnType<typeof createReferenceComparison>
    | undefined;
  let previousAccepted: ProseMirrorNode | undefined;
  let projectedChanges: ProjectedChange[] = [];
  const isOld = baseSide === "old";
  return (current: ProseMirrorNode): ReferenceChange[] => {
    const projection = project(current);
    const edited = projection.doc;
    // Suggesting can change the editable positions without changing the
    // accepted content. Keep the comparison and remap only its positions.
    if (!previousAccepted?.content.eq(edited.content)) {
      previousAccepted = edited;
      projectedChanges = [];
      if (!opposite.eq(edited)) {
        const [before, after] = isOld ? [edited, opposite] : [opposite, edited];
        comparison.observe(
          toJson(before).content ?? [],
          toJson(after).content ?? [],
          (
            {
              oldFrom,
              oldTo,
              newFrom,
              newTo,
              structural,
              oldText,
              newText,
              rewriteGapBefore,
            },
            local,
          ) => {
            let detail = local && localChanges.get(local);
            if (!detail) {
              const oldPart = before.slice(oldFrom, oldTo).content;
              const newPart = after.slice(newFrom, newTo).content;
              detail = {
                digest: hashIdentity(
                  JSON.stringify([identity(oldPart), identity(newPart)]),
                ),
                kind: !oldPart.size
                  ? "addition"
                  : !newPart.size
                    ? "deletion"
                    : "substitution-old",
                restore: isOld ? newPart : oldPart,
              };
              if (local) localChanges.set(local, detail);
            }
            const { digest, kind, restore } = detail;
            const oldYamlSize =
              before.firstChild?.type.name === "yamlFrontmatter"
                ? before.firstChild.nodeSize
                : 0;
            const newYamlSize =
              after.firstChild?.type.name === "yamlFrontmatter"
                ? after.firstChild.nodeSize
                : 0;
            const yaml = oldFrom < oldYamlSize || newFrom < newYamlSize;
            // Existing saved body decisions use body-only identity offsets.
            // Adding editable YAML must not change those durable identities.
            const oldIdentityFrom = yaml ? oldFrom : oldFrom - oldYamlSize;
            const oldIdentityTo = yaml ? oldTo : oldTo - oldYamlSize;
            const newIdentityFrom = yaml ? newFrom : newFrom - newYamlSize;
            const newIdentityTo = yaml ? newTo : newTo - newYamlSize;
            const prefix = yaml ? "reference-yaml" : "reference";
            const pairId = `${prefix}-${oldIdentityFrom}-${oldIdentityTo}-${digest}`;
            const changeId = isOld
              ? `${prefix}-${newIdentityFrom}-${newIdentityTo}-${digest}`
              : pairId;
            projectedChanges.push({
              item: {
                changeId,
                change: { ...referenceAuthor, changeId, kind },
                kind,
                oldText,
                newText,
                anchorTop: 0,
                anchorBottom: 0,
                commentIds: [],
              },
              pairId,
              baseSide,
              referenceFrom: isOld ? newFrom : oldFrom,
              referenceTo: isOld ? newTo : oldTo,
              from: isOld ? oldFrom : newFrom,
              to: isOld ? oldTo : newTo,
              structural,
              rewriteGapBefore,
              restore,
            });
          },
          !isOld,
        );
        if (
          originalBase &&
          !edited.content.eq(originalBase.content) &&
          projectedChanges.some(inlineInsertion)
        ) {
          insertionAnchors ??= frozenInsertionAnchors(
            opposite,
            originalBase,
            baseSide,
          );
          alignRepeatedInsertions(
            projectedChanges,
            opposite,
            edited,
            insertionAnchors,
          );
        }
      }
    }
    const map = projection.mapping.maps.length
      ? projection.mapping.invert()
      : null;
    const hasSuggestions = hasPendingSuggestions(current);
    const materialized = new Set<string>(
      reviewState(current).materializedReferences ?? [],
    );
    const mapped = projectedChanges
      .filter((change) => !materialized.has(change.item.changeId))
      .map((change) => {
        const start = map?.map(change.from, 1) ?? change.from;
        const to = map?.map(change.to, -1) ?? change.to;
        const from = Math.min(start, to);
        // Bias away from adjacent pending insertions. A deletion at the same
        // anchor as a pending insertion has no unambiguous place to be restored.
        let overlapsSuggestion = start > to;
        if (hasSuggestions && !overlapsSuggestion) {
          current.nodesBetween(from, to, (node) => {
            if (pendingMark(node) || node.type.name === "criticChangeBlock")
              overlapsSuggestion = true;
          });
        }
        return {
          ...change,
          from,
          to,
          // A decision compares this immutable snapshot against the live doc.
          // Avoid slicing every changed passage when no decision was made.
          get expected() {
            return current.slice(from, to).content;
          },
          overlapsSuggestion,
        };
      });
    const legacyMetadataKept =
      (reviewState(current).kept ?? []).includes("document-metadata") &&
      (reviewState(current).reviewed ?? []).some((entry: ReviewedChange) => {
        if (
          entry.stale ||
          !entry.metadata ||
          !reviewedMetadataIncludesFrontmatter(entry)
        )
          return false;
        const expected = entry.metadata.after.frontmatter;
        const yaml =
          edited.firstChild?.type.name === "yamlFrontmatter"
            ? edited.firstChild
            : null;
        return expected === null
          ? yaml === null
          : yaml?.textContent ===
              current.type.schema.nodeFromJSON(
                criticFrontmatterToEditorState(expected, null).node,
              ).textContent;
      });
    const yamlEnd =
      current.firstChild?.type.name === "yamlFrontmatter"
        ? current.firstChild.nodeSize
        : 0;
    const groups = groupReferenceChanges(
      current,
      legacyMetadataKept
        ? mapped.filter((change) => change.to > yamlEnd)
        : mapped,
    );
    if (!originalBase) return groups;
    // Older reviews could keep a structural replacement that included the
    // neighboring paragraph. Honor its saved ID until the passage is edited.
    const keptIds: string[] = reviewState(current).kept ?? [];
    if (!keptIds.length) return groups;
    const currentIds = new Set(groups.flatMap(referenceChangeIds));
    const unknown = new Set(
      keptIds.filter(
        (id) => id.startsWith("reference-") && !currentIds.has(id),
      ),
    );
    if (!unknown.size) return groups;
    legacyComparison ??= createReferenceComparison(reference, baseSide);
    const recorded = legacyComparison(current).filter(
      (change) => change.structural && unknown.has(change.item.changeId),
    );
    if (!recorded.length) return groups;
    const others = groups.filter(
      (change) =>
        !recorded.some(
          (old) =>
            old.from <= change.from &&
            change.to <= old.to &&
            old.referenceFrom <= change.referenceFrom &&
            change.referenceTo <= old.referenceTo,
        ),
    );
    return [...others, ...recorded].sort(
      (a, b) => a.from - b.from || a.referenceFrom - b.referenceFrom,
    );
  };
}

/** Reuse the same frozen pair for the live editor and detached outcomes. */
export interface FrozenComparison {
  doc: ProseMirrorNode;
  changes: (doc: ProseMirrorNode) => ReferenceChange[];
}

export function referenceChanges(
  reference: ProseMirrorNode | FrozenComparison,
  current: ProseMirrorNode,
  baseSide: BaseSide = "new",
): ReferenceChange[] {
  return "changes" in reference
    ? reference.changes(current)
    : createReferenceComparison(reference, baseSide)(current);
}

export function revertReferenceChange(
  state: EditorState,
  change: ReferenceChange,
): Transaction | null {
  const { from, to, restore, expected, overlapsSuggestion } = change;
  if (
    overlapsSuggestion ||
    to > state.doc.content.size ||
    !state.doc.slice(from, to).content.eq(expected)
  )
    return null;
  const transaction = state.tr;
  const result = transaction.maybeStep(
    new ReplaceStep(from, to, new Slice(restore, 0, 0)),
  );
  return result.failed ? null : transaction;
}

export function referenceDecorations(
  doc: ProseMirrorNode,
  visibleChanges: ReferenceChange[],
  options?: { activeId?: string | null; hoveredId?: string | null },
): DecorationSet {
  const decorations: Decoration[] = [];
  for (const {
    item,
    from,
    to,
    structural,
    restore,
    overlapsSuggestion,
    baseSide,
  } of visibleChanges) {
    if (overlapsSuggestion || from < 0 || to > doc.content.size) continue;
    const isOld = baseSide === "old";
    const kind =
      item.kind === "substitution-old" && !isOld
        ? "substitution-new"
        : item.kind;
    const state =
      options?.activeId === item.changeId
        ? "active"
        : options?.hoveredId === item.changeId
          ? "hovered"
          : null;
    function attributes(renderedKind: string) {
      return {
        class: [
          "critic-change",
          `critic-change-${renderedKind}`,
          ...(state
            ? [
                `critic-change-decoration-${state}`,
                `critic-change-decoration-${renderedKind}`,
              ]
            : []),
        ].join(" "),
        "data-critic-change-id": item.changeId,
        "data-critic-change-kind": renderedKind,
      };
    }
    const otherText = isOld ? item.newText : item.oldText;
    if (structural ? restore.size > 0 : otherText) {
      const otherKind =
        item.kind === "substitution-old" && isOld
          ? "substitution-new"
          : item.kind;
      decorations.push(
        Decoration.widget(
          isOld ? to : from,
          (view) => {
            const document = view.dom.ownerDocument;
            const element = document.createElement(structural ? "div" : "span");
            for (const [name, value] of Object.entries(attributes(otherKind)))
              element.setAttribute(name, value);
            if (structural) {
              // Opposite-side blocks are display-only. Serialize the full
              // fragment so removed passages keep their Markdown structure
              // without entering the editable document or its saved output.
              element.appendChild(
                DOMSerializer.fromSchema(doc.type.schema).serializeFragment(
                  restore,
                  { document },
                ),
              );
            } else element.textContent = otherText;
            element.setAttribute("contenteditable", "false");
            element.style.userSelect = "text";
            return element;
          },
          { key: `${item.changeId}:${state}`, side: isOld ? 1 : -1 },
        ),
      );
    }
    if (from === to) continue;
    if (structural) {
      doc.nodesBetween(from, to, (node, pos) => {
        if (pos < from || pos + node.nodeSize > to) return true;
        decorations.push(
          Decoration.node(pos, pos + node.nodeSize, attributes(kind)),
        );
        return false;
      });
    } else {
      decorations.push(Decoration.inline(from, to, attributes(kind)));
    }
  }
  return DecorationSet.create(doc, decorations);
}
