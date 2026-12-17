import { describe, expect, it } from "vitest";
import {
  cleanRoughdraftMarkdown,
  extractRoughdraftReviewIndex,
} from "./index.js";
import { adoptReviewDisk } from "./review-disk-adopt.js";
import type { SyncDraft } from "./review-sync.js";

const commentRecord = (
  id: string,
  content: string,
  extra: Partial<SyncDraft["reviewComments"][number]> = {},
) => ({
  id,
  changeId: "document",
  content,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...extra,
});

const draft = (
  markdown: string,
  extra: Partial<SyncDraft> = {},
): SyncDraft => ({
  markdown,
  cleanMarkdown: cleanRoughdraftMarkdown(markdown),
  decisions: {},
  reviewComments: [],
  ...extra,
});

describe("headless RFM disk adoption", () => {
  it("adopts non-overlapping disk edits with anchored comments and separator parity offset", () => {
    const baseDisk =
      "# Synthetic Guide\n\n![Diagram](diagram.png)\n\nFirst paragraph with selected phrase intact.\n\nSecond paragraph to edit cleanly.\n";
    const review = draft(
      "# Synthetic Guide\n![Diagram](diagram.png)\n\nFirst paragraph with {==selected phrase==}{>>Please tighten the intro.<<}{#c1} intact.\n\nSecond paragraph to edit cleanly.\n",
      {
        cleanMarkdown: baseDisk,
        reviewComments: [commentRecord("c1", "Please tighten the intro.")],
      },
    );
    const nextDisk = baseDisk.replace(
      "Second paragraph to edit cleanly.",
      "Second paragraph updated by agent.",
    );

    const result = adoptReviewDisk(review, nextDisk, {
      path: "/workspace/synthetic-guide.md",
      markdown: baseDisk,
    });

    expect(result.status).toBe("merged");
    expect(result.draft.cleanMarkdown).toBe(nextDisk);
    expect(result.draft.markdown).toContain(
      "{==selected phrase==}{>>Please tighten the intro.<<}{#c1}",
    );
    expect(result.draft.markdown).toContain(
      "Second paragraph updated by agent.",
    );
    expect(result.draft.reviewComments).toEqual([
      commentRecord("c1", "Please tighten the intro."),
    ]);
  });

  it("merges simultaneous review and disk edits in distinct paragraphs", () => {
    const baseDisk =
      "First paragraph original.\n\nMiddle spacer.\n\nSecond paragraph original.\n";
    const review = draft(
      "First paragraph edited in browser.\n\nMiddle spacer.\n\nSecond paragraph original.\n",
    );
    const nextDisk =
      "First paragraph original.\n\nMiddle spacer.\n\nSecond paragraph updated on disk.\n";

    const result = adoptReviewDisk(review, nextDisk, {
      path: "/workspace/doc.md",
      markdown: baseDisk,
    });

    expect(result.status).toBe("merged");
    expect(result.draft.cleanMarkdown).toBe(
      "First paragraph edited in browser.\n\nMiddle spacer.\n\nSecond paragraph updated on disk.\n",
    );
    expect(result.draft.markdown).toBe(result.draft.cleanMarkdown);
  });

  it("surfaces a conflict when review and disk modify the same passage", () => {
    const baseDisk = "Opening sentence with original wording.\n";
    const review = draft("Opening sentence with human wording.\n");
    const nextDisk = "Opening sentence with agent wording.\n";

    const result = adoptReviewDisk(review, nextDisk, {
      path: "/workspace/doc.md",
      markdown: baseDisk,
    });

    expect(result.status).toBe("conflict");
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatchObject({
      kind: "text",
      local: "human",
      incoming: "agent",
    });
  });

  it("detaches an anchored comment into endmatter when disk rewrites its passage", () => {
    const reviewMarkdown =
      'Opening {==original phrase==}{>>Check clarity.<<}{#c1} line.\n\nClosing paragraph stays.\n\n---\ncomments:\n  c1:\n    by: reviewer\n    at: "2026-01-01T00:00:00.000Z"\n';
    const review = draft(reviewMarkdown, {
      cleanMarkdown:
        "Opening original phrase line.\n\nClosing paragraph stays.\n",
      reviewComments: [
        commentRecord("c1", "Check clarity.", {
          authorType: "user",
          authorId: "reviewer",
        }),
      ],
    });
    const savedBase =
      "Opening original phrase line.\n\nClosing paragraph stays.\n";
    const nextDisk =
      "Opening rewritten section line.\n\nClosing paragraph stays.\n";

    const result = adoptReviewDisk(review, nextDisk, {
      path: "/workspace/doc.md",
      markdown: savedBase,
    });

    expect(result.status).toBe("merged");
    expect(result.draft.cleanMarkdown).toBe(nextDisk);
    expect(cleanRoughdraftMarkdown(result.draft.markdown)).toBe(nextDisk);
    expect(result.draft.reviewComments).toEqual([
      expect.objectContaining({
        id: "c1",
        content: "Check clarity.",
        scope: "document",
        changeId: "document",
        originalQuote: "original phrase",
        detachedReason: expect.any(String),
      }),
    ]);
    expect(extractRoughdraftReviewIndex(result.draft.markdown).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "c1",
          kind: "comment",
          text: "Check clarity.",
        }),
      ]),
    );
  });

  it("moves an attributed pending suggestion to outdatedSuggestions when disk edits across it", () => {
    const baseDisk = "Start original text end.\n\nSecond paragraph.\n";
    const review = draft(
      'Start {~~original text~>suggested replacement~~}{#s1} end.\n\nSecond paragraph.\n\n---\nsuggestions:\n  s1:\n    by: AI\n    at: "2026-01-01T00:00:00.000Z"\n',
      { cleanMarkdown: baseDisk },
    );
    const nextDisk = "Start rewritten passage end.\n\nSecond paragraph.\n";

    const result = adoptReviewDisk(review, nextDisk, {
      path: "/workspace/doc.md",
      markdown: baseDisk,
    });

    expect(result.status).toBe("merged");
    expect(result.draft.cleanMarkdown).toBe(nextDisk);
    expect(result.draft.markdown).toBe(nextDisk);
    expect(result.draft.outdatedSuggestions).toEqual([
      expect.objectContaining({
        id: "s1",
        originalText: "original text",
        proposedText: "suggested replacement",
        authorType: "ai",
      }),
    ]);
  });

  it("defers when disk edit hits unattributed raw pending markup", () => {
    const baseDisk = "Line 1\nLine 2";
    const review = draft("Line 1\nLine 2\n\n{++pending++}", {
      cleanMarkdown: baseDisk,
    });
    const nextDisk = "external revision";

    const result = adoptReviewDisk(review, nextDisk, {
      path: "/workspace/doc.md",
      markdown: baseDisk,
    });

    expect(result.status).toBe("client-merge-required");
  });

  it("renumbers colliding disk-authored inline annotations while keeping existing review IDs", () => {
    const baseDisk =
      "Intro paragraph.\n\nMiddle paragraph.\n\nEnd paragraph.\n";
    const review = draft(
      'Intro {==anchor==}{>>Human comment.<<}{#c1} paragraph.\n\nMiddle paragraph.\n\nEnd {++human add++}{#s1} paragraph.\n\n---\ncomments:\n  c1:\n    by: reviewer\n    at: "2026-01-01T00:00:00.000Z"\nsuggestions:\n  s1:\n    by: reviewer\n    at: "2026-01-01T00:00:00.000Z"\n',
      {
        cleanMarkdown: baseDisk,
        reviewComments: [
          commentRecord("c1", "Human comment.", {
            authorType: "user",
            authorId: "reviewer",
          }),
        ],
      },
    );
    const nextDisk =
      'Intro paragraph.\n\nMiddle {==agent==}{>>Agent note.<<}{#c1} {++agent add++}{#s1} paragraph.\n\nEnd paragraph.\n\n---\ncomments:\n  c1:\n    by: AI\n    at: "2026-01-02T00:00:00.000Z"\nsuggestions:\n  s1:\n    by: AI\n    at: "2026-01-02T00:00:00.000Z"\n';

    const result = adoptReviewDisk(review, nextDisk, {
      path: "/workspace/doc.md",
      markdown: baseDisk,
    });

    expect(result.status).toBe("merged");
    expect(result.idRemap).toBeUndefined();
    expect(result.draft.reviewComments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "c1", content: "Human comment." }),
        expect.objectContaining({ id: "c2", content: "Agent note." }),
      ]),
    );
    expect(result.draft.diskOrigin?.ids).toMatchObject({ c1: "c2", s1: "s2" });
    const items = extractRoughdraftReviewIndex(result.draft.markdown).items;
    expect(items.map((item) => item.id).sort()).toEqual([
      "c1",
      "c2",
      "s1",
      "s2",
    ]);
  });
});
