import { reviewState } from "./revision-review-state";
import { cleanRoughdraftMarkdown } from "@roughdraft/rfm";
import type { Node } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import type { CriticComment } from "./critic-markup";
import { resolveSuggestionsSource } from "./resolve-suggestion";
import { splitYamlDocumentMetadata } from "./markdown";
import {
  applySuggestionDecisions,
  type ReviewDecision,
} from "./review-decisions";
import {
  cleanRevisionNode,
  projectCleanRevisionNode,
} from "./revision-clean-cache";
import {
  createSourceSpellingPreserver,
  sameRevisionMarkup,
} from "./revision-markdown";
import { documentMetadata, sameMetadata } from "./revision-metadata";
import { publicRevisionNode } from "./revision-private-comments";
import { suggestionPositions } from "./revision-projection";
import { parseRemoteRevision } from "./revision-remote-source";
import { serializeRevisionNode } from "./revision-review-cache";
import { sameSourceContent } from "./revision-source";
import {
  RevisionCanonicalSpellingProof,
  RevisionSpellingProof,
} from "./revision-spelling-proof";

interface DecisionSourceSpelling {
  doc: Node;
  comments: Map<string, CriticComment>;
  markdown: string;
  canonical: string;
  cleanMarkdown: string;
  canonicalClean: string;
}
export interface NativeDecisionSpelling {
  before: DecisionSourceSpelling;
  after: DecisionSourceSpelling;
}

/** Exact spellings belong only to explicit decisions and their source history. */
export class RevisionDecisionSpelling {
  private snapshots = new Map<string, DecisionSourceSpelling>();
  private acceptedProof = new RevisionSpellingProof();
  private canonicalProof = new RevisionCanonicalSpellingProof();

  private commentsMatch(
    represented: Map<string, CriticComment>,
    current: Map<string, CriticComment>,
    privateIds: ReadonlySet<string>,
  ) {
    const signature = (comment: CriticComment) =>
      JSON.stringify([
        comment.content,
        comment.authorType ?? "user",
        comment.authorId ?? null,
        comment.parentCommentId ?? null,
        comment.scope ?? null,
      ]);
    return [...represented].every(([id, comment]) => {
      if (privateIds.has(id)) return false;
      const latest = current.get(id);
      return latest !== undefined && signature(comment) === signature(latest);
    });
  }

  private cleanMatches(
    markdown: string,
    doc: Node,
    state: EditorState,
    canonical = cleanRevisionNode(doc),
  ) {
    const accepted = projectCleanRevisionNode(doc);
    return (
      sameMetadata(documentMetadata(markdown), documentMetadata(canonical)) &&
      (this.acceptedProof.matches(markdown, accepted, state) ||
        this.canonicalProof.matches(markdown, canonical, accepted, state))
    );
  }

  private snapshot(
    markdown: string,
    doc: Node,
    state: EditorState,
    comments: Map<string, CriticComment>,
    privateIds: ReadonlySet<string>,
  ): DecisionSourceSpelling | null {
    const metadata = reviewState(doc).sourceMetadata;
    const canonical = serializeRevisionNode(
      doc,
      comments,
      { frontmatter: metadata?.frontmatter, endmatter: metadata?.endmatter },
      privateIds,
    );
    const parsed = parseRemoteRevision(markdown, state);
    if (
      !sameMetadata(documentMetadata(markdown), documentMetadata(canonical)) ||
      !this.commentsMatch(parsed.comments, comments, privateIds) ||
      (!sameSourceContent(parsed.doc, publicRevisionNode(doc, privateIds)) &&
        !sameRevisionMarkup(markdown, canonical))
    ) {
      console.debug(
        JSON.stringify({
          severity: "debug",
          component: "decision-spelling",
          event: "source-proof-rejected",
          markdownLength: markdown.length,
          canonicalLength: canonical.length,
        }),
      );
      return null;
    }

    const pending = [...suggestionPositions(doc).keys()];
    const resolved = pending.length
      ? resolveSuggestionsSource(markdown, pending, "reject")
      : markdown;
    if (resolved === null) {
      console.debug(
        JSON.stringify({
          severity: "debug",
          component: "decision-spelling",
          event: "pending-source-unavailable",
          pending: pending.length,
        }),
      );
      return null;
    }
    // Resolve recognized block frames before stripping review syntax. Diffing
    // the entire framed review against clean text can consume adjacent blanks.
    const cleanMarkdown = cleanRoughdraftMarkdown(resolved);
    const canonicalClean = cleanRevisionNode(doc);
    if (!this.cleanMatches(cleanMarkdown, doc, state, canonicalClean)) {
      console.debug(
        JSON.stringify({
          severity: "debug",
          component: "decision-spelling",
          event: "clean-proof-rejected",
          markdownLength: cleanMarkdown.length,
          canonicalLength: canonicalClean.length,
        }),
      );
      return null;
    }
    const snapshot = {
      doc,
      comments: parsed.comments,
      markdown,
      canonical,
      cleanMarkdown,
      canonicalClean,
    };
    this.snapshots.delete(markdown);
    this.snapshots.set(markdown, snapshot);
    while (this.snapshots.size > 16)
      this.snapshots.delete(this.snapshots.keys().next().value as string);
    return snapshot;
  }

  begin(
    markdown: string,
    state: EditorState,
    ids: readonly string[],
    decision: ReviewDecision,
    comments: Map<string, CriticComment>,
    privateIds: ReadonlySet<string>,
    previousClean?: string,
  ): NativeDecisionSpelling | null {
    if (!ids.length) return null;
    const original = reviewState(state.doc).sourceMetadata?.sourceSpelling;
    if (typeof original === "string" && original !== markdown) {
      // A bounded typing diff may have fallen back to canonical spelling.
      // Recover the original layout against the actual flushed model once at
      // this explicit action; a stale source must never replace newer prose.
      const parsed = parseRemoteRevision(original, state);
      const metadata = reviewState(state.doc).sourceMetadata;
      const canonical = serializeRevisionNode(
        state.doc,
        comments,
        {
          frontmatter: metadata?.frontmatter,
          endmatter: metadata?.endmatter,
        },
        privateIds,
      );
      const before = serializeRevisionNode(
        parsed.doc,
        parsed.comments,
        {
          frontmatter: parsed.frontmatter,
          endmatter: parsed.endmatter,
        },
        privateIds,
      );
      const retained = createSourceSpellingPreserver(
        original,
        before,
      )(canonical);
      console.debug(
        JSON.stringify({
          severity: "debug",
          component: "decision-spelling",
          event: "native-source-rebase",
          originalLength: original.length,
          beforeLength: before.length,
          canonicalLength: canonical.length,
          retainedLength: retained?.length,
        }),
      );
      if (
        retained !== null &&
        this.snapshot(retained, state.doc, state, comments, privateIds)
      )
        markdown = retained;
    }
    let resolved = resolveSuggestionsSource(markdown, ids, decision);
    if (resolved === null) return null;
    const before = this.snapshot(
      markdown,
      state.doc,
      state,
      comments,
      privateIds,
    );
    if (!before) return null;
    if (
      previousClean !== undefined &&
      this.cleanMatches(previousClean, state.doc, state, before.canonicalClean)
    ) {
      // Review metadata has its own blank separator. When the last entry is
      // removed, keep the saved file's actual ending, including no newline.
      const reviewEnding = before.cleanMarkdown.match(/(?:\r?\n)+$/)?.[0];
      if (
        previousClean !== before.cleanMarkdown &&
        reviewEnding &&
        resolved.endsWith(reviewEnding) &&
        splitYamlDocumentMetadata(markdown).endmatter &&
        !splitYamlDocumentMetadata(resolved).endmatter
      ) {
        resolved =
          resolved.slice(0, -reviewEnding.length) +
          (previousClean.match(/(?:\r?\n)+$/)?.[0] ?? "");
      }
      before.cleanMarkdown = previousClean;
    }
    const transaction = state.tr;
    if (!applySuggestionDecisions(transaction, ids, decision)) return null;
    const after = this.snapshot(
      resolved,
      transaction.doc,
      state,
      comments,
      privateIds,
    );
    if (after && before.canonicalClean === after.canonicalClean)
      after.cleanMarkdown = before.cleanMarkdown;
    return after ? { before, after } : null;
  }

  complete(
    prepared: NativeDecisionSpelling,
    doc: Node,
    state: EditorState,
    comments: Map<string, CriticComment>,
    privateIds: ReadonlySet<string>,
  ): DecisionSourceSpelling | null {
    if (this.matches(prepared.after, doc, comments, privateIds))
      return prepared.after;
    const metadata = reviewState(doc).sourceMetadata;
    const canonical = serializeRevisionNode(
      doc,
      comments,
      { frontmatter: metadata?.frontmatter, endmatter: metadata?.endmatter },
      privateIds,
    );
    // A bulk action can also change reference passages. Rebase its native
    // source choice onto the actual result and prove it before retaining it.
    const rebased = createSourceSpellingPreserver(
      prepared.after.markdown,
      prepared.after.canonical,
    )(canonical);
    return rebased === null
      ? null
      : this.snapshot(rebased, doc, state, comments, privateIds);
  }

  private matches(
    snapshot: DecisionSourceSpelling,
    doc: Node,
    comments: Map<string, CriticComment>,
    privateIds: ReadonlySet<string>,
  ) {
    return (
      sameSourceContent(
        publicRevisionNode(snapshot.doc, privateIds),
        publicRevisionNode(doc, privateIds),
      ) &&
      sameMetadata(
        documentMetadata(snapshot.canonicalClean),
        documentMetadata(cleanRevisionNode(doc)),
      ) &&
      this.commentsMatch(snapshot.comments, comments, privateIds)
    );
  }

  private rebaseComments(
    markdown: string,
    state: EditorState,
    comments: Map<string, CriticComment>,
    privateIds: ReadonlySet<string>,
    snapshot?: DecisionSourceSpelling,
  ) {
    const source = snapshot ?? parseRemoteRevision(markdown, state);
    if (this.commentsMatch(source.comments, comments, privateIds)) return null;
    const metadata = reviewState(source.doc).sourceMetadata;
    const canonicalBefore =
      snapshot?.canonical ??
      serializeRevisionNode(
        source.doc,
        source.comments,
        { frontmatter: metadata?.frontmatter, endmatter: metadata?.endmatter },
        privateIds,
      );
    const currentMetadata = reviewState(state.doc).sourceMetadata;
    const canonical = serializeRevisionNode(
      state.doc,
      comments,
      {
        frontmatter: currentMetadata?.frontmatter,
        endmatter: currentMetadata?.endmatter,
      },
      privateIds,
    );
    const withLatestComments = serializeRevisionNode(
      source.doc,
      comments,
      {
        frontmatter: metadata?.frontmatter,
        endmatter: metadata?.endmatter,
      },
      privateIds,
    );
    // Only the represented comment registry may change here. New prose or
    // document metadata must keep using the actual editor's ordinary fallback.
    if (
      !sameMetadata(
        documentMetadata(canonicalBefore),
        documentMetadata(canonical),
      ) ||
      !sameRevisionMarkup(withLatestComments, canonical)
    )
      return null;
    const rebased = createSourceSpellingPreserver(
      markdown,
      canonicalBefore,
    )(canonical);
    return rebased === null
      ? null
      : this.snapshot(rebased, state.doc, state, comments, privateIds);
  }

  restore(
    markdown: string,
    state: EditorState,
    comments: Map<string, CriticComment>,
    privateIds: ReadonlySet<string>,
    cleanSpelling?: string,
  ) {
    const snapshot = this.snapshots.get(markdown);
    const restored =
      snapshot && this.matches(snapshot, state.doc, comments, privateIds)
        ? snapshot
        : (this.snapshot(markdown, state.doc, state, comments, privateIds) ??
          this.rebaseComments(markdown, state, comments, privateIds, snapshot));
    if (
      restored &&
      cleanSpelling !== undefined &&
      this.cleanMatches(
        cleanSpelling,
        state.doc,
        state,
        restored.canonicalClean,
      )
    )
      restored.cleanMarkdown = cleanSpelling;
    return restored;
  }
}
