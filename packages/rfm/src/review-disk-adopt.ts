import { diffWordsWithSpace } from "diff";
import {
  cleanRoughdraftMarkdown,
  extractRoughdraftReviewIndex,
  inspectRoughdraftProjection,
  type RoughdraftEndmatterRecord,
  type RoughdraftProjectedComment,
  type RoughdraftProjection,
  type RoughdraftProjectedSuggestion,
  roughdraftFrontmatterReviewIds,
  serializeRoughdraftEndmatter,
  validateRoughdraftMarkdown,
} from "./index.js";
import {
  nextReviewIdentity,
  reviewHistoryProposalIds,
} from "./review-identities.js";
import {
  mergeReviewDrafts,
  renumberReviewDraft,
  reviewDraftSignature,
} from "./review-merge.js";
import type {
  OutdatedSuggestion,
  SyncComment,
  SyncDraft,
  SyncMerge,
} from "./review-sync.js";
import { contentSignature } from "./review-values.js";
import { applySourcePatches, type SourcePatch } from "./review-yaml.js";

export interface ReviewDiskBase {
  path: string;
  /** Exact disk text acknowledged by the shared review, not its edited draft. */
  markdown: string;
  resolution?: "local" | "incoming";
}

interface CleanEdit {
  from: number;
  to: number;
  text: string;
}

const UNSAFE_DIAGNOSTIC_CODES = new Set([
  "unclosed-comment",
  "unclosed-addition",
  "unclosed-deletion",
  "unclosed-substitution",
  "invalid-metadata-syntax",
  "invalid-endmatter-yaml",
  "duplicate-id",
  "self-reply",
]);

function authorFields(
  author: string | null | undefined,
): Pick<SyncComment, "authorType" | "authorId"> {
  if (author === "AI") return { authorType: "ai" };
  if (author) return { authorType: "user", authorId: author };
  return {};
}

function endmatterAuthor(
  comment: Pick<SyncComment, "authorType" | "authorId">,
): string {
  return comment.authorType === "ai" ? "AI" : comment.authorId || "user";
}

function isPureCrlf(markdown: string): boolean {
  return (
    markdown.includes("\r\n") && !markdown.replaceAll("\r\n", "").includes("\n")
  );
}

function diskDraftFromMarkdown(markdown: string): SyncDraft | null {
  const projection = inspectRoughdraftProjection(markdown);
  if (!projection) return null;
  const reviewComments: SyncComment[] = [];
  for (const item of extractRoughdraftReviewIndex(markdown).items) {
    if (item.kind !== "comment" && item.kind !== "reply") continue;
    reviewComments.push({
      id: item.id,
      changeId: item.parentId ?? "document",
      content: item.text,
      createdAt: item.createdAt ?? "1970-01-01T00:00:00.000Z",
      ...authorFields(item.author),
      ...(item.parentId ? { parentCommentId: item.parentId } : {}),
      ...(item.endOffset === item.offset && !item.parentId
        ? { scope: "document" as const }
        : {}),
    });
  }
  return {
    markdown,
    cleanMarkdown: projection.cleanText,
    decisions: {},
    reviewComments,
  };
}

function trimEditHunk(
  fromText: string,
  from: number,
  to: number,
  text: string,
): CleanEdit {
  const removed = fromText.slice(from, to);
  let prefix = 0;
  while (
    prefix < removed.length &&
    prefix < text.length &&
    removed[prefix] === text[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    prefix + suffix < removed.length &&
    prefix + suffix < text.length &&
    removed[removed.length - 1 - suffix] === text[text.length - 1 - suffix]
  ) {
    suffix++;
  }
  return {
    from: from + prefix,
    to: to - suffix,
    text: text.slice(prefix, text.length - suffix),
  };
}

function computeCleanEdits(fromText: string, toText: string): CleanEdit[] {
  if (fromText === toText) return [];
  const parts = diffWordsWithSpace(fromText, toText);
  const edits: CleanEdit[] = [];
  let cursor = 0;
  let pendingFrom = 0;
  let pendingTo = 0;
  let pendingText = "";
  let inHunk = false;

  const flush = () => {
    if (!inHunk) return;
    inHunk = false;
    const trimmed = trimEditHunk(fromText, pendingFrom, pendingTo, pendingText);
    if (trimmed.from !== trimmed.to || trimmed.text.length > 0) {
      edits.push(trimmed);
    }
  };

  for (const part of parts) {
    if (part.added || part.removed) {
      if (!inHunk) {
        inHunk = true;
        pendingFrom = cursor;
        pendingTo = cursor;
        pendingText = "";
      }
      if (part.added) {
        pendingText += part.value;
      } else {
        cursor += part.value.length;
        pendingTo = cursor;
      }
    } else {
      flush();
      cursor += part.value.length;
    }
  }
  flush();
  return edits;
}

function spanIntersectsEdit(
  edit: CleanEdit,
  from: number,
  to: number,
): boolean {
  if (from === to) return edit.from < from && edit.to > from;
  return edit.from === edit.to
    ? edit.from > from && edit.from < to
    : edit.from < to && edit.to > from;
}

function pointAmbiguousOrUnattributed(
  edit: CleanEdit,
  at: number,
  hasExplicitId: boolean,
): "unsafe" | "affected" | "unaffected" {
  if (!hasExplicitId && edit.from <= at && edit.to >= at) return "unsafe";
  if (edit.from === edit.to && edit.from === at) return "unsafe";
  return edit.from < at && edit.to > at ? "affected" : "unaffected";
}

function rawOffsetForInsertion(
  pos: number,
  projection: RoughdraftProjection,
): number {
  if (pos >= projection.cleanText.length) return projection.bodyEnd;
  const raw = projection.charRawStart[pos];
  for (const annotation of projection.annotations) {
    if (
      annotation.kind === "highlight-comments" &&
      raw === annotation.anchorFrom
    ) {
      return annotation.rawFrom;
    }
  }
  return raw;
}

function mapCleanIntoDraft(
  side: SyncDraft,
  targetClean: string,
  declaredClean: string,
): SyncDraft | null {
  if (targetClean === declaredClean) {
    return { ...side, cleanMarkdown: targetClean };
  }
  const projection = inspectRoughdraftProjection(side.markdown);
  if (!projection) return null;

  let targetSourceClean = targetClean;
  if (declaredClean !== projection.cleanText) {
    const plain = (text: string): SyncDraft => ({
      markdown: text,
      cleanMarkdown: text,
      decisions: {},
      reviewComments: [],
    });
    const aligned = mergeReviewDrafts(
      plain(declaredClean),
      plain(targetClean),
      plain(projection.cleanText),
      { server: false, budgetMs: 100 },
    );
    if (aligned.status !== "merged") return null;
    targetSourceClean = aligned.draft.markdown;
  }

  const edits = computeCleanEdits(projection.cleanText, targetSourceClean);
  if (!edits.length) {
    return { ...side, cleanMarkdown: targetClean };
  }

  const affectedSuggestions = new Set<string>();
  const affectedComments = new Set<string>();
  const suggestionDetails = new Map<string, RoughdraftProjectedSuggestion>();
  const commentAnnotations = new Map<string, RoughdraftProjectedComment>();
  const highlightAnchors = new Map<string, string>();

  for (const annotation of projection.annotations) {
    if (annotation.kind === "suggestion") {
      if (!suggestionDetails.has(annotation.id)) {
        suggestionDetails.set(annotation.id, annotation);
      }
      for (const edit of edits) {
        if (annotation.suggestionKind === "addition") {
          const check = pointAmbiguousOrUnattributed(
            edit,
            annotation.cleanFrom,
            annotation.hasExplicitId,
          );
          if (check === "unsafe") return null;
          if (check === "affected") affectedSuggestions.add(annotation.id);
        } else {
          if (
            !annotation.hasExplicitId &&
            edit.from <= annotation.cleanTo &&
            edit.to >= annotation.cleanFrom
          ) {
            return null;
          }
          if (
            spanIntersectsEdit(edit, annotation.cleanFrom, annotation.cleanTo)
          ) {
            affectedSuggestions.add(annotation.id);
          }
        }
      }
    } else if (annotation.kind === "highlight-comments") {
      for (const comment of annotation.comments) {
        if (!commentAnnotations.has(comment.id)) {
          commentAnnotations.set(comment.id, comment);
        }
        const existingAnchor = highlightAnchors.get(comment.id);
        highlightAnchors.set(
          comment.id,
          existingAnchor !== undefined
            ? `${existingAnchor}${annotation.anchorText}`
            : annotation.anchorText,
        );
      }
      for (const edit of edits) {
        const hasUnattributed = annotation.comments.some(
          (comment) => !comment.hasExplicitId,
        );
        if (annotation.cleanFrom === annotation.cleanTo) {
          const check = pointAmbiguousOrUnattributed(
            edit,
            annotation.cleanFrom,
            !hasUnattributed,
          );
          if (check === "unsafe") return null;
          if (check === "affected") {
            for (const comment of annotation.comments) {
              affectedComments.add(comment.id);
            }
          }
        } else {
          if (
            hasUnattributed &&
            edit.from <= annotation.cleanTo &&
            edit.to >= annotation.cleanFrom
          ) {
            return null;
          }
          if (
            spanIntersectsEdit(edit, annotation.cleanFrom, annotation.cleanTo)
          ) {
            if (hasUnattributed) return null;
            for (const comment of annotation.comments) {
              affectedComments.add(comment.id);
            }
          }
        }
      }
    } else {
      const comment = annotation.comment;
      if (!commentAnnotations.has(comment.id)) {
        commentAnnotations.set(comment.id, comment);
      }
      for (const edit of edits) {
        const check = pointAmbiguousOrUnattributed(
          edit,
          annotation.cleanFrom,
          comment.hasExplicitId,
        );
        if (check === "unsafe") return null;
        if (check === "affected") affectedComments.add(comment.id);
      }
    }
  }

  const stripPatches: SourcePatch[] = [];
  for (const annotation of projection.annotations) {
    if (annotation.kind === "suggestion") {
      if (affectedSuggestions.has(annotation.id)) {
        stripPatches.push({
          from: annotation.rawFrom,
          to: annotation.rawTo,
          text: annotation.rawCleanSlice,
        });
      }
    } else if (annotation.kind === "highlight-comments") {
      const affectedHere = annotation.comments.filter((comment) =>
        affectedComments.has(comment.id),
      );
      if (!affectedHere.length) continue;
      if (affectedHere.length === annotation.comments.length) {
        stripPatches.push({
          from: annotation.rawFrom,
          to: annotation.rawTo,
          text: projection.markdown.slice(
            annotation.anchorFrom,
            annotation.anchorTo,
          ),
        });
      } else {
        for (const comment of affectedHere) {
          stripPatches.push({
            from: comment.rawFrom,
            to: comment.rawTo,
            text: "",
          });
        }
      }
    } else if (affectedComments.has(annotation.comment.id)) {
      stripPatches.push({
        from: annotation.rawFrom,
        to: annotation.rawTo,
        text: "",
      });
    }
  }

  const strippedBody = applySourcePatches(
    projection.markdown.slice(0, projection.bodyEnd),
    stripPatches,
  );
  const strippedProjection = inspectRoughdraftProjection(strippedBody);
  if (
    !strippedProjection ||
    strippedProjection.cleanText !== projection.cleanText
  ) {
    return null;
  }

  const editPatches: SourcePatch[] = [];
  for (const edit of edits) {
    if (edit.from < edit.to) {
      const fromRaw = strippedProjection.charRawStart[edit.from];
      const toRaw = strippedProjection.charRawStart[edit.to - 1] + 1;
      if (
        fromRaw === undefined ||
        toRaw === undefined ||
        strippedBody.slice(fromRaw, toRaw) !==
          strippedProjection.cleanText.slice(edit.from, edit.to)
      ) {
        return null;
      }
      for (const annotation of strippedProjection.annotations) {
        if (fromRaw < annotation.rawTo && toRaw > annotation.rawFrom) {
          return null;
        }
      }
      editPatches.push({ from: fromRaw, to: toRaw, text: edit.text });
    } else {
      const rawPos = rawOffsetForInsertion(edit.from, strippedProjection);
      editPatches.push({ from: rawPos, to: rawPos, text: edit.text });
    }
  }

  let nextBody: string;
  try {
    nextBody = applySourcePatches(strippedBody, editPatches);
  } catch {
    return null;
  }

  const outdated = [...(side.outdatedSuggestions ?? [])];
  const commentMap = new Map<string, SyncComment>(
    side.reviewComments.map((comment) => [comment.id, { ...comment }]),
  );
  for (const annotation of commentAnnotations.values()) {
    if (!commentMap.has(annotation.id)) {
      commentMap.set(annotation.id, {
        id: annotation.id,
        changeId: annotation.parentId ?? "document",
        content: annotation.content,
        createdAt: annotation.createdAt ?? "1970-01-01T00:00:00.000Z",
        ...authorFields(annotation.author),
        ...(annotation.parentId
          ? { parentCommentId: annotation.parentId }
          : {}),
      });
    }
  }

  const endmatterComments = new Map<string, RoughdraftEndmatterRecord>(
    projection.endmatter.comments,
  );
  const endmatterSuggestions = new Map<string, RoughdraftEndmatterRecord>(
    projection.endmatter.suggestions,
  );
  let endmatterChanged = false;

  for (const id of affectedSuggestions) {
    const detail = suggestionDetails.get(id);
    if (detail && !outdated.some((entry) => entry.id === id)) {
      const entry: OutdatedSuggestion = {
        id,
        originalText: detail.originalText ?? detail.rawCleanSlice,
        proposedText: detail.proposedText,
        reason: "The file changed on disk across this proposal.",
        ...(detail.createdAt ? { createdAt: detail.createdAt } : {}),
        ...authorFields(detail.author),
      };
      outdated.push(entry);
    }
    if (endmatterSuggestions.delete(id)) {
      endmatterChanged = true;
    }
  }

  const preferCrlf = isPureCrlf(projection.markdown);
  for (const id of affectedComments) {
    const existing = commentMap.get(id);
    const annotation = commentAnnotations.get(id);
    const content = existing?.content ?? annotation?.content ?? "";
    const createdAt =
      existing?.createdAt ??
      annotation?.createdAt ??
      "1970-01-01T00:00:00.000Z";
    const parentId = existing?.parentCommentId ?? annotation?.parentId ?? null;
    if (parentId) {
      const reply: SyncComment = {
        ...(existing ?? {
          id,
          createdAt,
          ...authorFields(annotation?.author),
        }),
        id,
        content,
        createdAt,
        changeId: parentId,
        parentCommentId: parentId,
      };
      delete reply.scope;
      delete reply.originalQuote;
      delete reply.detachedReason;
      commentMap.set(id, reply);

      const priorEndmatter = endmatterComments.get(id);
      endmatterComments.set(id, {
        ...(priorEndmatter ?? {}),
        by: priorEndmatter?.by ?? endmatterAuthor(reply),
        at: priorEndmatter?.at ?? createdAt,
        body: content,
        re: parentId,
      });
      endmatterChanged = true;
      continue;
    }

    const comment: SyncComment = existing
      ? {
          ...existing,
          scope: "document",
          changeId: "document",
          originalQuote: existing.originalQuote ?? highlightAnchors.get(id),
          detachedReason: "The file changed on disk across this comment.",
        }
      : {
          id,
          changeId: "document",
          content,
          createdAt,
          ...authorFields(annotation?.author),
          scope: "document",
          originalQuote: highlightAnchors.get(id),
          detachedReason: "The file changed on disk across this comment.",
        };
    commentMap.set(id, comment);

    const priorEndmatter = endmatterComments.get(id);
    const updatedRecord: RoughdraftEndmatterRecord = {
      ...(priorEndmatter ?? {}),
      by: priorEndmatter?.by ?? endmatterAuthor(comment),
      at: priorEndmatter?.at ?? createdAt,
      body: content,
    };
    delete updatedRecord.re;
    endmatterComments.set(id, updatedRecord);
    endmatterChanged = true;
  }

  const nextMarkdown = endmatterChanged
    ? serializeRoughdraftEndmatter(
        nextBody,
        endmatterComments,
        endmatterSuggestions,
        preferCrlf,
      )
    : projection.endmatter.raw !== null
      ? `${nextBody}${projection.markdown.slice(projection.bodyEnd)}`
      : nextBody;

  const finalCheck = inspectRoughdraftProjection(nextMarkdown);
  if (!finalCheck || finalCheck.cleanText !== targetSourceClean) {
    return null;
  }

  return {
    ...side,
    markdown: nextMarkdown,
    cleanMarkdown: targetClean,
    reviewComments: [...commentMap.values()],
    ...(outdated.length ? { outdatedSuggestions: outdated } : {}),
  };
}

function swapConflicts(result: SyncMerge): SyncMerge {
  return {
    ...result,
    conflicts: result.conflicts.map((conflict) => ({
      ...conflict,
      local: conflict.incoming,
      incoming: conflict.local,
    })),
  };
}

function hasUnsafeRfmErrors(markdown: string): boolean {
  return validateRoughdraftMarkdown(markdown).errors.some((diagnostic) =>
    UNSAFE_DIAGNOSTIC_CODES.has(diagnostic.code),
  );
}

/**
 * Pure headless RFM three-way merge between the last saved disk base,
 * updated disk Markdown, and the current stored server review draft.
 */
export function adoptReviewDisk(
  review: SyncDraft,
  diskMarkdown: string,
  diskBase: ReviewDiskBase,
): SyncMerge {
  const clientFallback = (reason: string): SyncMerge => ({
    status: "client-merge-required",
    draft: review,
    conflicts: [],
    signature: reviewDraftSignature(review),
    reason,
  });

  if (
    !inspectRoughdraftProjection(review.markdown) ||
    hasUnsafeRfmErrors(review.markdown)
  ) {
    return clientFallback(
      "The outside update requires browser model projection.",
    );
  }

  const rawBefore = diskDraftFromMarkdown(diskBase.markdown);
  const rawDisk = diskDraftFromMarkdown(diskMarkdown);
  if (!rawBefore || !rawDisk) {
    return clientFallback(
      "The outside update requires browser model projection.",
    );
  }

  const origin = review.diskOrigin;
  const aliases =
    origin?.path === diskBase.path &&
    origin.signature === contentSignature(diskBase.markdown)
      ? { ...origin.ids }
      : {};

  const rawIds = new Set<string>();
  for (const source of [diskBase.markdown, diskMarkdown]) {
    for (const item of extractRoughdraftReviewIndex(source).items) {
      rawIds.add(item.id);
    }
    for (const id of roughdraftFrontmatterReviewIds(source)) rawIds.add(id);
  }
  const targets = new Set(Object.values(aliases));
  const used = new Set([
    ...roughdraftFrontmatterReviewIds(review.markdown),
    ...rawIds,
    ...targets,
    ...Object.keys(aliases),
    ...extractRoughdraftReviewIndex(review.markdown).items.map(
      (item) => item.id,
    ),
    ...review.reviewComments.map((comment) => comment.id),
    ...Object.keys(review.decisions),
    ...reviewHistoryProposalIds(review.reviewed),
    ...(review.outdatedSuggestions ?? []).map((item) => item.id),
  ]);
  for (const id of rawIds) {
    if (!Object.hasOwn(aliases, id) && targets.has(id)) {
      const fresh = nextReviewIdentity(id, used);
      aliases[id] = fresh;
      used.add(fresh);
      targets.add(fresh);
    }
  }

  const before = renumberReviewDraft(rawBefore, aliases);
  const disk = renumberReviewDraft(rawDisk, aliases);

  const options = {
    server: false,
    budgetMs: 100,
    ...(diskBase.resolution
      ? {
          resolution:
            diskBase.resolution === "local"
              ? ("incoming" as const)
              : ("local" as const),
        }
      : {}),
  };

  const plain = (draft: SyncDraft): SyncDraft => {
    const text = draft.cleanMarkdown ?? cleanRoughdraftMarkdown(draft.markdown);
    return {
      markdown: text,
      cleanMarkdown: text,
      decisions: {},
      reviewComments: [],
    };
  };

  const sides = [before, disk, review];
  const plainSides = sides.map(plain);
  const prose = mergeReviewDrafts(
    plainSides[0],
    plainSides[1],
    plainSides[2],
    options,
  );
  if (prose.status !== "merged") {
    return prose.status === "conflict" ? swapConflicts(prose) : prose;
  }

  const mappedBefore = mapCleanIntoDraft(
    before,
    prose.draft.markdown,
    plainSides[0].markdown,
  );
  const mappedDisk = mapCleanIntoDraft(
    disk,
    prose.draft.markdown,
    plainSides[1].markdown,
  );
  const mappedReview = mapCleanIntoDraft(
    review,
    prose.draft.markdown,
    plainSides[2].markdown,
  );
  if (!mappedBefore || !mappedDisk || !mappedReview) {
    return clientFallback("The outside update could not be mapped safely.");
  }

  const diskCommentIds = new Set(
    mappedDisk.reviewComments.map((comment) => comment.id),
  );
  const newlyDetachedRoots = mappedBefore.reviewComments.filter(
    (comment) =>
      comment.detachedReason &&
      !before.reviewComments.find((old) => old.id === comment.id)
        ?.detachedReason &&
      !diskCommentIds.has(comment.id),
  );
  const detachedThreadIds = new Set(
    newlyDetachedRoots.map((comment) => comment.id),
  );
  const detachedReplies: SyncComment[] = [];
  let addedReply = true;
  while (addedReply) {
    addedReply = false;
    for (const comment of mappedBefore.reviewComments) {
      if (
        comment.parentCommentId &&
        detachedThreadIds.has(comment.parentCommentId) &&
        !detachedThreadIds.has(comment.id) &&
        !diskCommentIds.has(comment.id)
      ) {
        detachedThreadIds.add(comment.id);
        detachedReplies.push(comment);
        addedReply = true;
      }
    }
  }
  const preservedDetached = [...newlyDetachedRoots, ...detachedReplies];
  mappedDisk.reviewComments.push(...preservedDetached);
  if (preservedDetached.length) {
    const beforeProj = inspectRoughdraftProjection(mappedBefore.markdown);
    const diskProj = inspectRoughdraftProjection(mappedDisk.markdown);
    if (beforeProj && diskProj) {
      const mergedEndmatterComments = new Map(diskProj.endmatter.comments);
      let copied = false;
      for (const comment of preservedDetached) {
        if (mergedEndmatterComments.has(comment.id)) continue;
        const entry = beforeProj.endmatter.comments.get(comment.id);
        if (!entry) continue;
        mergedEndmatterComments.set(comment.id, { ...entry });
        copied = true;
      }
      if (copied) {
        mappedDisk.markdown = serializeRoughdraftEndmatter(
          mappedDisk.markdown.slice(0, diskProj.bodyEnd),
          mergedEndmatterComments,
          diskProj.endmatter.suggestions,
          isPureCrlf(mappedDisk.markdown),
        );
      }
    }
  }
  const previousOutdated = new Set(
    (before.outdatedSuggestions ?? []).map((item) => item.id),
  );
  const diskOutdated = new Set(
    (mappedDisk.outdatedSuggestions ?? []).map((item) => item.id),
  );
  const displaced = (mappedBefore.outdatedSuggestions ?? []).filter(
    (item) => !previousOutdated.has(item.id) && !diskOutdated.has(item.id),
  );
  if (displaced.length) {
    mappedDisk.outdatedSuggestions = [
      ...(mappedDisk.outdatedSuggestions ?? []),
      ...displaced,
    ];
  }

  const merged = mergeReviewDrafts(
    mappedBefore,
    mappedDisk,
    mappedReview,
    options,
  );
  if (merged.status !== "merged") {
    return merged.status === "conflict" ? swapConflicts(merged) : merged;
  }

  if (hasUnsafeRfmErrors(merged.draft.markdown)) {
    return clientFallback("The outside update could not be mapped safely.");
  }

  const ids: Record<string, string> = { ...aliases };
  for (const item of extractRoughdraftReviewIndex(diskMarkdown).items) {
    const mapped = aliases[item.id] ?? item.id;
    if (merged.idRemap?.[mapped]) ids[item.id] = merged.idRemap[mapped];
  }

  const draft: SyncDraft = {
    ...merged.draft,
    cleanMarkdown: prose.draft.markdown,
    diskOrigin: {
      path: diskBase.path,
      signature: contentSignature(diskMarkdown),
      ids,
    },
  };

  return {
    ...merged,
    draft,
    idRemap: undefined,
    signature: reviewDraftSignature(draft),
  };
}
