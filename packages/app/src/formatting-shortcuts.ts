import {
  Extension,
  findParentNode,
  isiOS,
  isMacOS,
  type KeyboardShortcutCommand,
} from "@tiptap/core";

// Google Docs mappings that differ from the StarterKit and task list keymaps.
export const FormattingShortcuts = Extension.create({
  name: "formattingShortcuts",
  priority: 110,
  addKeyboardShortcuts() {
    const { editor } = this;
    // Links and review marks carry data, so never use unsetAllMarks here.
    const clear = () =>
      editor
        .chain()
        .unsetBold()
        .unsetItalic()
        .unsetUnderline()
        .unsetStrike()
        .unsetCode()
        .run();
    const listItem = findParentNode(
      ({ type }) => type.name === "listItem" || type.name === "taskItem",
    );
    function indent(increase: boolean) {
      const item = listItem(editor.state.selection);
      if (!item) return false;
      return increase
        ? editor.commands.sinkListItem(item.node.type)
        : editor.commands.liftListItem(item.node.type);
    }
    const keys: Record<string, KeyboardShortcutCommand> = {
      "Mod-\\": clear,
      "Mod-]": () => indent(true),
      "Mod-[": () => indent(false),
    };
    if (isMacOS() || isiOS()) {
      keys["Cmd-Shift-x"] = () => editor.commands.toggleStrike();
    } else {
      keys["Alt-Shift-5"] = () => editor.commands.toggleStrike();
      if (!navigator.userAgent.includes("CrOS")) keys["Ctrl-Space"] = clear;
    }
    // Docs applies a heading style. StarterKit toggles it off on a second press.
    for (const level of [1, 2, 3, 4, 5, 6] as const) {
      keys[`Mod-Alt-${level}`] = () =>
        editor.isActive("heading", { level }) ||
        editor.commands.setHeading({ level });
    }
    return keys;
  },
});
