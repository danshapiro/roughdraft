import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "./components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "./components/ui/dialog";
import { Textarea } from "./components/ui/textarea";

interface MobileCommentDialogProps {
  id: string;
  value: string;
  onFocus: () => void;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
}

export function MobileCommentDialog({
  id,
  value,
  onFocus,
  onChange,
  onSave,
  onCancel,
}: MobileCommentDialogProps) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [saving, setSaving] = useState(false);
  const [viewport, setViewport] = useState({
    top: 0,
    height: window.innerHeight,
  });

  // Mobile keyboards can shrink and pan the visible area without resizing the page.
  useLayoutEffect(() => {
    const visible = window.visualViewport;
    if (!visible) return;
    const update = () =>
      setViewport({ top: visible.offsetTop, height: visible.height });
    update();
    visible.addEventListener("resize", update);
    visible.addEventListener("scroll", update);
    return () => {
      visible.removeEventListener("resize", update);
      visible.removeEventListener("scroll", update);
    };
  }, []);

  function save() {
    if (!value.trim() || saving) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) onSave();
    else setSaving(true);
  }

  return (
    <Dialog
      open={!saving}
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !saving) onCancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open && saving) onSave();
      }}
    >
      <DialogContent
        data-comment-thread-container="true"
        showCloseButton={false}
        initialFocus={input}
        finalFocus={false}
        className="mobile-comment-dialog gap-3 rounded-xl p-4"
        style={{
          top: viewport.top + viewport.height / 2,
          maxHeight: viewport.height - 16,
        }}
      >
        <DialogTitle className={viewport.height < 250 ? "sr-only" : undefined}>
          Add comment
        </DialogTitle>
        <Textarea
          ref={input}
          aria-label="Comment"
          data-testid={`comment-rail-${id}-editor`}
          placeholder="Add your comment"
          value={value}
          rows={3}
          className="min-h-11 text-base md:text-base"
          style={{
            maxHeight: Math.max(
              44,
              viewport.height - (viewport.height < 250 ? 108 : 152),
            ),
          }}
          onFocus={onFocus}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              (event.ctrlKey || event.metaKey) &&
              event.key === "Enter" &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              event.stopPropagation();
              save();
            }
          }}
        />
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            className="h-11 px-4 text-base"
            data-testid={`comment-rail-${id}-action-cancel`}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            className="h-11 px-5 text-base"
            data-testid={`comment-rail-${id}-action-save`}
            disabled={!value.trim()}
            onClick={save}
          >
            Save
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
