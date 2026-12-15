import { Fragment, type Node, Slice } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { SUGGESTED_PARAGRAPH_SENTINEL } from "./editor-extensions";
import { type MarkdownOptions, toHtml } from "./markdown";

export const changedPasteTarget =
  "The document or selection changed. Choose where to paste and try again.";

/** A delayed clipboard read or a manual dialog still belongs to its original selection. */
export function pasteAtSelection(
  editor: Editor,
  target: EditorState,
  text: string,
  markdown?: MarkdownOptions,
): boolean {
  if (
    editor.isDestroyed ||
    !editor.isEditable ||
    editor.state.doc !== target.doc ||
    !editor.state.selection.eq(target.selection)
  )
    return false;
  if (!text) return true;
  editor.view.focus();
  if (!markdown) {
    editor.view.pasteText(text);
    return true;
  }
  const template = document.createElement("template");
  template.innerHTML = toHtml(text, markdown);
  const { firstElementChild: first, lastElementChild: last } = template.content;
  if (!first) return true;
  // A paragraph can join surrounding prose. Lists, headings and other Markdown
  // blocks must keep their outer nodes when pasted in the middle of a sentence.
  first.setAttribute(
    "data-pm-slice",
    `${first.tagName === "P" ? 1 : 0} ${last?.tagName === "P" ? 1 : 0} []`,
  );
  editor.view.pasteHTML(template.innerHTML);
  return true;
}

function reviewWrapper(node: Node) {
  return (
    node.type.name === "criticChangeBlock" ||
    node.type.name === "criticChangeBoundary"
  );
}

function cleanContent(content: Fragment): Fragment {
  let changed = false;
  const children: Node[] = [];
  content.forEach((node) => {
    const inner = cleanContent(node.content);
    if (reviewWrapper(node)) {
      changed = true;
      children.push(...inner.content);
      return;
    }
    const marks = node.marks.filter(
      (mark) =>
        mark.type.name !== "criticChange" && mark.type.name !== "commentRef",
    );
    if (marks.length === node.marks.length && inner === node.content) {
      children.push(node);
      return;
    }
    changed = true;
    if (node.text !== SUGGESTED_PARAGRAPH_SENTINEL)
      children.push(node.copy(inner).mark(marks));
  });
  return changed ? Fragment.fromArray(children) : content;
}

/** Pasted content keeps formatting. Suggestions and comments belong to their source. */
export function withoutClipboardReview(slice: Slice): Slice {
  const content = cleanContent(slice.content);
  if (content === slice.content) return slice;
  function retainedDepth(depth: number, side: "firstChild" | "lastChild") {
    let node = slice.content[side];
    let retained = 0;
    for (let level = 0; node && level < depth; level++, node = node[side]) {
      if (!reviewWrapper(node)) retained++;
    }
    return retained;
  }
  return new Slice(
    content,
    retainedDepth(slice.openStart, "firstChild"),
    retainedDepth(slice.openEnd, "lastChild"),
  );
}
