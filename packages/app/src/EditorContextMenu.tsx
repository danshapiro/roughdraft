import type { Editor } from "@tiptap/react";
import { useEditorState } from "@tiptap/react";
import {
  Bold,
  Check,
  Code2,
  ExternalLink,
  Italic,
  Link2,
  List,
  ListOrdered,
  MessageSquarePlus,
  Quote,
  Trash2,
  X,
} from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  getAddCommentShortcutLabel,
  isApplePlatform,
  matchesAddCommentShortcut,
} from "./comment-shortcuts";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "./components/ui/tooltip";
import { toHtml } from "./markdown";
import {
  findChangeIdFromElement,
  resolveContextMenuChangeIds,
} from "./review-selection";
import type { StorageBackend } from "./storage";

interface EditorContextMenuProps {
  editor: Editor | null;
  backend: StorageBackend;
  resolveLinkUrl?: (path: string) => string | null;
  pendingChangeIds?: ReadonlySet<string>;
  getSelectedChangeIds?: (editor: Editor) => string[];
  onAcceptChanges?: (changeIds: string[]) => void;
  onRejectChanges?: (changeIds: string[]) => void;
  onAddComment?: () => void;
  onSuggestDeletion?: () => void;
  onSuggestReplacement?: () => void;
  onSuggestInsertion?: () => void;
  children: ReactNode;
}

interface MenuPosition {
  keyboard?: boolean;
  x: number;
  y: number;
  changeIds: string[];
}

interface SelectionActionPosition {
  left: number;
  top: number;
  changeIds: string[];
}

interface LinkPopoverState {
  href: string;
  rawHref: string;
  left: number;
  top: number;
  existingLink: boolean;
  insertAtCaret: boolean;
  focusInput: boolean;
}

function getNavigatorPlatform() {
  const navigatorWithUserAgentData = navigator as Navigator & {
    userAgentData?: {
      platform?: string;
    };
  };

  return (
    navigatorWithUserAgentData.userAgentData?.platform ?? navigator.platform
  );
}

function isResolvedLinkTarget(value: string) {
  return /^(?:[a-z]+:)?\/\//i.test(value) || value.startsWith("data:");
}

function isLinkTarget(value: string) {
  return isResolvedLinkTarget(value) || value.startsWith("#");
}

function resolveEditableLinkTarget(
  value: string,
  backend: StorageBackend,
  resolveLinkUrl?: (path: string) => string | null,
  fallback = value,
) {
  if (!value) return fallback;
  if (isLinkTarget(value)) return value;
  const linkUrl = resolveLinkUrl?.(value);
  if (linkUrl) return linkUrl;
  return backend.resolveFileUrl(value) ?? fallback;
}

function toTestIdSegment(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function getElementFromDomNode(node: Node | null) {
  if (!node) return null;
  return node instanceof Element ? node : node.parentElement;
}

function getContainedSelectionRange(container: HTMLElement) {
  const selection = window.getSelection();

  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return null;
  }

  const range = selection.getRangeAt(0);
  const ancestor =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;

  if (!ancestor || !container.contains(ancestor)) {
    return null;
  }

  return range;
}

function findActiveLinkAnchor(
  editor: Editor,
  container: HTMLElement,
): HTMLAnchorElement | null {
  const candidates: Array<Element | null> = [];
  const selection = window.getSelection();

  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    candidates.push(
      getElementFromDomNode(range.startContainer),
      getElementFromDomNode(range.endContainer),
      getElementFromDomNode(range.commonAncestorContainer),
    );
  }

  const { from, to } = editor.state.selection;
  const startDom = editor.view.domAtPos(from);
  const endDom = editor.view.domAtPos(to);
  candidates.push(
    getElementFromDomNode(startDom.node),
    getElementFromDomNode(endDom.node),
  );

  for (const candidate of candidates) {
    const anchor = candidate?.closest("a[href]");

    if (anchor instanceof HTMLAnchorElement && container.contains(anchor)) {
      return anchor;
    }
  }

  return null;
}

function SelectionMenuButton({
  label,
  icon,
  active = false,
  disabled = false,
  onClick,
}: {
  label: string;
  icon: ReactNode;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const button = (
    <button
      type="button"
      data-testid={`selection-menu-action-${toTestIdSegment(label)}`}
      className={`inline-flex size-9 items-center justify-center rounded-xl border text-slate-600 dark:text-slate-400 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 dark:focus-visible:ring-slate-600 ${
        active
          ? "border-transparent bg-[#E8E3DB] text-black dark:bg-slate-700 dark:text-slate-100"
          : "border-transparent hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-slate-100"
      } disabled:cursor-not-allowed disabled:opacity-40`}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={active}
    >
      {icon}
    </button>
  );

  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent data-testid="selection-menu-action-tooltip">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

export function EditorContextMenu({
  editor,
  backend,
  resolveLinkUrl,
  pendingChangeIds,
  getSelectedChangeIds,
  onAcceptChanges,
  onRejectChanges,
  onAddComment,
  onSuggestDeletion,
  onSuggestReplacement,
  onSuggestInsertion,
  children,
}: EditorContextMenuProps) {
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const [selectionActionPosition, setSelectionActionPosition] =
    useState<SelectionActionPosition | null>(null);
  const [linkPopoverState, setLinkPopoverState] =
    useState<LinkPopoverState | null>(null);
  const [linkDraft, setLinkDraft] = useState("");
  // Keep the selection menu mounted through its exit animation. `renderedSelectionMenu`
  // retains the last position while closing so the popover can animate out.
  const selectionMenuVisible = Boolean(
    selectionActionPosition && !linkPopoverState,
  );
  const [renderedSelectionMenu, setRenderedSelectionMenu] =
    useState<SelectionActionPosition | null>(null);
  useEffect(() => {
    if (selectionMenuVisible && selectionActionPosition) {
      setRenderedSelectionMenu(selectionActionPosition);
      return;
    }
    if (!selectionMenuVisible && renderedSelectionMenu) {
      const timeout = setTimeout(() => setRenderedSelectionMenu(null), 150);
      return () => clearTimeout(timeout);
    }
  }, [selectionMenuVisible, selectionActionPosition, renderedSelectionMenu]);
  const menuRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const linkPopoverRef = useRef<HTMLDivElement>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const shortcutLabel = getAddCommentShortcutLabel(getNavigatorPlatform());
  const selectionMenuState = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) => ({
      isBoldActive: currentEditor?.isActive("bold") ?? false,
      isItalicActive: currentEditor?.isActive("italic") ?? false,
      isCodeActive: currentEditor?.isActive("code") ?? false,
      isBulletListActive: currentEditor?.isActive("bulletList") ?? false,
      isOrderedListActive: currentEditor?.isActive("orderedList") ?? false,
      isBlockquoteActive: currentEditor?.isActive("blockquote") ?? false,
      isLinkActive: currentEditor?.isActive("link") ?? false,
      canToggleBold:
        currentEditor?.can().chain().focus().toggleBold().run() ?? false,
      canToggleItalic:
        currentEditor?.can().chain().focus().toggleItalic().run() ?? false,
      canToggleCode:
        currentEditor?.can().chain().focus().toggleCode().run() ?? false,
      canToggleBulletList:
        currentEditor?.can().chain().focus().toggleBulletList().run() ?? false,
      canToggleOrderedList:
        currentEditor?.can().chain().focus().toggleOrderedList().run() ?? false,
      canToggleBlockquote:
        currentEditor?.can().chain().focus().toggleBlockquote().run() ?? false,
    }),
  }) ?? {
    isBoldActive: false,
    isItalicActive: false,
    isCodeActive: false,
    isBulletListActive: false,
    isOrderedListActive: false,
    isBlockquoteActive: false,
    isLinkActive: false,
    canToggleBold: false,
    canToggleItalic: false,
    canToggleCode: false,
    canToggleBulletList: false,
    canToggleOrderedList: false,
    canToggleBlockquote: false,
  };

  const close = useCallback(() => {
    setPosition(null);
  }, []);

  const closeLinkPopover = useCallback(() => {
    setLinkPopoverState(null);
  }, []);

  const getSelectedChangeIdsRef = useRef(getSelectedChangeIds);
  getSelectedChangeIdsRef.current = getSelectedChangeIds;

  const updateSelectionActionPosition = useCallback(() => {
    if (
      !editor?.isFocused ||
      (editor.state.selection.empty && !onSuggestInsertion)
    ) {
      setSelectionActionPosition(null);
      return;
    }

    const container = containerRef.current;
    if (!container) {
      setSelectionActionPosition(null);
      return;
    }

    const range = getContainedSelectionRange(container);

    if (!range) {
      setSelectionActionPosition(null);
      return;
    }

    const boundingRect = range.getBoundingClientRect();
    if (boundingRect.width === 0 && boundingRect.height === 0) {
      setSelectionActionPosition(null);
      return;
    }

    const nextLeft = boundingRect.left + boundingRect.width / 2;
    const nextTop = boundingRect.top - 14;
    const changeIds = getSelectedChangeIdsRef.current?.(editor) ?? [];

    setSelectionActionPosition((current) =>
      current &&
      current.left === nextLeft &&
      current.top === nextTop &&
      current.changeIds.length === changeIds.length &&
      current.changeIds.every((id, index) => id === changeIds[index])
        ? current
        : { left: nextLeft, top: nextTop, changeIds },
    );
  }, [editor, onSuggestInsertion]);

  useEffect(() => {
    void pendingChangeIds;
    if (editor?.isFocused && !editor.state.selection.empty) {
      updateSelectionActionPosition();
    }
  }, [editor, pendingChangeIds, updateSelectionActionPosition]);

  useLayoutEffect(() => {
    if (!position || !menuRef.current) return;
    if (position.keyboard)
      menuRef.current
        .querySelector<HTMLButtonElement>("button:not(:disabled)")
        ?.focus({ preventScroll: true });
    const rect = menuRef.current.getBoundingClientRect();
    const left = Math.max(
      8,
      Math.min(position.x, window.innerWidth - rect.width - 8),
    );
    const top = Math.max(
      8,
      Math.min(position.y, window.innerHeight - rect.height - 8),
    );
    menuRef.current.style.left = `${left}px`;
    menuRef.current.style.top = `${top}px`;
  }, [position]);

  const updateLinkPopover = useCallback(() => {
    setLinkPopoverState((current) => {
      if (!current?.existingLink) return current;
      if (!editor || !containerRef.current || !editor.isActive("link")) {
        return null;
      }

      const anchor = findActiveLinkAnchor(editor, containerRef.current);

      if (!anchor) {
        return null;
      }

      const rect = anchor.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        return null;
      }

      const rawHref =
        (editor.getAttributes("link").dataMarkdownSrc as string | null) ||
        anchor.getAttribute("data-markdown-src") ||
        anchor.getAttribute("href") ||
        "";
      const href = resolveEditableLinkTarget(
        rawHref,
        backend,
        resolveLinkUrl,
        (editor.getAttributes("link").href as string | null) || anchor.href,
      );
      const next = {
        ...current,
        href,
        rawHref,
        left: rect.left + rect.width / 2,
        top: rect.top - 12,
      };

      return next.href === current.href &&
        next.rawHref === current.rawHref &&
        next.left === current.left &&
        next.top === current.top
        ? current
        : next;
    });
  }, [backend, editor, resolveLinkUrl]);

  const openExistingLinkPopover = useCallback(
    (anchor: HTMLAnchorElement, focusInput = false) => {
      if (!editor) return;

      const firstChild = anchor.firstChild;
      if (firstChild) {
        try {
          const position = editor.view.posAtDOM(firstChild, 0);
          editor.commands.setTextSelection(
            anchor.textContent ? position + 1 : position,
          );
        } catch {
          // Fall back to the current editor selection if the DOM mapping changed.
        }
      }

      const rect = anchor.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      const linkAttrs = editor.isActive("link")
        ? editor.getAttributes("link")
        : {};
      const rawHref =
        (linkAttrs.dataMarkdownSrc as string | null) ||
        anchor.getAttribute("data-markdown-src") ||
        anchor.getAttribute("href") ||
        "";
      const href = resolveEditableLinkTarget(
        rawHref,
        backend,
        resolveLinkUrl,
        (linkAttrs.href as string | null) || anchor.href,
      );

      setLinkDraft(rawHref);
      setLinkPopoverState({
        href,
        rawHref,
        left: rect.left + rect.width / 2,
        top: rect.top - 12,
        existingLink: true,
        insertAtCaret: false,
        focusInput,
      });
    },
    [backend, editor, resolveLinkUrl],
  );

  const openLinkPopover = useCallback(
    (focusExisting = false) => {
      if (!editor || !containerRef.current) return;

      // An arrow key can collapse the browser selection before ProseMirror
      // has processed selectionchange. Insert at that caret, never over the
      // text that was selected a moment ago.
      const selection = window.getSelection();
      if (
        focusExisting &&
        selection?.isCollapsed &&
        selection.anchorNode &&
        editor.view.dom.contains(selection.anchorNode)
      ) {
        const pos = editor.view.posAtDOM(
          selection.anchorNode,
          selection.anchorOffset,
        );
        if (
          pos >= 0 &&
          (!editor.state.selection.empty || editor.state.selection.from !== pos)
        )
          editor.commands.setTextSelection(pos);
      }
      const anchor = findActiveLinkAnchor(editor, containerRef.current);

      if (anchor) {
        openExistingLinkPopover(anchor, focusExisting);
        return;
      }

      const { empty, from } = editor.state.selection;
      const range = getContainedSelectionRange(containerRef.current);
      if (!range && !empty && !focusExisting) return;
      const rect =
        range?.getBoundingClientRect() ?? editor.view.coordsAtPos(from);

      const rawHref =
        (editor.getAttributes("link").dataMarkdownSrc as string | null) || "";

      setLinkDraft(rawHref);
      setLinkPopoverState({
        href: resolveEditableLinkTarget(
          rawHref,
          backend,
          resolveLinkUrl,
          rawHref || "https://",
        ),
        rawHref,
        left: (rect.left + rect.right) / 2,
        top: rect.top - 12,
        existingLink: false,
        insertAtCaret: empty,
        focusInput: true,
      });
    },
    [backend, editor, openExistingLinkPopover, resolveLinkUrl],
  );

  const applyLink = useCallback(
    (nextValue: string) => {
      if (!editor) return;

      const nextHref = nextValue.trim();

      if (!nextHref) {
        editor.chain().focus().unsetLink().run();
        setLinkPopoverState(null);
        return;
      }

      const attrs = {
        href: resolveEditableLinkTarget(nextHref, backend, resolveLinkUrl),
        dataMarkdownSrc: nextHref,
      };
      const chain = editor.chain().focus();
      if (linkPopoverState?.insertAtCaret) {
        chain
          .insertContent({
            type: "text",
            text: nextHref,
            marks: [{ type: "link", attrs }],
          })
          .run();
        setLinkPopoverState(null);
      } else {
        chain.extendMarkRange("link").setMark("link", attrs).run();
        setLinkPopoverState(null);
      }
    },
    [backend, editor, linkPopoverState?.insertAtCaret, resolveLinkUrl],
  );

  useEffect(() => {
    if (!position && !linkPopoverState) return;

    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;

      if (menuRef.current && !menuRef.current.contains(target)) {
        close();
      }

      if (
        linkPopoverRef.current &&
        !linkPopoverRef.current.contains(target) &&
        containerRef.current &&
        !containerRef.current.contains(target)
      ) {
        applyLink(linkDraft);
        closeLinkPopover();
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (position?.keyboard) editor?.commands.focus();
        close();
      }
      if (event.key === "Escape") closeLinkPopover();
    };

    document.addEventListener("mousedown", handleMouseDown, true);
    document.addEventListener("keydown", handleEscape);

    return () => {
      document.removeEventListener("mousedown", handleMouseDown, true);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [
    editor,
    applyLink,
    close,
    closeLinkPopover,
    linkDraft,
    linkPopoverState,
    position,
  ]);

  useEffect(() => {
    if (!editor) return;

    const schedulePositionUpdate = () => {
      requestAnimationFrame(() => {
        updateSelectionActionPosition();
        updateLinkPopover();
      });
    };

    const clearSelectionAction = () => {
      setSelectionActionPosition(null);
    };

    const handleSelectionChange = () => {
      schedulePositionUpdate();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !editor.isFocused)
        return;
      const apple = isApplePlatform(getNavigatorPlatform());
      if (
        editor.isEditable &&
        event.code === "KeyK" &&
        !event.altKey &&
        !event.shiftKey &&
        event.metaKey === apple &&
        event.ctrlKey !== apple &&
        editor.state.selection.$from.parent.type.allowsMarkType(
          editor.schema.marks.link,
        )
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        openLinkPopover(true);
        return;
      }
      if (
        !onAddComment ||
        editor.state.selection.empty ||
        !matchesAddCommentShortcut(event, getNavigatorPlatform())
      ) {
        return;
      }

      event.preventDefault();
      event.stopImmediatePropagation();
      onAddComment();
      clearSelectionAction();
    };

    editor.on("selectionUpdate", schedulePositionUpdate);
    editor.on("update", schedulePositionUpdate);
    editor.on("focus", schedulePositionUpdate);
    editor.on("blur", clearSelectionAction);
    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", schedulePositionUpdate);
    window.addEventListener("scroll", schedulePositionUpdate, true);

    schedulePositionUpdate();

    return () => {
      editor.off("selectionUpdate", schedulePositionUpdate);
      editor.off("update", schedulePositionUpdate);
      editor.off("focus", schedulePositionUpdate);
      editor.off("blur", clearSelectionAction);
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", schedulePositionUpdate);
      window.removeEventListener("scroll", schedulePositionUpdate, true);
    };
  }, [
    editor,
    onAddComment,
    openLinkPopover,
    updateLinkPopover,
    updateSelectionActionPosition,
  ]);

  useEffect(() => {
    if (!linkPopoverState?.focusInput || !linkInputRef.current) {
      return;
    }

    requestAnimationFrame(() => {
      linkInputRef.current?.focus();
      linkInputRef.current?.select();
      setLinkPopoverState(
        (current) => current && { ...current, focusInput: false },
      );
    });
  }, [linkPopoverState?.focusInput]);

  const handlePasteText = useCallback(async () => {
    if (!editor) return;

    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        editor.chain().focus().insertContent(text).run();
      }
    } finally {
      close();
    }
  }, [close, editor]);

  const handlePasteMarkdown = useCallback(async () => {
    if (!editor) return;

    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        editor
          .chain()
          .focus()
          .insertContent(
            toHtml(text, {
              resolveFileUrl: (path) => backend.resolveFileUrl(path),
              resolveLinkUrl,
            }),
          )
          .run();
      }
    } finally {
      close();
    }
  }, [backend, close, editor, resolveLinkUrl]);

  return (
    <div
      ref={containerRef}
      className="relative"
      onMouseDownCapture={(event) => {
        if (!editor || !containerRef.current) return;

        const target = event.target as Node;
        const candidate = getElementFromDomNode(target);
        const anchor = candidate?.closest("a[href]");

        if (
          !(anchor instanceof HTMLAnchorElement) ||
          !containerRef.current.contains(anchor)
        ) {
          return;
        }

        event.preventDefault();
        openExistingLinkPopover(anchor);
      }}
      onKeyDownCapture={(event) => {
        if (
          !editor ||
          event.target !== editor.view.dom ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.altKey ||
          !event.shiftKey
        )
          return;
        const apple = isApplePlatform();
        const primary = event.metaKey === apple && event.ctrlKey !== apple;
        if (
          !(
            primary &&
            (event.code === "Backslash" || (!apple && event.code === "KeyX"))
          ) &&
          !(event.code === "F10" && !event.ctrlKey && !event.metaKey)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const { left, bottom } = editor.view.coordsAtPos(
          editor.state.selection.from,
        );
        const ids = getSelectedChangeIds?.(editor) ?? [];
        const empty = editor.state.selection.empty;
        const changeIds = resolveContextMenuChangeIds({
          clickedChangeId: null,
          selectedChangeIds: empty ? [] : ids,
          caretChangeIds: empty ? ids : [],
          pendingIds: pendingChangeIds,
        });
        setPosition({ x: left, y: bottom, changeIds, keyboard: true });
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const clickedChangeId = findChangeIdFromElement(
          event.target as Node,
          containerRef.current,
        );
        const hasDomSelection = Boolean(
          containerRef.current &&
            getContainedSelectionRange(containerRef.current),
        );
        const hasSelection = Boolean(
          editor && (!editor.state.selection.empty || hasDomSelection),
        );
        const selectedChangeIds =
          editor && hasSelection ? (getSelectedChangeIds?.(editor) ?? []) : [];
        const caretChangeIds =
          editor && !hasSelection ? (getSelectedChangeIds?.(editor) ?? []) : [];
        const changeIds = resolveContextMenuChangeIds({
          clickedChangeId,
          selectedChangeIds,
          caretChangeIds,
          pendingIds: pendingChangeIds,
        });
        setPosition({ x: event.clientX, y: event.clientY, changeIds });
      }}
    >
      {children}
      {renderedSelectionMenu
        ? createPortal(
            <div
              className="editor-selection-positioner z-[210]"
              style={
                {
                  "--editor-popup-left": `${renderedSelectionMenu.left}px`,
                  "--editor-popup-top": `${renderedSelectionMenu.top}px`,
                } as CSSProperties
              }
            >
              <div
                data-testid="selection-menu"
                data-state={selectionMenuVisible ? "open" : "closed"}
                className="editor-selection-menu w-max max-w-[calc(100vw-2rem)] origin-bottom rounded-2xl border border-slate-200/90 dark:border-slate-700/90 bg-white/95 dark:bg-slate-800/95 p-2 shadow-[0_18px_48px_rgba(15,23,42,0.16)] dark:shadow-[0_18px_48px_rgba(0,0,0,0.4)] backdrop-blur-xl duration-150 ease-out data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-85 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-85"
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
              >
                <div className="flex flex-wrap items-center gap-1">
                  <SelectionMenuButton
                    label="Bold"
                    icon={<Bold className="size-4" />}
                    active={selectionMenuState.isBoldActive}
                    disabled={!selectionMenuState.canToggleBold}
                    onClick={() => editor?.chain().focus().toggleBold().run()}
                  />
                  <SelectionMenuButton
                    label="Italic"
                    icon={<Italic className="size-4" />}
                    active={selectionMenuState.isItalicActive}
                    disabled={!selectionMenuState.canToggleItalic}
                    onClick={() => editor?.chain().focus().toggleItalic().run()}
                  />
                  <SelectionMenuButton
                    label="Inline code"
                    icon={<Code2 className="size-4" />}
                    active={selectionMenuState.isCodeActive}
                    disabled={!selectionMenuState.canToggleCode}
                    onClick={() => editor?.chain().focus().toggleCode().run()}
                  />
                  <SelectionMenuButton
                    label="Blockquote"
                    icon={<Quote className="size-4" />}
                    active={selectionMenuState.isBlockquoteActive}
                    disabled={!selectionMenuState.canToggleBlockquote}
                    onClick={() =>
                      editor?.chain().focus().toggleBlockquote().run()
                    }
                  />
                  <SelectionMenuButton
                    label="Bulleted list"
                    icon={<List className="size-4" />}
                    active={selectionMenuState.isBulletListActive}
                    disabled={!selectionMenuState.canToggleBulletList}
                    onClick={() =>
                      editor?.chain().focus().toggleBulletList().run()
                    }
                  />
                  <SelectionMenuButton
                    label="Numbered list"
                    icon={<ListOrdered className="size-4" />}
                    active={selectionMenuState.isOrderedListActive}
                    disabled={!selectionMenuState.canToggleOrderedList}
                    onClick={() =>
                      editor?.chain().focus().toggleOrderedList().run()
                    }
                  />
                  <SelectionMenuButton
                    label="Link"
                    icon={<Link2 className="size-4" />}
                    active={selectionMenuState.isLinkActive}
                    onClick={() => openLinkPopover()}
                  />
                </div>
                {renderedSelectionMenu.changeIds.length > 0 &&
                onAcceptChanges &&
                onRejectChanges ? (
                  <div className="mt-1 grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      data-testid="selection-menu-action-accept-suggestion"
                      className="inline-flex items-center justify-center gap-2 rounded-xl px-3 py-2 text-sm font-medium text-emerald-700 dark:text-emerald-300 transition hover:bg-emerald-50 dark:hover:bg-emerald-950/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
                      onMouseDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                      }}
                      onClick={() => {
                        onAcceptChanges(renderedSelectionMenu.changeIds);
                        setSelectionActionPosition(null);
                      }}
                    >
                      <Check className="size-4" />
                      <span>
                        {renderedSelectionMenu.changeIds.length === 1
                          ? "Accept"
                          : `Accept ${renderedSelectionMenu.changeIds.length}`}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid="selection-menu-action-reject-suggestion"
                      className="inline-flex items-center justify-center gap-2 rounded-xl px-3 py-2 text-sm font-medium text-rose-700 dark:text-rose-300 transition hover:bg-rose-50 dark:hover:bg-rose-950/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
                      onMouseDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                      }}
                      onClick={() => {
                        onRejectChanges(renderedSelectionMenu.changeIds);
                        setSelectionActionPosition(null);
                      }}
                    >
                      <X className="size-4" />
                      <span>
                        {renderedSelectionMenu.changeIds.length === 1
                          ? "Reject"
                          : `Reject ${renderedSelectionMenu.changeIds.length}`}
                      </span>
                    </button>
                  </div>
                ) : null}
                <button
                  type="button"
                  data-testid="selection-menu-action-comment"
                  className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-[#E8E3DB] px-3 py-2 text-left text-sm font-bold text-black shadow-[inset_0_1px_0_rgba(255,251,245,0.72)] transition hover:bg-[#ded8ce] focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 dark:bg-slate-700 dark:text-slate-100 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] dark:hover:bg-slate-600 dark:focus-visible:ring-slate-600 disabled:cursor-not-allowed disabled:opacity-40"
                  disabled={!onAddComment || editor?.state.selection.empty}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={() => {
                    onAddComment?.();
                    setSelectionActionPosition(null);
                  }}
                >
                  <span className="inline-flex items-center gap-2">
                    <MessageSquarePlus className="size-4.5" />
                    <span>Comment</span>
                  </span>
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
      {linkPopoverState
        ? createPortal(
            <div
              ref={linkPopoverRef}
              data-testid="link-popover"
              className="editor-link-popup fixed z-[220] flex items-center rounded-[18px] border border-slate-200/90 dark:border-slate-700/90 bg-white/95 dark:bg-slate-800/95 px-3 py-2 shadow-[0_18px_48px_rgba(15,23,42,0.16)] dark:shadow-[0_18px_48px_rgba(0,0,0,0.4)] backdrop-blur-xl"
              style={
                {
                  "--editor-popup-left": `${linkPopoverState.left}px`,
                  "--editor-popup-top": `${linkPopoverState.top}px`,
                } as CSSProperties
              }
              onMouseDown={(event) => {
                event.stopPropagation();
              }}
            >
              <Input
                ref={linkInputRef}
                value={linkDraft}
                onChange={(event) => setLinkDraft(event.target.value)}
                onBlur={(event) => {
                  const nextFocused = event.relatedTarget as Node | null;

                  if (
                    nextFocused &&
                    linkPopoverRef.current?.contains(nextFocused)
                  ) {
                    return;
                  }

                  applyLink(linkDraft);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    applyLink(linkDraft);
                    editor?.commands.focus();
                  }

                  if (event.key === "Escape") {
                    event.preventDefault();
                    closeLinkPopover();
                    editor?.commands.focus();
                  }
                }}
                className="editor-link-input h-10 w-[22rem] border-0 bg-transparent px-2 text-[17px] text-slate-900 dark:text-slate-100 outline-none placeholder:text-slate-400 dark:placeholder:text-slate-500"
                placeholder="https://example.com"
                aria-label="Link URL"
                data-testid="link-url-input"
              />
              <div
                className="mx-2 h-8 w-px bg-slate-200 dark:bg-slate-700"
                aria-hidden="true"
              />
              <Button
                variant="ghost"
                type="button"
                className="inline-flex size-9 items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 transition hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 dark:focus-visible:ring-slate-600"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  applyLink(linkDraft);
                  const target =
                    resolveEditableLinkTarget(
                      linkDraft.trim(),
                      backend,
                      resolveLinkUrl,
                    ) || linkPopoverState.href;

                  if (target) {
                    window.open(target, "_blank", "noopener,noreferrer");
                  }
                }}
                aria-label="Open link in new tab"
                data-testid="link-action-open"
                title="Open link in new tab"
              >
                <ExternalLink className="size-5" />
              </Button>
              <Button
                variant="ghost"
                type="button"
                className="inline-flex size-9 items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 transition hover:bg-rose-50 dark:hover:bg-rose-900/40 hover:text-rose-600 dark:hover:text-rose-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 dark:focus-visible:ring-rose-800"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  editor?.chain().focus().unsetLink().run();
                  closeLinkPopover();
                }}
                aria-label="Delete link"
                data-testid="link-action-delete"
                title="Delete link"
              >
                <Trash2 className="size-5" />
              </Button>
            </div>,
            document.body,
          )
        : null}
      {position ? (
        <div
          ref={menuRef}
          data-testid="editor-context-menu"
          className="fixed z-[200] min-w-44 rounded-2xl border border-slate-200/90 dark:border-slate-700/90 bg-white/95 dark:bg-slate-800/95 p-1.5 shadow-[0_18px_48px_rgba(15,23,42,0.16)] dark:shadow-[0_18px_48px_rgba(0,0,0,0.4)] backdrop-blur-xl"
          style={{ left: position.x, top: position.y }}
        >
          {position.changeIds.length > 0 &&
          onAcceptChanges &&
          onRejectChanges ? (
            <>
              <button
                type="button"
                data-testid="editor-context-menu-action-accept-suggestion"
                className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-medium text-emerald-700 dark:text-emerald-300 transition hover:bg-emerald-50 dark:hover:bg-emerald-950/60"
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={() => {
                  onAcceptChanges(position.changeIds);
                  close();
                }}
              >
                <Check className="size-4 shrink-0" />
                <span>
                  {position.changeIds.length === 1
                    ? "Accept change"
                    : `Accept ${position.changeIds.length} changes`}
                </span>
              </button>
              <button
                type="button"
                data-testid="editor-context-menu-action-reject-suggestion"
                className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-medium text-rose-700 dark:text-rose-300 transition hover:bg-rose-50 dark:hover:bg-rose-950/60"
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={() => {
                  onRejectChanges(position.changeIds);
                  close();
                }}
              >
                <X className="size-4 shrink-0" />
                <span>
                  {position.changeIds.length === 1
                    ? "Reject change"
                    : `Reject ${position.changeIds.length} changes`}
                </span>
              </button>
              <div
                className="my-1 h-px bg-slate-100 dark:bg-slate-700"
                aria-hidden="true"
              />
            </>
          ) : null}
          <button
            type="button"
            data-testid="editor-context-menu-action-add-comment"
            className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!editor || editor.state.selection.empty}
            onClick={() => {
              onAddComment?.();
              close();
            }}
          >
            <span>Add comment</span>
            <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
              {shortcutLabel}
            </span>
          </button>
          <button
            type="button"
            data-testid="editor-context-menu-action-suggest-insertion"
            className="block w-full rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!editor || !onSuggestInsertion}
            onClick={() => {
              onSuggestInsertion?.();
              close();
            }}
          >
            Suggest insertion
          </button>
          <button
            type="button"
            data-testid="editor-context-menu-action-suggest-deletion"
            className="block w-full rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!editor || editor.state.selection.empty}
            onClick={() => {
              onSuggestDeletion?.();
              close();
            }}
          >
            Suggest deletion
          </button>
          <button
            type="button"
            data-testid="editor-context-menu-action-suggest-replacement"
            className="block w-full rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!editor || editor.state.selection.empty}
            onClick={() => {
              onSuggestReplacement?.();
              close();
            }}
          >
            Suggest replacement
          </button>
          <button
            type="button"
            data-testid="editor-context-menu-action-paste"
            className="block w-full rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700"
            onClick={() => void handlePasteText()}
          >
            Paste
          </button>
          <button
            type="button"
            data-testid="editor-context-menu-action-paste-markdown"
            className="block w-full rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700"
            onClick={() => void handlePasteMarkdown()}
          >
            Paste Markdown
          </button>
        </div>
      ) : null}
    </div>
  );
}
