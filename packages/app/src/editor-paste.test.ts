import { getSchema } from "@tiptap/core";
import { Fragment, Slice } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import {
  createEditorExtensions,
  SUGGESTED_PARAGRAPH_SENTINEL,
} from "./editor-extensions";
import { withoutClipboardReview } from "./editor-paste";

const schema = getSchema(createEditorExtensions(""));
const change = {
  changeId: "s1",
  kind: "addition",
  by: "user",
  createdAt: "2026-12-13T00:00:00Z",
};
const comment = schema.marks.commentRef.create({ commentIds: ["c1"] });
const bold = schema.marks.bold.create();

describe("clipboard selections", () => {
  it("keeps bold and list structure when copying partial content from a block suggestion", () => {
    const text = schema.text("Reviewed", [
      bold,
      comment,
      schema.marks.criticChange.create(change),
    ]);
    const list = schema.nodes.bulletList.create(
      null,
      schema.nodes.listItem.create(
        null,
        schema.nodes.paragraph.create(null, text),
      ),
    );
    const source = schema.nodes.criticChangeBlock.create(
      { change, commentIds: ["c1"] },
      list,
    );
    const cleaned = withoutClipboardReview(
      new Slice(Fragment.from(source), 4, 4),
    );
    const expected = schema.nodes.bulletList.create(
      null,
      schema.nodes.listItem.create(
        null,
        schema.nodes.paragraph.create(null, schema.text("Reviewed", [bold])),
      ),
    );
    expect(cleaned.eq(new Slice(Fragment.from(expected), 3, 3))).toBe(true);
  });

  it("copies the empty paragraph represented by a private review anchor", () => {
    const empty = schema.nodes.paragraph.create(
      null,
      schema.text(SUGGESTED_PARAGRAPH_SENTINEL, [comment]),
    );
    const result = withoutClipboardReview(
      new Slice(Fragment.from(empty), 0, 0),
    );
    expect(
      result.content.eq(Fragment.from(schema.nodes.paragraph.create())),
    ).toBe(true);
  });
});
