import { Extension } from "@tiptap/core";
import {
  type EditorState,
  Plugin,
  Selection,
  TextSelection,
} from "@tiptap/pm/state";
import { findTable, isInTable, selectedRect } from "@tiptap/pm/tables";
import { isApplePlatform } from "./comment-shortcuts";

function adjacentTable({ doc, selection }: EditorState, next: boolean) {
  const current = findTable(selection.$from)?.pos ?? selection.from;
  let target: number | undefined;
  doc.descendants((node, pos) => {
    if (next && target !== undefined) return false;
    if (node.type.name !== "table") return;
    if (next ? pos > current : pos < current) target = pos;
    return false;
  });
  return target === undefined
    ? null
    : Selection.findFrom(doc.resolve(target), 1, true);
}

function tableDestination(state: EditorState, key: string) {
  if (!isInTable(state)) return null;
  const { table, tableStart, map, top, bottom, left, right } =
    selectedRect(state);
  if (key === "E")
    return Selection.findFrom(
      state.doc.resolve(tableStart - 1 + table.nodeSize),
      1,
      true,
    );
  const destinations: Record<string, [number, number]> = {
    S: [0, 0],
    D: [map.height - 1, map.width - 1],
    I: [0, left],
    K: [map.height - 1, left],
    B: [top, right],
    V: [top, left - 1],
    J: [top, 0],
    L: [top, map.width - 1],
    M: [bottom, left],
    G: [top - 1, left],
  };
  const destination = destinations[key];
  if (!destination) return null;
  const [row, column] = destination;
  if (row < 0 || row >= map.height || column < 0 || column >= map.width)
    return null;
  const offset = map.map[row * map.width + column];
  const cell = table.nodeAt(offset);
  if (!cell) return null;
  const end = key === "D" || key === "K" || key === "L";
  const pos = tableStart + offset + (end ? cell.nodeSize : 0);
  return Selection.findFrom(state.doc.resolve(pos), end ? -1 : 1, true);
}

function listSelection({ selection, doc }: EditorState, key: string) {
  if (key !== "I" && key !== "O") return null;
  const { $from } = selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    const name = $from.node(depth).type.name;
    if (name !== "listItem" && name !== "taskItem") continue;
    const level = key === "I" ? depth : depth - 1;
    return TextSelection.between(
      doc.resolve($from.start(level)),
      doc.resolve($from.end(level)),
    );
  }
  return null;
}

function hasModifiers(event: KeyboardEvent) {
  const mac = isApplePlatform();
  return (
    event.ctrlKey &&
    event.shiftKey &&
    event.metaKey === mac &&
    event.altKey !== mac
  );
}

export const ListTableShortcuts = Extension.create({
  name: "listTableShortcuts",
  addProseMirrorPlugins() {
    let pending: string | undefined;
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            blur() {
              pending = undefined;
              return false;
            },
            keyup(_view, event) {
              if (!hasModifiers(event)) pending = undefined;
              return false;
            },
          },
          handleKeyDown(view, event) {
            const prefix = pending;
            pending = undefined;
            if (
              !hasModifiers(event) ||
              event.defaultPrevented ||
              event.isComposing ||
              event.repeat ||
              event.getModifierState("AltGraph")
            )
              return false;
            const key = event.code.replace(/^Key/, "");
            if (!prefix) {
              if (key !== "N" && key !== "P" && key !== "T" && key !== "E")
                return false;
              pending = key;
              return true;
            }
            const target =
              prefix === "E"
                ? listSelection(view.state, key)
                : prefix === "T"
                  ? tableDestination(view.state, key)
                  : key === "T"
                    ? adjacentTable(view.state, prefix === "N")
                    : null;
            if (!target) return false;
            view.dispatch(view.state.tr.setSelection(target).scrollIntoView());
            return true;
          },
        },
      }),
    ];
  },
});
