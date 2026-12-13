import { CircleHelp, X } from "lucide-react";
import {
  getAddCommentShortcutLabel,
  getNavigatorPlatform,
  isApplePlatform,
} from "./comment-shortcuts";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "./components/ui/dialog";
import { reviewShortcutLabel } from "./review-decisions";

function ShortcutGroup({
  title,
  rows,
}: {
  title: string;
  rows: [string, string][];
}) {
  return (
    <section>
      <h3 className="mb-1 font-semibold">{title}</h3>
      <dl className="divide-y">
        {rows.map(([action, keys]) => (
          <div
            key={action}
            className="flex items-center justify-between gap-2 py-2"
          >
            <dt>{action}</dt>
            <dd>
              <kbd className="block text-right rounded border bg-muted px-2 py-0.5 font-sans text-sm font-medium">
                {keys}
              </kbd>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function KeyboardShortcuts() {
  const platform = getNavigatorPlatform();
  const apple = isApplePlatform(platform);
  const mod = apple ? "Cmd" : "Ctrl";
  const alt = apple ? "Option" : "Alt";

  const navigation = apple ? "Ctrl + Cmd" : "Ctrl + Alt";
  const workspace = `${mod} + ${alt} + Shift`;
  return (
    <Dialog>
      <DialogTrigger
        render={<Button variant="ghost" size="icon" />}
        aria-label="Keyboard shortcuts"
        title="Keyboard shortcuts"
        data-testid="revision-shortcuts"
      >
        <CircleHelp aria-hidden="true" className="size-4" />
      </DialogTrigger>
      <DialogContent
        data-testid="shortcut-help"
        showCloseButton={false}
        className="grid-rows-[auto_minmax(0,1fr)] gap-2 overflow-hidden p-4 pt-2 sm:px-6"
      >
        <div className="flex items-center justify-between">
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogClose
            aria-label="Close"
            render={<Button variant="ghost" size="icon" className="size-11" />}
          >
            <X aria-hidden="true" className="size-4" />
          </DialogClose>
        </div>
        <div className="space-y-5 overflow-y-auto overscroll-contain pr-1 text-base">
          <ShortcutGroup
            title="Review"
            rows={[
              [
                "Comment on selected text",
                getAddCommentShortcutLabel(platform),
              ],
              ["Accept current change", reviewShortcutLabel("accept")],
              ["Reject current change", reviewShortcutLabel("reject")],
              ["Reply in a focused thread", "R"],
              ["Next or previous thread", "J / K"],
              ["Return to document", "U"],
              ["Submit comment or reply", `${mod} + Enter`],
              ["Cancel comment edit", "Esc"],
            ]}
          />
          <ShortcutGroup
            title="Document"
            rows={[
              ["Edit, Suggest, Read", `${workspace} + Z / X / C`],
              ["History", `${workspace} + H`],
              ["Context menu", "Shift + F10"],
              ["Save now", `${mod} + S`],
              ["Undo", `${mod} + Z`],
              ["Redo", `${mod} + Shift + Z`],
            ]}
          />
          <ShortcutGroup
            title="Formatted text editing"
            rows={[
              ["Paste Markdown", `${mod} + ${alt} + V`],
              ["Bold", `${mod} + B`],
              ["Italic", `${mod} + I`],
              ["Strikethrough", apple ? "Cmd + Shift + X" : "Alt + Shift + 5"],
              ["Clear formatting", `${mod} + \\`],
              ["Insert or edit link", `${mod} + K`],
              ["Open link", `${alt} + Enter`],
              ["Paste plain text", `${mod} + Shift + V`],
              ["Inline code", `${mod} + E`],
              ["Code block", `${mod} + ${alt} + C`],
              ["Block quote", `${mod} + Shift + B`],
              ["Heading level", `${mod} + ${alt} + 1–6`],
              ["Paragraph", `${mod} + ${alt} + 0`],
              ["Numbered list", `${mod} + Shift + 7`],
              ["Bulleted list", `${mod} + Shift + 8`],
              ["Task list", `${mod} + Shift + 9`],
              ["Indent or outdent list item", `${mod} + ] / [`],
              ["Indent list item or next cell", "Tab"],
              ["Outdent list item or previous cell", "Shift + Tab"],
              ["Line break", "Shift + Enter"],
            ]}
          />
          <ShortcutGroup
            title={`Navigation · hold ${navigation}`}
            rows={[
              ["Next or previous comment", "N / P then C"],
              ["Next or previous change", "N / P then U"],
              ["Next or previous heading", "N / P then H"],
              ["Next or previous link", "N / P then L"],
              ["Next or previous endnote", "N / P then F"],
              ["Enter comment", "E then C"],
              ["Review changes", "O then U"],
            ]}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
