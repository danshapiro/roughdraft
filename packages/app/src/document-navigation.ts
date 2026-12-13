import { findParentNode, getMarkRange, type Editor } from "@tiptap/core";
import { Selection } from "@tiptap/pm/state";
import { noteKey } from "./endnotes";

export function navigateDocument(editor: Editor, prefix: string, key: string) {
  const { doc, selection } = editor.state;
  const firstContent = (position: number) =>
    Selection.near(doc.resolve(position + 1)).from;
  if (prefix === "e" && key === "f") {
    const ref =
      selection.$from.nodeAfter?.type.name === "endnoteReference"
        ? selection.$from.nodeAfter
        : selection.$from.nodeBefore;
    if (ref?.type.name !== "endnoteReference") return false;
    let target: number | undefined;
    doc.descendants((node, pos) => {
      if (
        node.type.name === "endnoteDefinition" &&
        noteKey(node.attrs.label) === noteKey(ref.attrs.label)
      ) {
        target = firstContent(pos);
      }
    });
    if (target !== undefined)
      editor.chain().setTextSelection(target).scrollIntoView().run();
    return true;
  }
  if (!["n", "p"].includes(prefix) || !/^[hlfgoi1-6]$/.test(key)) return false;
  const next = prefix === "n";
  if (key === "i") {
    const item = findParentNode(
      ({ type }) => type.name === "listItem" || type.name === "taskItem",
    )(selection);
    if (!item) return false;
    const boundary = doc.resolve(item.pos);
    const sibling = next
      ? item.pos + item.node.nodeSize
      : item.pos - (boundary.nodeBefore?.nodeSize ?? 0);
    if (sibling !== item.pos && doc.nodeAt(sibling)?.type === item.node.type)
      editor
        .chain()
        .setTextSelection(firstContent(sibling))
        .scrollIntoView()
        .run();
    return true;
  }
  let target: number | undefined;
  doc.descendants((node, pos, parent, index) => {
    if (next && target !== undefined) return false;
    if (key === "l") {
      const mark = editor.schema.marks.link.isInSet(node.marks);
      if (
        !mark ||
        (parent && index > 0 && mark.isInSet(parent.child(index - 1).marks))
      )
        return;
    } else if (key === "g") {
      if (node.type.name !== "image") return;
    } else if (key === "o") {
      if (!["bulletList", "orderedList", "taskList"].includes(node.type.name))
        return;
      pos = firstContent(pos);
    } else if (key === "f") {
      if (node.type.name !== "endnoteReference") return;
    } else {
      if (
        node.type.name !== "heading" ||
        (key !== "h" && node.attrs.level !== Number(key))
      )
        return;
      pos++;
    }
    if (next ? pos > selection.from : pos < selection.from) target = pos;
  });
  if (target === undefined) return true;
  const chain = editor.chain();
  if (key === "f" || key === "g") chain.setNodeSelection(target);
  else if (key === "l")
    chain.setTextSelection(
      getMarkRange(doc.resolve(target), editor.schema.marks.link) ?? target,
    );
  else chain.setTextSelection(target);
  chain.scrollIntoView().run();
  return true;
}
