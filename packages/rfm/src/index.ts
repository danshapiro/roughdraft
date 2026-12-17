export {
  adoptReviewDisk,
  type ReviewDiskBase,
} from "./review-disk-adopt.js";
export {
  reviewHistoryProposalIds,
  nextReviewIdentity,
} from "./review-identities.js";
export { contentSignature, sameHistoryEntry } from "./review-values.js";
export { hasUnsubmittedReviewFeedback } from "./review-feedback.js";
export type { ReviewMergeOptions } from "./review-merge.js";
export {
  mergeReviewDrafts,
  renumberReviewDraft,
  reviewDraftSignature,
  sameReviewDraft,
} from "./review-merge.js";
export type * from "./review-sync.js";

export type RfmDiagnosticSeverity = "error" | "warning";

export interface RfmDiagnostic {
  severity: RfmDiagnosticSeverity;
  code: string;
  message: string;
  offset: number;
  line: number;
  column: number;
}

export interface RfmValidationSummary {
  comments: number;
  suggestions: number;
  legacyMetadata: number;
}

export interface RfmValidationResult {
  format: "roughdraft-flavored-markdown";
  version: "0.2";
  ok: boolean;
  diagnostics: RfmDiagnostic[];
  errors: RfmDiagnostic[];
  warnings: RfmDiagnostic[];
  summary: RfmValidationSummary;
}

export type RfmReviewItemKind = "comment" | "suggestion" | "reply";
export type RfmSuggestionKind = "addition" | "deletion" | "substitution";

export interface RfmReviewItem {
  id: string;
  kind: RfmReviewItemKind;
  suggestionKind?: RfmSuggestionKind;
  parentId: string | null;
  author: string | null;
  createdAt: string | null;
  status: string | null;
  text: string;
  originalText?: string;
  replacementText?: string;
  anchorText?: string;
  offset: number;
  endOffset: number;
  line: number;
  column: number;
}

export interface RfmReviewIndexSummary {
  comments: number;
  replies: number;
  suggestions: number;
  unresolved: number;
}

export interface RfmReviewIndex {
  format: "roughdraft-flavored-markdown";
  version: "0.2";
  items: RfmReviewItem[];
  diagnostics: RfmDiagnostic[];
  summary: RfmReviewIndexSummary;
}

export interface AppendRoughdraftReplyOptions {
  parentId: string;
  message: string;
  author?: string;
  at?: string;
  id?: string;
}

export interface AppendRoughdraftDocumentCommentOptions {
  message: string;
  author?: string;
  at?: string;
  id?: string;
}

export interface MarkRoughdraftResolvedOptions {
  targetId: string;
  summary?: string;
}

interface Metadata {
  attrs: Map<string, string>;
  kind: "canonical" | "legacy" | "reference";
  offset: number;
  endOffset: number;
}

const CRITICMARKUP_CLOSE_DELIMITER_PATTERN = /<<}|\+\+}|--}|~~}|==}/;

interface IdReference {
  id: string;
  kind: "comment" | "suggestion";
  offset: number;
  endmatterBacked?: boolean;
  content?: string;
}

interface ReplyReference {
  id: string;
  parentId: string;
  offset: number;
}

interface FenceState {
  marker: "`" | "~";
  length: number;
  containerIndent?: number;
  quoteDepth?: number;
}

interface ParsedComment {
  content: string;
  metadata: Metadata | null;
  offset: number;
  markerEndOffset: number;
  endOffset: number;
}

interface ParsedSuggestion {
  suggestionKind: RfmSuggestionKind;
  text: string;
  originalText?: string;
  replacementText?: string;
  metadata: Metadata | null;
  offset: number;
  markerEndOffset: number;
  endOffset: number;
}

interface YamlMetadataEntry {
  body?: string;
  by?: string;
  at?: string;
  re?: string;
  status?: string;
  resolved?: string;
  [key: string]: unknown;
}

interface RoughdraftEndmatter {
  comments: Map<string, YamlMetadataEntry>;
  suggestions: Map<string, YamlMetadataEntry>;
  data: Record<string, unknown> | null;
  raw: string | null;
  offset: number | null;
  diagnostics: Array<{ code: string; message: string; offset: number }>;
}

const RFM_VERSION = "0.2" as const;
const requiredMetadataAttributes = ["id", "by", "at"] as const;
const dateTimePattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const attributeNamePattern = /^[A-Za-z][A-Za-z0-9_-]*$/;

function frontmatterLength(markdown: string): number {
  return (
    markdown.match(
      /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/,
    )?.[0].length ?? 0
  );
}

/** Literal YAML references remain reserved when allocating or aliasing review IDs. */
export function roughdraftFrontmatterReviewIds(markdown: string): string[] {
  const end = frontmatterLength(markdown);
  if (!end) return [];
  return [
    ...new Set(
      [
        ...markdown
          .slice(0, end)
          .matchAll(
            /\{#([A-Za-z][A-Za-z0-9_-]*)\}|\bid="([A-Za-z][A-Za-z0-9_-]*)"/g,
          ),
      ].map((match) => match[1] ?? match[2]),
    ),
  ];
}

// YAML values may quote literal CriticMarkup. Only entries explicitly written
// by the editor as frontmatter anchors opt into review parsing in that region.
function frontmatterAnchorProposals(
  markdown: string,
  from: number,
  to: number,
  endmatter: RoughdraftEndmatter,
): ParsedSuggestion[] {
  const proposals: ParsedSuggestion[] = [];
  for (let at = from; at < to; ) {
    if (markdown[at] === "\\") {
      at += 2;
      continue;
    }
    const proposal =
      markdown[at] === "{" ? parseSuggestion(markdown, at, () => {}) : null;
    if (
      proposal &&
      proposal.endOffset <= to &&
      endmatter.suggestions.get(proposal.metadata?.attrs.get("id") ?? "")
        ?.frontmatterAnchor === true
    ) {
      proposals.push(proposal);
      at = proposal.endOffset;
    } else at++;
  }
  return proposals;
}

function frontmatterReviewAt(
  markdown: string,
  offset: number,
  endmatter: RoughdraftEndmatter,
): boolean {
  if (markdown[offset] !== "{") return false;
  const noop = () => {};
  if (markdown.startsWith("{==", offset)) {
    const end = findRoughdraftDelimiter(markdown, "==}", offset + 3);
    if (end < 0) return false;
    return frontmatterReviewAt(markdown, end + 3, endmatter);
  }
  const comment = markdown.startsWith("{>>", offset)
    ? parseComment(markdown, offset, noop)
    : null;
  if (comment)
    return (
      endmatter.comments.get(comment.metadata?.attrs.get("id") ?? "")
        ?.frontmatterAnchor === true
    );
  const suggestion = parseSuggestion(markdown, offset, noop);
  return Boolean(
    suggestion &&
      endmatter.suggestions.get(suggestion.metadata?.attrs.get("id") ?? "")
        ?.frontmatterAnchor === true,
  );
}

export function validateRoughdraftMarkdown(
  markdown: string,
): RfmValidationResult {
  const lineStarts = createLineStarts(markdown);
  const endmatter = parseRoughdraftEndmatter(markdown);
  const diagnostics: RfmDiagnostic[] = [];
  const ids = new Map<string, IdReference>();
  const replies: ReplyReference[] = [];
  const summary: RfmValidationSummary = {
    comments: 0,
    suggestions: 0,
    legacyMetadata: 0,
  };

  const addDiagnostic = (
    severity: RfmDiagnosticSeverity,
    code: string,
    message: string,
    offset: number,
  ) => {
    diagnostics.push({
      severity,
      code,
      message,
      offset,
      ...locationForOffset(lineStarts, offset),
    });
  };

  for (const diagnostic of endmatter.diagnostics) {
    addDiagnostic(
      "error",
      diagnostic.code,
      diagnostic.message,
      diagnostic.offset,
    );
  }

  const validateMetadata = (
    metadata: Metadata | null,
    kind: "comment" | "suggestion",
    markerOffset: number,
    content?: string,
  ) => {
    if (!metadata) {
      for (const attribute of requiredMetadataAttributes) {
        addDiagnostic(
          "error",
          `missing-metadata-${attribute}`,
          `Missing required metadata attribute \`${attribute}\`.`,
          markerOffset,
        );
      }
      return;
    }

    if (metadata.kind === "reference") {
      const id = metadata.attrs.get("id");
      const entry =
        kind === "comment"
          ? endmatter.comments.get(id ?? "")
          : endmatter.suggestions.get(id ?? "");

      if (!id || !entry) {
        addDiagnostic(
          "error",
          "missing-endmatter-entry",
          `Missing YAML endmatter entry for review id \`${id ?? ""}\`.`,
          metadata.offset,
        );
        return;
      }

      const existing = ids.get(id);
      const body =
        content === "" && typeof entry.body === "string" ? entry.body : content;
      const repeatedComment =
        kind === "comment" &&
        existing?.kind === "comment" &&
        existing.endmatterBacked &&
        existing.content === body;
      if (existing && !repeatedComment) {
        addDiagnostic(
          "error",
          "duplicate-id",
          `Duplicate review id \`${id}\`.`,
          metadata.offset,
        );
      } else if (!existing) {
        ids.set(id, {
          id,
          kind,
          offset: metadata.offset,
          endmatterBacked: true,
          content: body,
        });
      }

      validateEndmatterEntry(id, entry, metadata.offset, addDiagnostic, false);
      return repeatedComment;
    }

    if (metadata.kind === "legacy") {
      summary.legacyMetadata += 1;
      addDiagnostic(
        "warning",
        "legacy-metadata",
        "Legacy metadata is accepted, but canonical attribute metadata is preferred.",
        metadata.offset,
      );
    }

    for (const attribute of requiredMetadataAttributes) {
      if (!metadata.attrs.get(attribute)) {
        addDiagnostic(
          "error",
          `missing-metadata-${attribute}`,
          `Missing required metadata attribute \`${attribute}\`.`,
          metadata.offset,
        );
      }
    }

    const at = metadata.attrs.get("at");
    if (at && !isValidDateTime(at)) {
      addDiagnostic(
        "error",
        "invalid-metadata-at",
        `Metadata attribute \`at\` must be an ISO 8601 date-time.`,
        metadata.offset,
      );
    }

    const id = metadata.attrs.get("id");
    if (id) {
      const existing = ids.get(id);
      if (existing) {
        addDiagnostic(
          "error",
          "duplicate-id",
          `Duplicate review id \`${id}\`.`,
          metadata.offset,
        );
      } else {
        ids.set(id, { id, kind, offset: metadata.offset });
      }
    }

    const parentId = metadata.attrs.get("re");
    if (kind === "comment" && id && parentId) {
      replies.push({ id, parentId, offset: metadata.offset });
    }
  };

  let offset = 0;
  const scanEndOffset = endmatter.offset ?? markdown.length;
  const frontmatterEnd = frontmatterLength(markdown);
  let fence: FenceState | null = null;

  while (offset < scanEndOffset) {
    if (
      offset < frontmatterEnd &&
      !frontmatterReviewAt(markdown, offset, endmatter)
    ) {
      offset++;
      continue;
    }
    if (offset >= frontmatterEnd && isLineStart(markdown, offset)) {
      const fenceMatch = matchFence(markdown, offset, fence);
      if (fenceMatch) {
        fence = fence ? null : fenceMatch.fence;
        offset = nextLineOffset(markdown, offset);
        continue;
      }
    }

    if (fence) {
      offset = nextLineOffset(markdown, offset);
      continue;
    }

    if (markdown[offset] === "\\") {
      offset += 2;
      continue;
    }

    const codeSpanEnd =
      offset < frontmatterEnd ? null : matchInlineCodeSpan(markdown, offset);
    if (codeSpanEnd !== null) {
      offset = codeSpanEnd;
      continue;
    }

    if (markdown.startsWith("{==", offset)) {
      const end = markdown.indexOf("==}", offset + 3);
      if (end === -1) {
        addDiagnostic(
          "error",
          "unclosed-highlight",
          "Highlight marker is missing closing `==}`.",
          offset,
        );
        offset += 3;
        continue;
      }

      if (offset < frontmatterEnd)
        for (const proposal of frontmatterAnchorProposals(
          markdown,
          offset + 3,
          end,
          endmatter,
        )) {
          summary.suggestions++;
          validateMetadata(proposal.metadata, "suggestion", proposal.offset);
        }
      let nextOffset = end + 3;
      let anchoredComments = 0;
      while (markdown.startsWith("{>>", nextOffset)) {
        const parsed = parseComment(markdown, nextOffset, addDiagnostic);
        if (!parsed) break;
        anchoredComments += 1;
        if (
          !validateMetadata(
            parsed.metadata,
            "comment",
            nextOffset,
            parsed.content,
          )
        )
          summary.comments += 1;
        nextOffset = parsed.endOffset;
      }

      offset = anchoredComments > 0 ? nextOffset : end + 3;
      continue;
    }

    if (markdown.startsWith("{>>", offset)) {
      const parsed = parseComment(markdown, offset, addDiagnostic);
      if (parsed) {
        if (
          !validateMetadata(parsed.metadata, "comment", offset, parsed.content)
        )
          summary.comments += 1;
        offset = parsed.endOffset;
        continue;
      }
    }

    const parsedSuggestion = parseSuggestion(markdown, offset, addDiagnostic);
    if (parsedSuggestion) {
      summary.suggestions += 1;
      validateMetadata(parsedSuggestion.metadata, "suggestion", offset);
      offset = parsedSuggestion.endOffset;
      continue;
    }

    offset += 1;
  }

  for (const [id, entry] of endmatter.comments) {
    if (!entry.body && !entry.re) continue;

    const existing = ids.get(id);
    if (existing) {
      // A compact inline reference and its body metadata describe one item.
      // Repeated inline IDs are still diagnosed while scanning the document.
      if (existing.kind === "comment" && existing.endmatterBacked) continue;
      addDiagnostic(
        "error",
        "duplicate-id",
        `Duplicate review id \`${id}\`.`,
        endmatter.offset ?? 0,
      );
      continue;
    }

    ids.set(id, { id, kind: "comment", offset: endmatter.offset ?? 0 });
    summary.comments += 1;
    validateEndmatterEntry(
      id,
      entry,
      endmatter.offset ?? 0,
      addDiagnostic,
      Boolean(entry.re),
    );
    if (entry.re) {
      replies.push({
        id,
        parentId: String(entry.re),
        offset: endmatter.offset ?? 0,
      });
    }
  }

  for (const reply of replies) {
    if (reply.id === reply.parentId) {
      addDiagnostic(
        "error",
        "self-reply",
        `Comment \`${reply.id}\` must not reply to itself.`,
        reply.offset,
      );
      continue;
    }

    if (reply.parentId && !ids.has(reply.parentId)) {
      addDiagnostic(
        "warning",
        "missing-reply-target",
        `Comment reply \`re="${reply.parentId}"\` points to a missing id.`,
        reply.offset,
      );
    }
  }

  for (const [id] of endmatter.suggestions) {
    if (endmatter.comments.has(id)) {
      addDiagnostic(
        "error",
        "duplicate-id",
        `Duplicate review id \`${id}\` across comments and suggestions endmatter.`,
        endmatter.offset ?? 0,
      );
    }
  }

  diagnostics.sort((a, b) => a.offset - b.offset);
  const errors = diagnostics.filter(
    (diagnostic) => diagnostic.severity === "error",
  );
  const warnings = diagnostics.filter(
    (diagnostic) => diagnostic.severity === "warning",
  );

  return {
    format: "roughdraft-flavored-markdown",
    version: RFM_VERSION,
    ok: errors.length === 0,
    diagnostics,
    errors,
    warnings,
    summary,
  };
}

/** @internal Exact inline fragments, before same-ID comment references coalesce. */
export interface RfmReviewRange {
  from: number;
  to: number;
}

/** @internal Read merge inputs without computing unused validation diagnostics. */
export function scanRoughdraftReview(markdown: string): {
  items: RfmReviewItem[];
  ranges: RfmReviewRange[];
  frontmatterEnd: number;
} {
  const lineStarts = createLineStarts(markdown);
  const endmatter = parseRoughdraftEndmatter(markdown);
  const items: RfmReviewItem[] = [];
  const ranges: RfmReviewRange[] = [];
  const referencedComments = new Map<string, RfmReviewItem>();
  const noopDiagnostic = () => {};

  const addComment = (
    parsed: ParsedComment,
    anchorText?: string,
    anchorFrom = parsed.offset,
  ) => {
    ranges.push({ from: anchorFrom, to: parsed.endOffset });
    const attrs = hydrateMetadataAttrs(parsed.metadata, endmatter, "comment");
    if (
      anchorText !== undefined &&
      parsed.offset < frontmatterEnd &&
      attrs.get("codeAnchorEncoding") === "backslash"
    )
      anchorText = projectRoughdraftMarkdown(
        anchorText,
        undefined,
        endmatter,
        true,
      ).text;
    const id = attrs.get("id") ?? `comment-${parsed.offset.toString()}`;
    const parentId = attrs.get("re") ?? null;
    const text =
      parsed.content === "" && parsed.metadata?.kind === "reference"
        ? (attrs.get("body") ?? "")
        : parsed.content;
    const existing =
      parsed.metadata?.kind === "reference"
        ? referencedComments.get(id)
        : undefined;
    if (existing?.text === text) {
      if (anchorText !== undefined)
        existing.anchorText = (existing.anchorText ?? "") + anchorText;
      existing.endOffset = parsed.endOffset;
      return;
    }

    const item: RfmReviewItem = {
      id,
      kind: parentId ? "reply" : "comment",
      parentId,
      author: attrs.get("by") ?? null,
      createdAt: attrs.get("at") ?? null,
      status: attrs.get("status") ?? null,
      text,
      anchorText,
      offset: parsed.offset,
      endOffset: parsed.endOffset,
      ...locationForOffset(lineStarts, parsed.offset),
    };
    items.push(item);
    if (parsed.metadata?.kind === "reference" && !existing)
      referencedComments.set(id, item);
  };

  const addSuggestion = (parsed: ParsedSuggestion, range = true) => {
    if (range) ranges.push({ from: parsed.offset, to: parsed.endOffset });
    const attrs = hydrateMetadataAttrs(
      parsed.metadata,
      endmatter,
      "suggestion",
    );
    const literal = (text: string | undefined) =>
      text !== undefined && attrs.get("literalChangeEncoding") === "backslash"
        ? text.replace(/\\([\\{}>])/g, "$1")
        : text;
    const id = attrs.get("id") ?? `suggestion-${parsed.offset.toString()}`;

    items.push({
      id,
      kind: "suggestion",
      suggestionKind: parsed.suggestionKind,
      parentId: null,
      author: attrs.get("by") ?? null,
      createdAt: attrs.get("at") ?? null,
      status: attrs.get("status") ?? null,
      text: literal(parsed.text) ?? "",
      originalText: literal(parsed.originalText),
      replacementText: literal(parsed.replacementText),
      offset: parsed.offset,
      endOffset: parsed.endOffset,
      ...locationForOffset(lineStarts, parsed.offset),
    });
  };

  let offset = 0;
  const scanEndOffset = endmatter.offset ?? markdown.length;
  const frontmatterEnd = frontmatterLength(markdown);
  // Line starts, escapes, inline code and review openers keep their parser path.
  const ordinary = /[^\\\n`{]+/y;
  let fence: FenceState | null = null;

  while (offset < scanEndOffset) {
    if (
      offset < frontmatterEnd &&
      !frontmatterReviewAt(markdown, offset, endmatter)
    ) {
      offset++;
      continue;
    }
    if (offset >= frontmatterEnd && isLineStart(markdown, offset)) {
      const fenceMatch = matchFence(markdown, offset, fence);
      if (fenceMatch) {
        fence = fence ? null : fenceMatch.fence;
        offset = nextLineOffset(markdown, offset);
        continue;
      }
    }

    if (fence) {
      offset = nextLineOffset(markdown, offset);
      continue;
    }

    if (markdown[offset] === "\\") {
      offset += 2;
      continue;
    }

    const codeSpanEnd =
      offset < frontmatterEnd ? null : matchInlineCodeSpan(markdown, offset);
    if (codeSpanEnd !== null) {
      offset = codeSpanEnd;
      continue;
    }

    if (markdown[offset] !== "{") {
      ordinary.lastIndex = offset;
      offset = ordinary.exec(markdown)
        ? Math.min(ordinary.lastIndex, scanEndOffset)
        : offset + 1;
      continue;
    }

    if (markdown.startsWith("{==", offset)) {
      const end = markdown.indexOf("==}", offset + 3);
      if (end === -1) {
        offset += 3;
        continue;
      }

      const anchorText = markdown.slice(offset + 3, end);
      if (offset < frontmatterEnd)
        for (const proposal of frontmatterAnchorProposals(
          markdown,
          offset + 3,
          end,
          endmatter,
        ))
          addSuggestion(proposal, false);
      let nextOffset = end + 3;
      let anchoredComments = 0;
      while (markdown.startsWith("{>>", nextOffset)) {
        const parsed = parseComment(markdown, nextOffset, noopDiagnostic);
        if (!parsed) break;
        addComment(parsed, anchorText, offset);
        anchoredComments += 1;
        nextOffset = parsed.endOffset;
      }

      offset = anchoredComments > 0 ? nextOffset : end + 3;
      continue;
    }

    if (markdown.startsWith("{>>", offset)) {
      const parsed = parseComment(markdown, offset, noopDiagnostic);
      if (parsed) {
        addComment(parsed);
        offset = parsed.endOffset;
        continue;
      }
    }

    const parsedSuggestion = parseSuggestion(markdown, offset, noopDiagnostic);
    if (parsedSuggestion) {
      addSuggestion(parsedSuggestion);
      offset = parsedSuggestion.endOffset;
      continue;
    }

    offset += 1;
  }

  for (const [id, entry] of endmatter.comments) {
    if (!entry.body || items.some((item) => item.id === id)) continue;

    items.push({
      id,
      kind: entry.re ? "reply" : "comment",
      parentId: entry.re ? String(entry.re) : null,
      author: typeof entry.by === "string" ? entry.by : null,
      createdAt: typeof entry.at === "string" ? entry.at : null,
      status: typeof entry.status === "string" ? entry.status : null,
      text: String(entry.body),
      offset: endmatter.offset ?? markdown.length,
      endOffset: endmatter.offset ?? markdown.length,
      ...locationForOffset(lineStarts, endmatter.offset ?? markdown.length),
    });
  }

  return { items, ranges, frontmatterEnd };
}

export function extractRoughdraftReviewIndex(markdown: string): RfmReviewIndex {
  const validation = validateRoughdraftMarkdown(markdown);
  const { items } = scanRoughdraftReview(markdown);
  return {
    format: "roughdraft-flavored-markdown",
    version: RFM_VERSION,
    items,
    diagnostics: validation.diagnostics,
    summary: {
      comments: items.filter((item) => item.kind === "comment").length,
      replies: items.filter((item) => item.kind === "reply").length,
      suggestions: items.filter((item) => item.kind === "suggestion").length,
      unresolved: items.filter((item) => item.status !== "resolved").length,
    },
  };
}

/** Omit pending suggestions and review metadata while preserving source spelling. */
export function cleanRoughdraftMarkdown(markdown: string): string {
  return projectRoughdraftMarkdown(markdown).text;
}

/** Read attachment context using the complete document's metadata and code scopes. */
export function roughdraftAttachmentContexts(
  markdown: string,
  offsets: readonly number[],
): Map<number, string> {
  return projectRoughdraftMarkdown(markdown, offsets).contexts;
}

/** @internal Parsed annotation in both raw source offsets and clean prose offsets. */
export interface RoughdraftEndmatterRecord {
  body?: string;
  by?: string;
  at?: string;
  re?: string;
  status?: string;
  resolved?: string;
  [key: string]: unknown;
}

/** @internal Comment fragment inside a highlight group or standalone point comment. */
export interface RoughdraftProjectedComment {
  id: string;
  hasExplicitId: boolean;
  rawFrom: number;
  rawTo: number;
  content: string;
  parentId: string | null;
  author: string | null;
  createdAt: string | null;
}

/** @internal Highlight anchor carrying one or more inline comments. */
export interface RoughdraftProjectedHighlightGroup {
  kind: "highlight-comments";
  rawFrom: number;
  rawTo: number;
  anchorFrom: number;
  anchorTo: number;
  cleanFrom: number;
  cleanTo: number;
  anchorText: string;
  comments: RoughdraftProjectedComment[];
}

/** @internal Standalone comment without highlighted text. */
export interface RoughdraftProjectedPointComment {
  kind: "point-comment";
  rawFrom: number;
  rawTo: number;
  cleanFrom: number;
  cleanTo: number;
  comment: RoughdraftProjectedComment;
}

/** @internal Pending addition, deletion, or substitution span. */
export interface RoughdraftProjectedSuggestion {
  kind: "suggestion";
  id: string;
  hasExplicitId: boolean;
  suggestionKind: RfmSuggestionKind;
  rawFrom: number;
  rawTo: number;
  cleanFrom: number;
  cleanTo: number;
  rawCleanSlice: string;
  originalText?: string;
  proposedText: string;
  author: string | null;
  createdAt: string | null;
}

/** @internal Headless source/clean mapping for a single RFM document. */
export interface RoughdraftProjection {
  markdown: string;
  bodyEnd: number;
  cleanText: string;
  charRawStart: number[];
  annotations: Array<
    | RoughdraftProjectedHighlightGroup
    | RoughdraftProjectedPointComment
    | RoughdraftProjectedSuggestion
  >;
  endmatter: {
    raw: string | null;
    comments: Map<string, RoughdraftEndmatterRecord>;
    suggestions: Map<string, RoughdraftEndmatterRecord>;
  };
}

const STRUCTURAL_RFM_ERRORS = new Set([
  "unclosed-comment",
  "unclosed-addition",
  "unclosed-deletion",
  "unclosed-substitution",
  "invalid-metadata-syntax",
  "invalid-endmatter-yaml",
  "duplicate-id",
  "self-reply",
]);

/** @internal Map between raw RFM body offsets and clean accepted prose offsets. */
export function inspectRoughdraftProjection(
  markdown: string,
): RoughdraftProjection | null {
  const validation = validateRoughdraftMarkdown(markdown);
  if (
    validation.errors.some((diagnostic) =>
      STRUCTURAL_RFM_ERRORS.has(diagnostic.code),
    )
  ) {
    return null;
  }
  if (roughdraftFrontmatterReviewIds(markdown).length > 0) return null;

  const endmatter = parseRoughdraftEndmatter(markdown);
  if (endmatter.data) {
    for (const key of Object.keys(endmatter.data)) {
      if (key !== "comments" && key !== "suggestions") return null;
    }
  }
  for (const entry of [
    ...endmatter.comments.values(),
    ...endmatter.suggestions.values(),
  ]) {
    if (
      entry.frontmatterAnchor === true ||
      entry.codeAnchorEncoding === "backslash" ||
      entry.literalChangeEncoding === "backslash"
    ) {
      return null;
    }
  }

  const bodyEnd =
    endmatter.offset === null
      ? markdown.length
      : markdown[endmatter.offset - 1] === "\r"
        ? endmatter.offset - 1
        : endmatter.offset;
  const frontmatterEnd = frontmatterLength(markdown);
  if (frontmatterEnd > bodyEnd) return null;

  let cleanText = "";
  const charRawStart: number[] = [];
  const annotations: RoughdraftProjection["annotations"] = [];
  const noopDiagnostic = () => {};
  const pushCleanRun = (from: number, to: number) => {
    if (to <= from) return;
    cleanText += markdown.slice(from, to);
    for (let index = from; index < to; index++) {
      charRawStart.push(index);
    }
  };

  let offset = 0;
  let fence: FenceState | null = null;
  const ordinary = /[^\\\n`{]+/y;
  if (frontmatterEnd > 0) {
    pushCleanRun(0, frontmatterEnd);
    offset = frontmatterEnd;
  }

  while (offset < bodyEnd) {
    if (offset >= frontmatterEnd && isLineStart(markdown, offset)) {
      const marker = matchFence(markdown, offset, fence);
      if (marker) fence = fence ? null : marker.fence;
      if (marker || fence) {
        const next = Math.min(nextLineOffset(markdown, offset), bodyEnd);
        pushCleanRun(offset, next);
        offset = next;
        continue;
      }
    }
    if (markdown[offset] === "\\") {
      const next = Math.min(offset + 2, bodyEnd);
      pushCleanRun(offset, next);
      offset = next;
      continue;
    }
    const codeEnd = matchInlineCodeSpan(markdown, offset);
    if (codeEnd !== null) {
      if (codeEnd > bodyEnd) return null;
      pushCleanRun(offset, codeEnd);
      offset = codeEnd;
      continue;
    }
    if (markdown.startsWith("{==", offset)) {
      const close = markdown.indexOf("==}", offset + 3);
      if (close === -1 || close + 3 > bodyEnd) return null;
      const anchorText = markdown.slice(offset + 3, close);
      if (/\{(?:==|>>|\+\+|--|~~)/.test(anchorText)) return null;
      let cursor = close + 3;
      const comments: RoughdraftProjectedComment[] = [];
      while (markdown.startsWith("{>>", cursor)) {
        const parsed = parseComment(markdown, cursor, noopDiagnostic);
        if (!parsed || parsed.endOffset > bodyEnd) return null;
        const attrs = hydrateMetadataAttrs(
          parsed.metadata,
          endmatter,
          "comment",
        );
        const id = attrs.get("id") ?? `comment-${parsed.offset.toString()}`;
        const hasExplicitId = Boolean(
          parsed.metadata &&
            (parsed.metadata.kind === "reference" ||
              parsed.metadata.attrs.has("id")),
        );
        const content =
          parsed.content === "" && parsed.metadata?.kind === "reference"
            ? (attrs.get("body") ?? "")
            : parsed.content;
        comments.push({
          id,
          hasExplicitId,
          rawFrom: parsed.offset,
          rawTo: parsed.endOffset,
          content,
          parentId: attrs.get("re") ?? null,
          author: attrs.get("by") ?? null,
          createdAt: attrs.get("at") ?? null,
        });
        cursor = parsed.endOffset;
      }
      if (!comments.length) return null;
      const cleanFrom = cleanText.length;
      pushCleanRun(offset + 3, close);
      const cleanTo = cleanText.length;
      annotations.push({
        kind: "highlight-comments",
        rawFrom: offset,
        rawTo: cursor,
        anchorFrom: offset + 3,
        anchorTo: close,
        cleanFrom,
        cleanTo,
        anchorText,
        comments,
      });
      offset = cursor;
      continue;
    }
    if (markdown.startsWith("{>>", offset)) {
      const parsed = parseComment(markdown, offset, noopDiagnostic);
      if (parsed) {
        if (parsed.endOffset > bodyEnd) return null;
        const attrs = hydrateMetadataAttrs(
          parsed.metadata,
          endmatter,
          "comment",
        );
        const id = attrs.get("id") ?? `comment-${parsed.offset.toString()}`;
        const hasExplicitId = Boolean(
          parsed.metadata &&
            (parsed.metadata.kind === "reference" ||
              parsed.metadata.attrs.has("id")),
        );
        const content =
          parsed.content === "" && parsed.metadata?.kind === "reference"
            ? (attrs.get("body") ?? "")
            : parsed.content;
        annotations.push({
          kind: "point-comment",
          rawFrom: offset,
          rawTo: parsed.endOffset,
          cleanFrom: cleanText.length,
          cleanTo: cleanText.length,
          comment: {
            id,
            hasExplicitId,
            rawFrom: parsed.offset,
            rawTo: parsed.endOffset,
            content,
            parentId: attrs.get("re") ?? null,
            author: attrs.get("by") ?? null,
            createdAt: attrs.get("at") ?? null,
          },
        });
        offset = parsed.endOffset;
        continue;
      }
    }
    const suggestion = parseSuggestion(markdown, offset, noopDiagnostic);
    if (suggestion) {
      if (suggestion.endOffset > bodyEnd) return null;
      if (
        /\{(?:==|>>|\+\+|--|~~)/.test(suggestion.text) ||
        (suggestion.originalText !== undefined &&
          /\{(?:==|>>|\+\+|--|~~)/.test(suggestion.originalText))
      ) {
        return null;
      }
      const attrs = hydrateMetadataAttrs(
        suggestion.metadata,
        endmatter,
        "suggestion",
      );
      const id =
        attrs.get("id") ?? `suggestion-${suggestion.offset.toString()}`;
      const hasExplicitId = Boolean(
        suggestion.metadata &&
          (suggestion.metadata.kind === "reference" ||
            suggestion.metadata.attrs.has("id")),
      );
      const cleanFrom = cleanText.length;
      let rawCleanSlice = "";
      if (suggestion.suggestionKind === "deletion") {
        const start = offset + 3;
        const end = suggestion.markerEndOffset - 3;
        rawCleanSlice = markdown.slice(start, end);
        pushCleanRun(start, end);
      } else if (suggestion.suggestionKind === "substitution") {
        const separator = findRoughdraftDelimiter(markdown, "~>", offset + 3);
        if (separator === -1) return null;
        const start = offset + 3;
        rawCleanSlice = markdown.slice(start, separator);
        pushCleanRun(start, separator);
      }
      const cleanTo = cleanText.length;
      annotations.push({
        kind: "suggestion",
        id,
        hasExplicitId,
        suggestionKind: suggestion.suggestionKind,
        rawFrom: offset,
        rawTo: suggestion.endOffset,
        cleanFrom,
        cleanTo,
        rawCleanSlice,
        originalText: suggestion.originalText,
        proposedText: suggestion.replacementText ?? suggestion.text,
        author: attrs.get("by") ?? null,
        createdAt: attrs.get("at") ?? null,
      });
      offset = suggestion.endOffset;
      continue;
    }
    ordinary.lastIndex = offset;
    if (ordinary.exec(markdown)) {
      const next = Math.min(ordinary.lastIndex, bodyEnd);
      pushCleanRun(offset, next);
      offset = next;
      continue;
    }
    pushCleanRun(offset, offset + 1);
    offset++;
  }

  if (cleanText !== cleanRoughdraftMarkdown(markdown)) return null;

  return {
    markdown,
    bodyEnd,
    cleanText,
    charRawStart,
    annotations,
    endmatter: {
      raw: endmatter.raw,
      comments: new Map(
        [...endmatter.comments].map(([id, entry]) => [id, { ...entry }]),
      ),
      suggestions: new Map(
        [...endmatter.suggestions].map(([id, entry]) => [id, { ...entry }]),
      ),
    },
  };
}

/** @internal Serialize RFM YAML endmatter while preserving the exact body string. */
export function serializeRoughdraftEndmatter(
  body: string,
  comments: ReadonlyMap<string, RoughdraftEndmatterRecord>,
  suggestions: ReadonlyMap<string, RoughdraftEndmatterRecord>,
  preferCrlf?: boolean,
): string {
  if (!comments.size && !suggestions.size) return body;
  const newline =
    (preferCrlf ??
    (body.includes("\r\n") && !body.replaceAll("\r\n", "").includes("\n")))
      ? "\r\n"
      : "\n";
  const data: Record<string, unknown> = {};
  if (comments.size > 0) data.comments = Object.fromEntries(comments);
  if (suggestions.size > 0) data.suggestions = Object.fromEntries(suggestions);
  return `${body}${newline}---${newline}${stringifyYaml(data).replaceAll("\n", newline)}`;
}

function projectRoughdraftMarkdown(
  markdown: string,
  contextOffsets?: readonly number[],
  literalFrontmatter?: RoughdraftEndmatter,
  decodeLiteral = false,
): { text: string; contexts: Map<number, string>; attachment: string } {
  const endmatter = literalFrontmatter ?? parseRoughdraftEndmatter(markdown);
  const end =
    literalFrontmatter || endmatter.offset === null
      ? markdown.length
      : markdown[endmatter.offset - 1] === "\r"
        ? endmatter.offset - 1
        : endmatter.offset;
  let result = "";
  let attachment = "";
  let offset = 0;
  const contexts = new Map<number, string>();
  const points = contextOffsets
    ? [...new Set(contextOffsets)].sort((a, b) => a - b)
    : [];
  let point = 0;
  const capture = contextOffsets
    ? () => {
        while (point < points.length && points[point] <= offset) {
          const at = points[point++];
          if (at === offset) contexts.set(at, attachment.slice(-40));
        }
      }
    : null;
  // Attachment offsets require character-level capture. Other projections can
  // copy ordinary runs, stopping at line, escape, code and review boundaries.
  const ordinary = capture ? null : /[^\\\n`{]+/y;
  let fence: FenceState | null = null;
  const noopDiagnostic = () => {};
  // Frontmatter belongs to the document, even when a value quotes markup.
  const frontmatterEnd = literalFrontmatter
    ? markdown.length
    : frontmatterLength(markdown);
  const hasFrontmatterReview = [
    ...endmatter.comments.values(),
    ...endmatter.suggestions.values(),
  ].some((entry) => entry.frontmatterAnchor === true);
  if (frontmatterEnd && !hasFrontmatterReview) {
    result = markdown.slice(0, frontmatterEnd);
    if (capture) attachment = result;
    offset = result.length;
  }
  while (offset < end) {
    capture?.();
    if (
      offset < frontmatterEnd &&
      !frontmatterReviewAt(markdown, offset, endmatter)
    ) {
      const escaped =
        decodeLiteral &&
        markdown[offset] === "\\" &&
        /[\\{}>]/.test(markdown[offset + 1] ?? "");
      const text = markdown[offset + (escaped ? 1 : 0)];
      result += text;
      if (capture) attachment += text;
      offset += escaped ? 2 : 1;
      continue;
    }
    if (offset >= frontmatterEnd && isLineStart(markdown, offset)) {
      const marker = matchFence(markdown, offset, fence);
      if (marker) fence = fence ? null : marker.fence;
      if (marker || fence) {
        const next = Math.min(nextLineOffset(markdown, offset), end);
        const raw = markdown.slice(offset, next);
        result += raw;
        if (capture) attachment += raw;
        offset = next;
        continue;
      }
    }
    if (markdown[offset] === "\\") {
      const raw = markdown.slice(offset, Math.min(offset + 2, end));
      const text = decodeLiteral && /[\\{}>]/.test(raw[1] ?? "") ? raw[1] : raw;
      result += text;
      if (capture) attachment += text;
      offset += 2;
      continue;
    }
    const codeEnd =
      offset < frontmatterEnd ? null : matchInlineCodeSpan(markdown, offset);
    if (codeEnd !== null) {
      const raw = markdown.slice(offset, codeEnd);
      result += raw;
      if (capture) attachment += raw;
      offset = codeEnd;
      continue;
    }
    if (markdown.startsWith("{==", offset)) {
      const close = markdown.indexOf("==}", offset + 3);
      if (close !== -1) {
        const comment =
          offset < frontmatterEnd
            ? parseComment(markdown, close + 3, noopDiagnostic)
            : null;
        const encoded = Boolean(
          comment &&
            endmatter.comments.get(comment.metadata?.attrs.get("id") ?? "")
              ?.codeAnchorEncoding === "backslash",
        );
        const content = projectRoughdraftMarkdown(
          markdown.slice(offset + 3, close),
          capture ? [] : undefined,
          offset < frontmatterEnd ? endmatter : undefined,
          encoded,
        );
        result += content.text;
        if (capture) attachment += content.attachment;
        offset = close + 3;
        continue;
      }
    }
    const comment = markdown.startsWith("{>>", offset)
      ? parseComment(markdown, offset, noopDiagnostic)
      : null;
    if (comment) {
      offset = comment.endOffset;
      continue;
    }
    const suggestion = parseSuggestion(markdown, offset, noopDiagnostic);
    if (suggestion) {
      const encoded =
        endmatter.suggestions.get(suggestion.metadata?.attrs.get("id") ?? "")
          ?.literalChangeEncoding === "backslash";
      let payload =
        suggestion.suggestionKind === "addition"
          ? ""
          : suggestion.suggestionKind === "substitution"
            ? (suggestion.originalText ?? "")
            : suggestion.text;
      const candidate =
        suggestion.suggestionKind === "addition" ? suggestion.text : payload;
      const framed = encoded && candidate.startsWith("\n---");
      const unframed = framed
        ? candidate.slice(1).replace(/\n$/, "")
        : candidate;
      const headerEnd = framed ? frontmatterLength(unframed) : 0;
      const pureHeader = headerEnd > 0 && !unframed.slice(headerEnd).trim();
      if (pureHeader && suggestion.suggestionKind !== "addition")
        payload = unframed;
      const content = projectRoughdraftMarkdown(
        payload,
        capture ? [] : undefined,
        offset < frontmatterEnd || pureHeader ? endmatter : undefined,
        encoded,
      );
      result += content.text;
      if (capture) attachment += content.attachment;
      offset = suggestion.endOffset;
      if (pureHeader && markdown.startsWith("\n\n", offset)) offset += 2;
      continue;
    }
    if (ordinary) {
      ordinary.lastIndex = offset;
      if (ordinary.exec(markdown)) {
        const next = Math.min(ordinary.lastIndex, end);
        result += markdown.slice(offset, next);
        offset = next;
        continue;
      }
    }
    result += markdown[offset];
    if (capture) {
      if (markdown[offset] === "\n") {
        const crlf = attachment.endsWith("\r");
        const end = attachment.length - (crlf ? 1 : 0);
        let from = end;
        while (from > 0 && /[ \t]/.test(attachment[from - 1])) from--;
        // A single separator space before an ordinary line ending does not
        // change attachment. Preserve two-space hard breaks and literal code.
        if (end - from === 1)
          attachment = attachment.slice(0, from) + (crlf ? "\r" : "");
      }
      attachment += markdown[offset];
    }
    offset++;
  }
  capture?.();
  // Endmatter-only feedback attaches at the body boundary (including CRLF).
  while (point < points.length && points[point] >= end)
    contexts.set(points[point++], attachment.slice(-40));
  if (endmatter.data && !literalFrontmatter) {
    const {
      comments: _comments,
      suggestions: _suggestions,
      ...other
    } = endmatter.data;
    if (Object.keys(other).length) {
      const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
      result += `${newline}---${newline}${stringifyYaml(other).replaceAll("\n", newline)}`;
    }
  }
  return { text: result, contexts, attachment };
}

export function appendRoughdraftDocumentComment(
  markdown: string,
  options: AppendRoughdraftDocumentCommentOptions,
): string {
  assertSafeCommentBodyText(options.message);

  const index = extractRoughdraftReviewIndex(markdown);
  const endmatter = parseRoughdraftEndmatter(markdown);
  const commentId = options.id ?? nextCommentId(index.items);
  const comments = new Map(endmatter.comments);
  comments.set(commentId, {
    body: options.message,
    by: options.author ?? "user",
    at: options.at ?? new Date().toISOString(),
  });

  return writeRoughdraftEndmatter(markdown, {
    comments,
    suggestions: endmatter.suggestions,
  });
}

export function appendRoughdraftReply(
  markdown: string,
  options: AppendRoughdraftReplyOptions,
): string {
  assertSafeCommentBodyText(options.message);

  const index = extractRoughdraftReviewIndex(markdown);
  const parent = index.items.find((item) => item.id === options.parentId);
  if (!parent) {
    throw new Error(`Review item not found: ${options.parentId}`);
  }

  const endmatter = parseRoughdraftEndmatter(markdown);
  if (isEndmatterBackedItem(markdown, parent)) {
    const replyId = options.id ?? nextCommentId(index.items);
    const comments = new Map(endmatter.comments);
    comments.set(replyId, {
      body: options.message,
      by: options.author ?? "AI",
      at: options.at ?? new Date().toISOString(),
      re: options.parentId,
    });
    return writeRoughdraftEndmatter(markdown, {
      comments,
      suggestions: endmatter.suggestions,
    });
  }

  const reply = `{>>${options.message}<<}${serializeMetadataAttributes({
    id: options.id ?? nextCommentId(index.items),
    by: options.author ?? "AI",
    at: options.at ?? new Date().toISOString(),
    re: options.parentId,
  })}`;

  return `${markdown.slice(0, parent.endOffset)}${reply}${markdown.slice(parent.endOffset)}`;
}

function assertSafeCommentBodyText(message: string): void {
  const match = message.match(CRITICMARKUP_CLOSE_DELIMITER_PATTERN);
  if (!match) return;

  throw new Error(
    `Reply text contains CriticMarkup close delimiter "${match[0]}". Rewrite the reply without raw CriticMarkup delimiters.`,
  );
}

export function markRoughdraftResolved(
  markdown: string,
  options: MarkRoughdraftResolvedOptions,
): string {
  const index = extractRoughdraftReviewIndex(markdown);
  const target = index.items.find((item) => item.id === options.targetId);
  if (!target) {
    throw new Error(`Review item not found: ${options.targetId}`);
  }

  const endmatter = parseRoughdraftEndmatter(markdown);
  const endmatterKind = endmatter.comments.has(options.targetId)
    ? "comment"
    : endmatter.suggestions.has(options.targetId)
      ? "suggestion"
      : null;

  if (endmatterKind) {
    const comments = new Map(endmatter.comments);
    const suggestions = new Map(endmatter.suggestions);
    const map = endmatterKind === "comment" ? comments : suggestions;
    const current = map.get(options.targetId) ?? {};
    map.set(options.targetId, {
      ...current,
      status: "resolved",
      ...(options.summary ? { resolved: options.summary } : {}),
    });
    return writeRoughdraftEndmatter(markdown, { comments, suggestions });
  }

  const metadataStart = findCanonicalMetadataStart(markdown, target.endOffset);
  if (metadataStart === null) {
    throw new Error(
      `Review item has no canonical metadata: ${options.targetId}`,
    );
  }

  const metadata = parseCanonicalMetadata(markdown, metadataStart);
  if (!metadata) {
    throw new Error(`Review item has invalid metadata: ${options.targetId}`);
  }

  metadata.attrs.set("status", "resolved");
  if (options.summary) {
    metadata.attrs.set("resolved", options.summary);
  }

  if (options.summary && /[\r\n]/.test(options.summary)) {
    // Inline compatibility attributes cannot contain line breaks. Use the
    // canonical endmatter representation without losing existing attributes.
    const attrs = Object.fromEntries(metadata.attrs);
    delete attrs.id;
    const comments = new Map(endmatter.comments);
    const suggestions = new Map(endmatter.suggestions);
    const entries = target.kind === "suggestion" ? suggestions : comments;
    entries.set(options.targetId, attrs);
    const updated = `${markdown.slice(0, metadata.offset)}{#${options.targetId}}${markdown.slice(metadata.endOffset)}`;
    return writeRoughdraftEndmatter(updated, { comments, suggestions });
  }

  return `${markdown.slice(0, metadata.offset)}${serializeMetadataAttributes(
    Object.fromEntries(metadata.attrs),
  )}${markdown.slice(metadata.endOffset)}`;
}

function createLineStarts(markdown: string): number[] {
  const lineStarts = [0];

  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown[index] === "\n") {
      lineStarts.push(index + 1);
    }
  }

  return lineStarts;
}

function locationForOffset(
  lineStarts: readonly number[],
  offset: number,
): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length - 1;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const lineStart = lineStarts[middle] ?? 0;
    const nextLineStart = lineStarts[middle + 1] ?? Number.POSITIVE_INFINITY;

    if (offset < lineStart) {
      high = middle - 1;
    } else if (offset >= nextLineStart) {
      low = middle + 1;
    } else {
      return {
        line: middle + 1,
        column: offset - lineStart + 1,
      };
    }
  }

  const lastLineStart = lineStarts[lineStarts.length - 1] ?? 0;
  return {
    line: lineStarts.length,
    column: offset - lastLineStart + 1,
  };
}

function isLineStart(markdown: string, offset: number): boolean {
  return offset === 0 || markdown[offset - 1] === "\n";
}

function nextLineOffset(markdown: string, offset: number): number {
  const nextNewline = markdown.indexOf("\n", offset);
  return nextNewline === -1 ? markdown.length : nextNewline + 1;
}

function matchFence(
  markdown: string,
  offset: number,
  fence: FenceState | null,
): { fence: FenceState } | null {
  const lineEnd = nextLineOffset(markdown, offset);
  let line = markdown.slice(offset, lineEnd);
  // Ordinary prose cannot open or close a fence. Avoid constructing container
  // and fence expressions for every unchanged reading line in every scan.
  if (!line.includes("`") && !line.includes("~")) return null;
  line = line.replace(/\r?\n$/, "");
  let containerIndent = 0;
  let quoteDepth = 0;
  while (true) {
    const quoteIndent = 3 + (fence?.containerIndent ?? 0);
    const quote =
      !fence || quoteDepth < (fence.quoteDepth ?? 0)
        ? line.match(new RegExp(`^[ \\t]{0,${quoteIndent}}>[ \\t]?`))
        : null;
    const list =
      quote || fence ? null : line.match(/^[ \t]{0,3}(?:[-+*]|\d+[.)])[ \t]+/);
    const prefix = quote ?? list;
    if (!prefix) break;
    if (list) containerIndent += prefix[0].length;
    if (quote) quoteDepth++;
    line = line.slice(prefix[0].length);
  }
  if (fence && quoteDepth !== (fence.quoteDepth ?? 0)) return null;
  const indent = 3 + (fence?.containerIndent ?? 0);
  const match = line.match(new RegExp(`^[ \\t]{0,${indent}}(\`{3,}|~{3,})`));
  if (!match) return null;

  const markerText = match[1] ?? "";
  const marker = markerText[0] as "`" | "~";

  if (!fence) {
    if (marker === "`" && line.slice(match[0].length).includes("`"))
      return null;
    return {
      fence: {
        marker,
        length: markerText.length,
        containerIndent,
        quoteDepth,
      },
    };
  }

  if (
    fence.marker !== marker ||
    markerText.length < fence.length ||
    line.slice(match[0].length).trim().length > 0
  ) {
    return null;
  }

  return { fence };
}

function matchInlineCodeSpan(markdown: string, offset: number): number | null {
  if (markdown[offset] !== "`") return null;

  let length = 1;
  while (markdown[offset + length] === "`") {
    length += 1;
  }

  let cursor = offset + length;
  while (cursor < markdown.length) {
    const closing = markdown.indexOf("`", cursor);
    if (closing === -1) return null;
    let run = 1;
    while (markdown[closing + run] === "`") run++;
    if (run === length) return closing + run;
    cursor = closing + run;
  }
  return null;
}

/** Find review syntax outside literal inline/fenced code in a Markdown payload. */
export function findRoughdraftDelimiter(
  markdown: string,
  delimiter: string,
  start = 0,
): number {
  let offset = start;
  let fence: FenceState | null = null;
  while (offset < markdown.length) {
    if (offset === start || isLineStart(markdown, offset)) {
      if (fence) {
        // Compatibility payloads can put the review delimiter directly after
        // their closing fence. It is outside the Markdown payload, not info text.
        const terminal = markdown.indexOf(delimiter, offset);
        if (
          terminal >= offset &&
          terminal < nextLineOffset(markdown, offset) &&
          matchFence(markdown.slice(offset, terminal), 0, fence)
        )
          return terminal;
      }
      const marker = matchFence(markdown, offset, fence);
      if (marker) {
        fence = fence ? null : marker.fence;
        offset = nextLineOffset(markdown, offset);
        continue;
      }
    }
    if (fence) {
      offset = nextLineOffset(markdown, offset);
      continue;
    }
    if (markdown[offset] === "\\") {
      offset += 2;
      continue;
    }
    const codeEnd = matchInlineCodeSpan(markdown, offset);
    if (codeEnd !== null) {
      offset = codeEnd;
      continue;
    }
    if (markdown.startsWith(delimiter, offset)) return offset;
    offset++;
  }
  return -1;
}

function parseComment(
  markdown: string,
  offset: number,
  addDiagnostic: (
    severity: RfmDiagnosticSeverity,
    code: string,
    message: string,
    offset: number,
  ) => void,
): ParsedComment | null {
  const close = markdown.indexOf("<<}", offset + 3);
  if (close === -1) {
    addDiagnostic(
      "error",
      "unclosed-comment",
      "Comment marker is missing closing `<<}`.",
      offset,
    );
    return null;
  }

  const metadata = parseMetadata(markdown, close + 3, true, addDiagnostic);

  return {
    content: markdown.slice(offset + 3, close),
    metadata,
    offset,
    markerEndOffset: close + 3,
    endOffset: metadata?.endOffset ?? close + 3,
  };
}

function parseSuggestion(
  markdown: string,
  offset: number,
  addDiagnostic: (
    severity: RfmDiagnosticSeverity,
    code: string,
    message: string,
    offset: number,
  ) => void,
): ParsedSuggestion | null {
  const addition = parseWrappedMarker(markdown, offset, "{++", "++}");
  if (addition) {
    const metadata = parseMetadata(
      markdown,
      addition.endOffset,
      false,
      addDiagnostic,
    );
    return {
      suggestionKind: "addition",
      text: markdown.slice(offset + 3, addition.endOffset - 3),
      metadata,
      offset,
      markerEndOffset: addition.endOffset,
      endOffset: metadata?.endOffset ?? addition.endOffset,
    };
  }
  if (markdown.startsWith("{++", offset)) {
    addDiagnostic(
      "error",
      "unclosed-addition",
      "Addition marker is missing closing `++}`.",
      offset,
    );
    return null;
  }

  const deletion = parseWrappedMarker(markdown, offset, "{--", "--}");
  if (deletion) {
    const metadata = parseMetadata(
      markdown,
      deletion.endOffset,
      false,
      addDiagnostic,
    );
    const text = markdown.slice(offset + 3, deletion.endOffset - 3);
    return {
      suggestionKind: "deletion",
      text,
      originalText: text,
      metadata,
      offset,
      markerEndOffset: deletion.endOffset,
      endOffset: metadata?.endOffset ?? deletion.endOffset,
    };
  }
  if (markdown.startsWith("{--", offset)) {
    addDiagnostic(
      "error",
      "unclosed-deletion",
      "Deletion marker is missing closing `--}`.",
      offset,
    );
    return null;
  }

  if (markdown.startsWith("{~~", offset)) {
    const separator = findRoughdraftDelimiter(markdown, "~>", offset + 3);
    const close =
      separator === -1
        ? -1
        : findRoughdraftDelimiter(markdown, "~~}", separator + 2);

    if (separator === -1 || close === -1) {
      addDiagnostic(
        "error",
        "unclosed-substitution",
        "Substitution marker is missing `~>` or closing `~~}`.",
        offset,
      );
      return null;
    }

    const endOffset = close + 3;
    const metadata = parseMetadata(markdown, endOffset, false, addDiagnostic);
    return {
      suggestionKind: "substitution",
      text: markdown.slice(separator + 2, close),
      originalText: markdown.slice(offset + 3, separator),
      replacementText: markdown.slice(separator + 2, close),
      metadata,
      offset,
      markerEndOffset: endOffset,
      endOffset: metadata?.endOffset ?? endOffset,
    };
  }

  return null;
}

function parseWrappedMarker(
  markdown: string,
  offset: number,
  open: string,
  close: string,
): { endOffset: number } | null {
  if (!markdown.startsWith(open, offset)) return null;

  const closeOffset = findRoughdraftDelimiter(
    markdown,
    close,
    offset + open.length,
  );
  return closeOffset === -1 ? null : { endOffset: closeOffset + close.length };
}

function parseMetadata(
  markdown: string,
  offset: number,
  allowLegacy: boolean,
  addDiagnostic: (
    severity: RfmDiagnosticSeverity,
    code: string,
    message: string,
    offset: number,
  ) => void,
): Metadata | null {
  if (allowLegacy && markdown.startsWith("{@", offset)) {
    const close = markdown.indexOf("@}", offset + 2);
    if (close === -1) {
      addDiagnostic(
        "error",
        "invalid-metadata-syntax",
        "Legacy metadata is missing closing `@}`.",
        offset,
      );
      return null;
    }

    return {
      attrs: parseLegacyAttributes(markdown.slice(offset + 2, close)),
      kind: "legacy",
      offset,
      endOffset: close + 2,
    };
  }

  if (markdown[offset] !== "{") return null;

  const reference = parseIdReference(markdown, offset);
  if (reference) {
    return reference;
  }

  const parsed = parseCanonicalMetadata(markdown, offset);
  if (parsed) return parsed;

  if (looksLikeMetadata(markdown, offset)) {
    addDiagnostic(
      "error",
      "invalid-metadata-syntax",
      "Metadata must use a compact reference such as `{#c1}` backed by final YAML endmatter, or a valid compatibility attribute block.",
      offset,
    );
  }

  return null;
}

function parseIdReference(markdown: string, offset: number): Metadata | null {
  const match = markdown.slice(offset).match(/^\{#([A-Za-z][A-Za-z0-9_-]*)\}/);
  if (!match) return null;

  return {
    attrs: new Map([["id", match[1] ?? ""]]),
    kind: "reference",
    offset,
    endOffset: offset + match[0].length,
  };
}

function parseCanonicalMetadata(
  markdown: string,
  offset: number,
): Metadata | null {
  let cursor = offset + 1;
  const attrs = new Map<string, string>();
  let sawAttribute = false;

  while (cursor < markdown.length) {
    cursor = skipSpaces(markdown, cursor);

    if (markdown[cursor] === "}") {
      if (!sawAttribute) return null;
      return {
        attrs,
        kind: "canonical",
        offset,
        endOffset: cursor + 1,
      };
    }

    const nameStart = cursor;
    while (
      cursor < markdown.length &&
      /[A-Za-z0-9_-]/.test(markdown[cursor] ?? "")
    ) {
      cursor += 1;
    }
    const name = markdown.slice(nameStart, cursor);
    if (!attributeNamePattern.test(name) || markdown[cursor] !== "=") {
      return null;
    }
    cursor += 1;

    if (markdown[cursor] !== '"') return null;
    cursor += 1;

    let value = "";
    while (cursor < markdown.length) {
      const character = markdown[cursor];
      if (character === "\\") {
        const next = markdown[cursor + 1];
        if (next === undefined) return null;
        value += next;
        cursor += 2;
        continue;
      }

      if (character === '"') {
        cursor += 1;
        attrs.set(name, value);
        sawAttribute = true;
        break;
      }

      if (character === "\n" || character === "\r") return null;
      value += character;
      cursor += 1;
    }

    if (!attrs.has(name)) return null;
  }

  return null;
}

function parseLegacyAttributes(metadata: string): Map<string, string> {
  const attrs = new Map<string, string>();

  for (const part of metadata.split(";")) {
    const [rawKey, ...valueParts] = part.split(":");
    const key = rawKey?.trim();
    const value = valueParts.join(":").trim();
    if (!key || !value) continue;
    attrs.set(key, value);
  }

  return attrs;
}

function parseRoughdraftEndmatter(markdown: string): RoughdraftEndmatter {
  const empty: RoughdraftEndmatter = {
    comments: new Map(),
    suggestions: new Map(),
    data: null,
    raw: null,
    offset: null,
    diagnostics: [],
  };
  const match = findFinalYamlEndmatter(markdown);
  if (!match) return empty;

  let parsed: unknown;
  try {
    parsed = parseYaml(match.yaml);
  } catch (error) {
    if (!match.raw.includes("{#")) return empty;

    return {
      ...empty,
      raw: match.raw,
      offset: match.offset,
      diagnostics: [
        {
          code: "invalid-endmatter-yaml",
          message: `YAML endmatter could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
          offset: match.offset,
        },
      ],
    };
  }

  if (!isPlainObject(parsed)) return empty;
  const hasRoughdraftKeys = "comments" in parsed || "suggestions" in parsed;
  if (!hasRoughdraftKeys) return empty;
  if (
    !markdown.slice(0, match.offset).includes("{#") &&
    !hasDocumentLevelComment(parsed)
  ) {
    return empty;
  }

  return {
    comments: readEndmatterEntries(parsed.comments),
    suggestions: readEndmatterEntries(parsed.suggestions),
    data: parsed,
    raw: match.raw,
    offset: match.offset,
    diagnostics: [],
  };
}

function hasDocumentLevelComment(parsed: Record<string, unknown>): boolean {
  const comments = readEndmatterEntries(parsed.comments);
  for (const entry of comments.values()) {
    if (
      typeof entry.body === "string" &&
      typeof entry.by === "string" &&
      typeof entry.at === "string" &&
      !entry.re
    ) {
      return true;
    }
  }

  return false;
}

function findFinalYamlEndmatter(
  markdown: string,
): { raw: string; yaml: string; offset: number } | null {
  // A frontmatter closing fence is document metadata, never the beginning of
  // review endmatter. In particular, literal compact markers later in the body
  // must not turn the complete document into malformed YAML endmatter.
  const frontmatter = markdown.match(
    /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/,
  );
  const bodyStart = frontmatter?.[0].length ?? 0;
  const matches = [...markdown.matchAll(/\n---[ \t]*\r?\n/g)].filter(
    (match) => match.index + 1 >= bodyStart,
  );
  const last = matches.at(-1);
  if (!last || last.index === undefined) return null;

  const raw = markdown.slice(last.index);
  return {
    raw,
    yaml: raw.replace(/^\n---[ \t]*\r?\n/, ""),
    offset: last.index,
  };
}

function readEndmatterEntries(value: unknown): Map<string, YamlMetadataEntry> {
  const entries = new Map<string, YamlMetadataEntry>();
  if (!isPlainObject(value)) return entries;

  for (const [id, entry] of Object.entries(value)) {
    if (!isPlainObject(entry)) continue;
    entries.set(id, entry as YamlMetadataEntry);
  }

  return entries;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hydrateMetadataAttrs(
  metadata: Metadata | null,
  endmatter: RoughdraftEndmatter,
  kind: "comment" | "suggestion",
): Map<string, string> {
  const attrs = new Map(metadata?.attrs ?? []);
  if (metadata?.kind !== "reference") return attrs;

  const id = attrs.get("id");
  const entry =
    kind === "comment"
      ? endmatter.comments.get(id ?? "")
      : endmatter.suggestions.get(id ?? "");
  if (!entry) return attrs;

  for (const [key, value] of Object.entries(entry)) {
    if (typeof value === "string") {
      attrs.set(key, value);
    }
  }
  if (id) attrs.set("id", id);
  return attrs;
}

function validateEndmatterEntry(
  id: string,
  entry: YamlMetadataEntry,
  offset: number,
  addDiagnostic: (
    severity: RfmDiagnosticSeverity,
    code: string,
    message: string,
    offset: number,
  ) => void,
  isReply: boolean,
): void {
  for (const attribute of ["by", "at"] as const) {
    if (typeof entry[attribute] !== "string" || !entry[attribute]) {
      addDiagnostic(
        "error",
        `missing-endmatter-${attribute}`,
        `Missing required YAML endmatter attribute \`${attribute}\` for \`${id}\`.`,
        offset,
      );
    }
  }

  if (typeof entry.at === "string" && !isValidDateTime(entry.at)) {
    addDiagnostic(
      "error",
      "invalid-endmatter-at",
      `YAML endmatter attribute \`at\` for \`${id}\` must be an ISO 8601 date-time.`,
      offset,
    );
  }

  if (isReply && !entry.re) {
    addDiagnostic(
      "error",
      "missing-reply-target",
      `YAML endmatter reply \`${id}\` must include \`re\`.`,
      offset,
    );
  }
}

function writeRoughdraftEndmatter(
  markdown: string,
  endmatter: {
    comments: Map<string, YamlMetadataEntry>;
    suggestions: Map<string, YamlMetadataEntry>;
  },
): string {
  const existing = parseRoughdraftEndmatter(markdown);
  const body =
    existing.offset === null
      ? markdown.replace(/\s*$/, "\n")
      : markdown.slice(0, existing.offset).replace(/\s*$/, "\n");
  const data: Record<string, unknown> = { ...(existing.data ?? {}) };
  if (endmatter.comments.size > 0) {
    data.comments = Object.fromEntries(endmatter.comments);
  } else {
    delete data.comments;
  }
  if (endmatter.suggestions.size > 0) {
    data.suggestions = Object.fromEntries(endmatter.suggestions);
  } else {
    delete data.suggestions;
  }

  return `${body}\n---\n${stringifyYaml(data)}`;
}

function isEndmatterBackedItem(markdown: string, item: RfmReviewItem): boolean {
  return markdown.slice(item.offset, item.endOffset).includes(`{#${item.id}}`);
}

function skipSpaces(markdown: string, offset: number): number {
  let cursor = offset;
  while (markdown[cursor] === " " || markdown[cursor] === "\t") {
    cursor += 1;
  }
  return cursor;
}

function looksLikeMetadata(markdown: string, offset: number): boolean {
  const close = markdown.indexOf("}", offset + 1);
  if (close === -1) return false;

  const content = markdown.slice(offset + 1, close);
  return /\b(?:id|by|at|re)\b/.test(content);
}

function serializeMetadataAttributes(attrs: Record<string, string>): string {
  return `{${Object.entries(attrs)
    .map(([key, value]) => `${key}="${escapeMetadataAttributeValue(value)}"`)
    .join(" ")}}`;
}

function escapeMetadataAttributeValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function nextCommentId(items: RfmReviewItem[]): string {
  let maxId = 0;

  for (const item of items) {
    const match = item.id.match(/^c(\d+)$/);
    if (!match) continue;

    const parsed = Number.parseInt(match[1] ?? "0", 10);
    maxId = Math.max(maxId, parsed);
  }

  return `c${maxId + 1}`;
}

function findCanonicalMetadataStart(
  markdown: string,
  itemEndOffset: number,
): number | null {
  let cursor = itemEndOffset - 1;

  while (cursor >= 0) {
    if (markdown[cursor] !== "{") {
      cursor -= 1;
      continue;
    }

    const parsed = parseCanonicalMetadata(markdown, cursor);
    if (parsed?.endOffset === itemEndOffset) {
      return cursor;
    }

    cursor -= 1;
  }

  return null;
}

function isValidDateTime(value: string): boolean {
  return dateTimePattern.test(value) && !Number.isNaN(Date.parse(value));
}

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
