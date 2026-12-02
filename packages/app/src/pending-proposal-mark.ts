import type { Mark, Node } from "@tiptap/pm/model";

/** Rewording only a proposal keeps that proposal's identity at exact mark edges. */
export function pendingProposalMark(
  doc: Node,
  from: number,
  to: number,
): Mark | null {
  const pending = (mark: Mark) =>
    mark.type.name === "criticChange" &&
    (mark.attrs.kind === "addition" || mark.attrs.kind === "substitution-new");
  if (from === to) {
    const position = doc.resolve(from);
    return (
      position.marks().find(pending) ??
      position.nodeBefore?.marks.find(pending) ??
      position.nodeAfter?.marks.find(pending) ??
      null
    );
  }
  let mark: Mark | null = null;
  let mixed = false;
  doc.nodesBetween(from, to, (node, position) => {
    if (!node.isInline || position >= to || position + node.nodeSize <= from)
      return;
    const current = node.marks.find(pending);
    if (!current || (mark && !current.eq(mark))) mixed = true;
    else mark = current;
  });
  return mixed ? null : mark;
}
