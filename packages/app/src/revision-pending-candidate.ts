import { getSchema } from "@tiptap/core";
import { Fragment, type Node } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import type { ComparisonReviewData } from "./comparison-types";
import { criticMarkdownToEditorState } from "./critic-markup";
import {
  createEditorExtensions,
  SUGGESTED_PARAGRAPH_SENTINEL,
} from "./editor-extensions";
import {
  cleanRevisionSourceMarkdown,
  createSourceSpellingPreserver,
  editableMarkdownOptions,
} from "./revision-markdown";
import { projectAcceptedDocument } from "./revision-projection";
import { referenceChangeIds, referenceChanges } from "./revision-reference";
import { serializeRevisionNode } from "./revision-review-cache";
import type { RevisionDraft } from "./revision-session";

let editorSchema: ReturnType<typeof getSchema> | undefined;

/** The frozen candidate becomes editable feedback, never accepted file content. */
export function preparePendingCandidateDraft(
  review: ComparisonReviewData,
  draft: RevisionDraft,
): RevisionDraft {
  try {
    return materializePendingCandidateDraft(review, draft);
  } catch (error) {
    console.warn(
      JSON.stringify({
        severity: "warning",
        component: "revision-editor",
        event: "pending-candidate-preparation-deferred",
        reviewId: review.id,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return draft;
  }
}

function materializePendingCandidateDraft(
  review: ComparisonReviewData,
  draft: RevisionDraft,
): RevisionDraft {
  if (review.mode === "document" || review.baseVersion !== "old") return draft;
  editorSchema ??= getSchema(createEditorExtensions(""));
  const schema = editorSchema;
  const parsed = criticMarkdownToEditorState(
    draft.markdown,
    editableMarkdownOptions,
  );
  const current = schema.nodeFromJSON(parsed.doc);
  const candidate = schema.nodeFromJSON(
    criticMarkdownToEditorState(review.afterText, editableMarkdownOptions).doc,
  );
  const owned = new Set(draft.materializedReferences ?? []);
  const kept = new Set(Object.keys(draft.decisions));
  const changes = referenceChanges(candidate, current, "old").filter(
    (change) =>
      !change.overlapsSuggestion &&
      !referenceChangeIds(change).some((id) => owned.has(id) || kept.has(id)),
  );
  if (!changes.length) return draft;
  const transaction = new Transform(current);
  for (const change of [...changes].reverse()) {
    const old = current.slice(change.from, change.to).content;
    const next = change.restore;
    const marked = (content: Fragment, kind: string): Fragment => {
      const attrs = { ...change.item.change, kind };
      const mark = schema.marks.criticChange.create(attrs);
      if (!change.structural)
        return Fragment.fromArray(
          content.content.map((node) => node.mark(mark.addToSet(node.marks))),
        );
      const doc = current.type.create(null, content);
      const transform = new Transform(doc);
      const empty: number[] = [];
      doc.descendants((node, position) => {
        if (node.isInline)
          transform.addMark(position, position + node.nodeSize, mark);
        if (node.isTextblock && !node.content.size) empty.push(position + 1);
      });
      for (const position of empty.reverse())
        transform.insert(
          position,
          schema.text(SUGGESTED_PARAGRAPH_SENTINEL, [mark]),
        );
      return Fragment.from(
        schema.nodes.criticChangeBlock.create(
          { change: attrs },
          transform.doc.content,
        ),
      );
    };
    const parts: Node[] = [];
    if (old.size)
      parts.push(
        ...marked(old, next.size ? "substitution-old" : "deletion").content,
      );
    if (next.size)
      parts.push(
        ...marked(next, old.size ? "substitution-new" : "addition").content,
      );
    transaction.replaceWith(change.from, change.to, parts);
    for (const id of referenceChangeIds(change)) owned.add(id);
  }
  // Refuse preparation if a structural conversion changes the accepted body.
  if (
    !projectAcceptedDocument(transaction.doc).doc.content.eq(
      projectAcceptedDocument(current).doc.content,
    )
  )
    throw new Error("Pending candidate preparation changed accepted content");
  const comments = new Map(
    draft.reviewComments.map((comment) => [comment.id, comment]),
  );
  const options = {
    frontmatter: parsed.frontmatter,
    endmatter: parsed.endmatter,
  };
  const originalCanonical = serializeRevisionNode(current, comments, options);
  const nextCanonical = serializeRevisionNode(
    transaction.doc,
    comments,
    options,
  );
  const preserved = createSourceSpellingPreserver(
    draft.markdown,
    originalCanonical,
  )(nextCanonical);
  const markdown =
    preserved ??
    createSourceSpellingPreserver(
      draft.markdown,
      originalCanonical,
      "lines",
    )(nextCanonical) ??
    nextCanonical;
  const roundTrip = schema.nodeFromJSON(
    criticMarkdownToEditorState(markdown, editableMarkdownOptions).doc,
  );
  if (
    !projectAcceptedDocument(roundTrip).doc.content.eq(
      projectAcceptedDocument(current).doc.content,
    )
  )
    throw new Error("Pending candidate serialization changed accepted content");
  console.info(
    JSON.stringify({
      severity: "info",
      component: "revision-editor",
      event: "pending-candidate-prepared",
      reviewId: review.id,
      passages: changes.length,
    }),
  );
  return {
    ...draft,
    markdown,
    cleanMarkdown:
      draft.cleanMarkdown ?? cleanRevisionSourceMarkdown(draft.markdown),
    materializedReferences: [...owned],
  };
}
