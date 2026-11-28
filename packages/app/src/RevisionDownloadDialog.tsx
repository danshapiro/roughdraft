import { useEffect, useRef, useState } from "react";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "./components/ui/dialog";

export function RevisionDownloadDialog({
  open,
  onOpenChange,
  filePath,
  onAccepted,
  onDisk,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  filePath: string | null;
  onAccepted(): void;
  onDisk(signal: AbortSignal): Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const operation = useRef<AbortController | null>(null);
  useEffect(() => {
    if (open) setError("");
    else {
      operation.current?.abort();
      operation.current = null;
      setPending(false);
    }
  }, [open]);
  useEffect(() => () => operation.current?.abort(), []);

  async function download(kind: "accepted" | "disk") {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setPending(true);
    setError("");
    try {
      if (kind === "accepted") onAccepted();
      else await onDisk(controller.signal);
      if (controller.signal.aborted) return;
      console.info(
        JSON.stringify({
          severity: "info",
          component: "revision-download",
          event: "download.started",
          kind,
        }),
      );
      onOpenChange(false);
    } catch (caught) {
      if (controller.signal.aborted) return;
      const message = caught instanceof Error ? caught.message : String(caught);
      console.error(
        JSON.stringify({
          severity: "error",
          component: "revision-download",
          event: "download.failed",
          kind,
          message,
        }),
      );
      setError(message);
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setPending(false);
      }
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) operation.current?.abort();
        onOpenChange(next);
      }}
    >
      <DialogContent
        data-testid="revision-download-dialog"
        showCloseButton={false}
      >
        <DialogTitle>Download Markdown</DialogTitle>
        <DialogDescription>
          Choose the version to download. Your current preview does not change
          these choices.
        </DialogDescription>
        <div className="grid gap-3">
          <Button
            className="min-h-11 h-auto justify-start whitespace-normal px-4 py-3 text-left"
            data-testid="revision-download-accepted"
            disabled={pending}
            onClick={() => void download("accepted")}
          >
            Download with all revisions accepted
          </Button>
          <p className="text-sm text-muted-foreground">
            Includes every proposed change and pending suggestion, without
            comments or review markup.
          </p>
          <Button
            className="min-h-11 h-auto justify-start whitespace-normal px-4 py-3 text-left"
            variant="outline"
            data-testid="revision-download-disk"
            disabled={pending || !filePath}
            onClick={() => void download("disk")}
          >
            Download the file as it exists on disk
          </Button>
          <p className="break-all text-sm text-muted-foreground">
            {filePath ?? "No file is selected for this review"}
          </p>
        </div>
        {pending && <p role="status">Preparing download…</p>}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button
            className="min-h-11"
            variant="outline"
            onClick={() => {
              operation.current?.abort();
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
