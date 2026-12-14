import type { Node } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import type { ReviewedChange } from "./comparison-types";
import { criticMarkdownToEditorState } from "./critic-markup";
import {
  applySuggestionDecisions,
  type ReviewDecision,
} from "./review-decisions";
import {
  createReviewedChangeId,
  mapReviewedChanges,
  reviewedChanges,
} from "./revision-history";
import {
  documentMetadata,
  sameMetadata,
  withDocumentMetadata,
} from "./revision-metadata";
import { suggestionPositions } from "./revision-projection";
import {
  type BaseSide,
  type FrozenComparison,
  type ReferenceChange,
  referenceChangeIds,
  referenceChanges,
  revertReferenceChange,
} from "./revision-reference";
import { reviewState, setReviewState } from "./revision-review-state";

interface BulkDecisionTarget {
  selectedIds?: ReadonlySet<string>;
  scope: "all" | "metadata";
  cachedReferences?: readonly ReferenceChange[];
}

export function suggestionDetail(doc: Node, id: string) {
  let from = doc.content.size;
  let to = 0;
  let oldText = "";
  let newText = "";
  doc.descendants((node, position) => {
    if (
      node.type.name === "criticChangeBoundary" &&
      node.attrs.changeId === id
    ) {
      from = Math.min(from, position);
      to = Math.max(to, position + node.nodeSize);
      return false;
    }
    const change =
      node.type.name === "criticChangeBlock"
        ? node.attrs.change
        : node.marks.find((mark) => mark.type.name === "criticChange")?.attrs;
    if (change?.changeId !== id) return;
    from = Math.min(from, position);
    to = Math.max(to, position + node.nodeSize);
    if (change.kind === "addition" || change.kind === "substitution-new")
      newText += node.textContent;
    else oldText += node.textContent;
    return false;
  });
  return { from, to, oldText, newText };
}

function applyBulkDecisions(
  state: EditorState,
  reference: Node | FrozenComparison | null,
  base: BaseSide,
  decision: ReviewDecision,
  record: boolean,
  target: BulkDecisionTarget,
): Transaction {
  const tr = state.tr;
  const ignored = new Set<string>(
    record ? (reviewState(state.doc).kept ?? []) : [],
  );
  const { selectedIds, scope, cachedReferences } = target;
  const matchesSelected = (id: string) => !selectedIds || selectedIds.has(id);
  const matchesReference = (change: ReferenceChange) =>
    !selectedIds ||
    selectedIds.has(change.item.changeId) ||
    referenceChangeIds(change).some((id) => selectedIds.has(id));

  const natives =
    scope === "metadata"
      ? []
      : [...suggestionPositions(state.doc).keys()].filter(matchesSelected);
  const baseReferences =
    scope === "metadata"
      ? []
      : (cachedReferences ??
        (reference ? referenceChanges(reference, state.doc, base) : []));
  const initialReferences = baseReferences.filter(
    (change) =>
      !ignored.has(change.item.changeId) &&
      (!selectedIds ||
        (!change.overlapsSuggestion && matchesReference(change))),
  );
  const selectedRefMemberIds = new Set(
    initialReferences.flatMap(referenceChangeIds),
  );

  const source = reviewState(state.doc).sourceMetadata?.markdown;
  const referenceDoc =
    reference && ("changes" in reference ? reference.doc : reference);
  const otherSource =
    referenceDoc && reviewState(referenceDoc).sourceMetadata?.markdown;
  const beforeMetadata = documentMetadata(source ?? "");
  const otherMetadata = documentMetadata(otherSource ?? "");
  const frontmatterInContent = Boolean(
    state.doc.attrs.frontmatterInContent ||
      state.doc.firstChild?.type.name === "yamlFrontmatter" ||
      referenceDoc?.firstChild?.type.name === "yamlFrontmatter",
  );
  const metadataPending =
    source !== undefined &&
    otherSource !== undefined &&
    (frontmatterInContent
      ? beforeMetadata.endmatter !== otherMetadata.endmatter
      : !sameMetadata(beforeMetadata, otherMetadata)) &&
    !ignored.has("document-metadata") &&
    matchesSelected("document-metadata");

  if (
    selectedIds &&
    natives.length === 0 &&
    initialReferences.length === 0 &&
    !metadataPending
  ) {
    return tr;
  }

  const passages = [
    ...initialReferences.map((change) => ({
      ...change,
      oldText: change.item.oldText,
      newText: change.item.newText,
      keptIds: referenceChangeIds(change),
    })),
    ...natives.map((id) => ({
      ...suggestionDetail(state.doc, id),
      keptIds: [id],
    })),
  ].sort((a, b) => a.from - b.from || a.to - b.to);
  const append = (next: Transaction) => {
    for (const step of next.steps) tr.step(step);
  };
  const nativeDecisions = () => {
    const visibleReferenceIds = (changes: readonly ReferenceChange[]) =>
      changes
        .filter((change) => !change.overlapsSuggestion)
        .flatMap(referenceChangeIds);
    const beforeIds =
      record && reference && scope !== "metadata"
        ? new Set(
            visibleReferenceIds(
              tr.doc.content.eq(state.doc.content)
                ? baseReferences
                : referenceChanges(reference, tr.doc, base),
            ),
          )
        : null;
    if (!applySuggestionDecisions(tr, natives, decision))
      throw new Error("A suggestion moved. Review it before deciding.");
    if (beforeIds && reference) {
      const addedIds = visibleReferenceIds(
        referenceChanges(reference, tr.doc, base),
      ).filter((id) => !beforeIds.has(id));
      if (addedIds.length > 0) {
        setReviewState(tr, "kept", [
          ...new Set([...(reviewState(tr.doc).kept ?? []), ...addedIds]),
        ]);
      }
    }
  };
  if (decision === "reject" && natives.length > 0) nativeDecisions();
  const findMatchingLiveReferences = () =>
    reference && scope !== "metadata"
      ? referenceChanges(reference, tr.doc, base)
          .filter(
            (change) =>
              !change.overlapsSuggestion &&
              !ignored.has(change.item.changeId) &&
              (!selectedIds ||
                referenceChangeIds(change).some((id) =>
                  selectedRefMemberIds.has(id),
                )),
          )
          .sort((a, b) => b.from - a.from || b.to - a.to)
      : [];
  const refs =
    selectedIds && initialReferences.length === 0
      ? []
      : selectedIds && !(natives.length > 0 && decision === "reject")
        ? [...initialReferences].sort((a, b) => b.from - a.from || b.to - a.to)
        : findMatchingLiveReferences();
  for (const change of refs) {
    if ((decision === "accept") === (base === "new")) {
      if (record)
        setReviewState(tr, "kept", [
          ...new Set([
            ...(reviewState(tr.doc).kept ?? []),
            ...referenceChangeIds(change),
          ]),
        ]);
    } else {
      let next = revertReferenceChange(
        EditorState.create({ doc: tr.doc }),
        change,
      );
      if (!next && selectedIds && reference) {
        const changeMembers = new Set(referenceChangeIds(change));
        const liveMatch = findMatchingLiveReferences().find((candidate) =>
          referenceChangeIds(candidate).some((id) => changeMembers.has(id)),
        );
        if (liveMatch) {
          next = revertReferenceChange(
            EditorState.create({ doc: tr.doc }),
            liveMatch,
          );
        }
      }
      if (!next) throw new Error("A passage moved. Review it before deciding.");
      append(next);
    }
  }
  if (decision === "accept" && natives.length > 0) nativeDecisions();
  const selectedMetadata =
    (decision === "accept") === (base === "new")
      ? beforeMetadata
      : otherMetadata;
  const afterMetadata = frontmatterInContent
    ? { ...selectedMetadata, frontmatter: beforeMetadata.frontmatter }
    : selectedMetadata;
  if (metadataPending && source !== undefined) {
    const markdown = withDocumentMetadata(source, afterMetadata);
    const parsed = criticMarkdownToEditorState(markdown);
    setReviewState(tr, "sourceMetadata", {
      ...reviewState(tr.doc).sourceMetadata,
      sourceSpelling: undefined,
      markdown,
      frontmatter: parsed.frontmatter,
      endmatter: parsed.endmatter,
    });
    if (record && sameMetadata(beforeMetadata, afterMetadata))
      setReviewState(tr, "kept", [
        ...new Set([...(reviewState(tr.doc).kept ?? []), "document-metadata"]),
      ]);
  }
  if (!record) return tr;

  // Overlapping suggestions and reference changes form one reversible passage.
  // Separate archives would invalidate each other during the same bulk choice.
  const groups: (typeof passages)[] = [];
  for (const passage of passages) {
    const previous = groups[groups.length - 1];
    if (
      previous &&
      (passage.from < Math.max(...previous.map((item) => item.to)) ||
        (passage.from === passage.to &&
          previous.some(
            (item) => item.from === passage.from && item.to === passage.to,
          )))
    )
      previous.push(passage);
    else groups.push([passage]);
  }
  const previous = mapReviewedChanges(reviewedChanges(state.doc), tr);
  const reviewed: ReviewedChange[] = groups.map((group) => {
    const start = Math.min(...group.map((item) => item.from));
    const end = Math.max(...group.map((item) => item.to));
    const from = tr.mapping.map(start, -1);
    const to = tr.mapping.map(end, 1);
    const restore = state.doc.slice(start, end);
    const current = tr.doc.slice(from, to);
    return {
      id: createReviewedChangeId(),
      frontmatterInContent: true,
      decision,
      oldText: group
        .map((item) => item.oldText)
        .filter(Boolean)
        .join("\n"),
      newText: group
        .map((item) => item.newText)
        .filter(Boolean)
        .join("\n"),
      inverse: current.eq(restore)
        ? []
        : [new ReplaceStep(from, to, restore).toJSON()],
      guard: { from, to, slice: current.toJSON() },
      keptIds: group.flatMap((item) => item.keptIds),
    };
  });
  if (metadataPending)
    reviewed.push({
      id: createReviewedChangeId(),
      frontmatterInContent: true,
      decision,
      oldText:
        [
          (base === "new" ? otherMetadata : beforeMetadata).frontmatter,
          (base === "new" ? otherMetadata : beforeMetadata).endmatter,
        ]
          .filter(Boolean)
          .join("\n") || "No metadata",
      newText:
        [
          (base === "new" ? beforeMetadata : otherMetadata).frontmatter,
          (base === "new" ? beforeMetadata : otherMetadata).endmatter,
        ]
          .filter(Boolean)
          .join("\n") || "No metadata",
      inverse: [],
      guard: { from: 0, to: 0, slice: null },
      keptId: "document-metadata",
      metadata: { before: beforeMetadata, after: afterMetadata },
    });
  return setReviewState(tr, "reviewed", [...previous, ...reviewed]);
}

/** Shared semantics for real bulk decisions and detached outcome previews. */
export function decideReviewChanges(
  state: EditorState,
  reference: Node | FrozenComparison | null,
  base: BaseSide,
  decision: ReviewDecision,
  record: boolean,
  scope: "all" | "metadata" = "all",
): Transaction {
  return applyBulkDecisions(state, reference, base, decision, record, {
    scope,
  });
}

/** Decide an explicit subset of selected native suggestions and reference diffs atomically. */
export function decideSelectedReviewChanges(
  state: EditorState,
  reference: Node | FrozenComparison | null,
  base: BaseSide,
  decision: ReviewDecision,
  selectedIds: ReadonlySet<string>,
  record: boolean,
  cachedReferences?: readonly ReferenceChange[],
): Transaction {
  return applyBulkDecisions(state, reference, base, decision, record, {
    scope: "all",
    selectedIds,
    cachedReferences,
  });
}
