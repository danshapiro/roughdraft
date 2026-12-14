import { reviewDocumentJSON, reviewState } from "./revision-review-state";
import type { Node } from "@tiptap/pm/model";
import { browserPath } from "./browser-base-path";
import {
  criticMarkdownToEditorState,
  editorStateToCriticMarkdown,
} from "./critic-markup";
import {
  acceptedDocument,
  cleanRevisionSourceMarkdown,
  createSourceSpellingPreserver,
  downloadRevisionBlob,
  editableMarkdownOptions,
  sameRevisionMarkup,
} from "./revision-markdown";
import { outcomeDocument } from "./revision-outcomes";
import type { BaseSide, FrozenComparison } from "./revision-reference";

/** Use the complete detached outcome, independently of the visible preview. */
export function acceptedRevisionDownload(
  current: Node,
  reference: Node | FrozenComparison | null,
  base: BaseSide,
): string {
  const outcome = outcomeDocument(current, reference, base, "accept");
  const metadata = reviewState(outcome).sourceMetadata;
  const canonical = editorStateToCriticMarkdown(
    reviewDocumentJSON(outcome),
    new Map(),
    {
      frontmatter: metadata?.frontmatter,
      endmatter: metadata?.endmatter,
    },
  );
  const referenceDoc =
    reference && ("changes" in reference ? reference.doc : reference);
  const source = reviewState(
    base === "old" && referenceDoc ? referenceDoc : current,
  ).sourceMetadata?.markdown;
  if (typeof source !== "string") return canonical;
  const parsed = criticMarkdownToEditorState(source, editableMarkdownOptions);
  const clean = cleanRevisionSourceMarkdown(source);
  const before = editorStateToCriticMarkdown(
    acceptedDocument(parsed.doc),
    new Map(),
    { frontmatter: parsed.frontmatter, endmatter: parsed.endmatter },
  );
  if (!sameRevisionMarkup(clean, before)) return canonical;
  const preserved = createSourceSpellingPreserver(clean, before)(canonical);
  // Retain the proposed source's spelling only when it still represents the
  // complete accepted outcome, including buffered edits and suggestions.
  return preserved !== null && sameRevisionMarkup(preserved, canonical)
    ? preserved
    : canonical;
}

export async function downloadRevisionDiskFile(
  id: string,
  filename: string,
  signal: AbortSignal,
): Promise<void> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(
    browserPath(`/api/comparisons/${encodeURIComponent(id)}/file`),
    { cache: "no-store", signal: AbortSignal.any([signal, timeout]) },
  );
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(details?.error ?? "The file could not be downloaded.");
  }
  const blob = await response.blob();
  signal.throwIfAborted();
  downloadRevisionBlob(blob, filename);
}
