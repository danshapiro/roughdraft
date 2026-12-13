import { useEffect, useId, useRef, useState } from "react";
import { joinPath } from "./app-navigation";
import { browserPath } from "./browser-base-path";
import type { ComparisonReviewData } from "./comparison-types";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "./components/ui/dialog";
import { Input } from "./components/ui/input";

function absolutePath(value: string) {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value);
}

export function NewDocumentDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onCreated(review: ComparisonReviewData): void;
}) {
  const [filename, setFilename] = useState("");
  const [folder, setFolder] = useState<string | null>(null);
  const [initializing, setInitializing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [composing, setComposing] = useState(false);
  const pending = useRef(false);
  const alive = useRef(true);
  const inputId = useId();
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setInitializing(true);
    setError("");
    void fetch(browserPath("/api/status"), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok)
          throw new Error(
            "Choose an absolute file path; the default folder could not be loaded.",
          );
        const status = await response.json();
        if (!controller.signal.aborted)
          setFolder(status.projectDir ?? status.serverRoot ?? null);
      })
      .catch((caught) => {
        if (!controller.signal.aborted)
          setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!controller.signal.aborted) setInitializing(false);
      });
    return () => controller.abort();
  }, [open]);

  const name = filename.trim();
  const hasFilename = /[^\\/]\.md$/i.test(name);
  const targetPath =
    name &&
    (absolutePath(name) ? name : folder ? joinPath(folder, name) : null);
  const ready = Boolean(hasFilename && targetPath && !composing);
  async function create() {
    if (!ready || !targetPath || pending.current) return;
    pending.current = true;
    setCreating(true);
    setError("");
    try {
      const response = await fetch(browserPath("/api/comparisons/document"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetPath,
          create: true,
          autosave: targetPath,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.error ?? "The document could not be created.");
      if (!alive.current) return;
      console.info(
        JSON.stringify({
          severity: "info",
          component: "new-document",
          event: "document.created",
          id: result.id,
          targetPath,
        }),
      );
      onCreated(result);
      onOpenChange(false);
    } catch (caught) {
      if (!alive.current) return;
      const message = caught instanceof Error ? caught.message : String(caught);
      console.error(
        JSON.stringify({
          severity: "error",
          component: "new-document",
          event: "document.create_failed",
          targetPath,
          message,
        }),
      );
      setError(message);
    } finally {
      pending.current = false;
      if (alive.current) setCreating(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending.current) onOpenChange(next);
      }}
    >
      <DialogContent data-testid="new-document-dialog" showCloseButton={false}>
        <DialogTitle>New document</DialogTitle>
        <DialogDescription>
          Choose a Markdown file name before opening the editor. Create makes an
          empty file, and your edits save there automatically.
        </DialogDescription>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <label htmlFor={inputId} className="grid gap-2 text-sm font-medium">
            File name or path
            <Input
              id={inputId}
              data-testid="new-document-filename"
              className="min-h-11 text-base"
              value={filename}
              placeholder="notes.md"
              autoComplete="off"
              required
              disabled={creating}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onChange={(event) => {
                setFilename(event.target.value);
                setError("");
              }}
            />
          </label>
          <p className="break-all text-sm text-muted-foreground">
            {folder
              ? `Folder: ${folder}. You can also enter an absolute path.`
              : initializing
                ? "Finding the default folder…"
                : "Enter an absolute path to the new Markdown file."}
          </p>
          {name && !hasFilename && (
            <p className="text-sm">Include a file name ending in .md.</p>
          )}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {creating && <p role="status">Creating document…</p>}
          <DialogFooter>
            <Button
              className="min-h-11"
              type="button"
              variant="outline"
              disabled={creating}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              className="min-h-11"
              type="submit"
              data-testid="new-document-create"
              disabled={creating || !ready}
            >
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function NewDocumentButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        className="min-h-11"
        variant="outline"
        data-testid="new-document"
        onClick={() => setOpen(true)}
      >
        New document
      </Button>
      <NewDocumentDialog
        open={open}
        onOpenChange={setOpen}
        onCreated={(review) => {
          const url = new URL(window.location.href);
          url.search = new URLSearchParams({
            comparison: review.id,
          }).toString();
          window.location.assign(url.href);
        }}
      />
    </>
  );
}

export function RetiredSessionNotice() {
  return (
    <main
      className="mx-auto grid min-h-screen max-w-xl content-center gap-5 p-6 text-base"
      data-testid="retired-session-notice"
    >
      <h1 className="text-2xl font-semibold">Open a Markdown file</h1>
      <p>
        This older document link is no longer supported. Open the original
        Markdown file in Roughdraft, or create a new document.
      </p>
      <NewDocumentButton />
      <a
        className="flex min-h-11 items-center underline"
        href={browserPath("/")}
      >
        Return to Roughdraft
      </a>
    </main>
  );
}
