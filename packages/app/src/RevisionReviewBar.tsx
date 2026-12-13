import { ArrowDown, ArrowUp, Check, X } from "lucide-react";
import type { ComponentProps, KeyboardEvent, Ref } from "react";
import { Button } from "./components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "./components/ui/tooltip";
import { cn } from "./lib/utils";
import { reviewShortcutLabel } from "./review-decisions";

interface RevisionReviewBarProps {
  barRef?: Ref<HTMLDivElement>;
  currentIndex: number;
  total: number;
  canDecide: boolean;
  disabled: boolean;
  onPrevious: () => void;
  onNext: () => void;
  onJumpToCurrent: () => void;
  onAcceptCurrent: () => void;
  onRejectCurrent: () => void;
  onAcceptAll: () => void;
  onRejectAll: () => void;
  onShortcutKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
}

function ReviewBarButton({
  tip,
  children,
  ...props
}: ComponentProps<typeof Button> & { tip: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button type="button" {...props} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

/** Floating Cursor-style bottom review bar for change navigation and decisions. */
export function RevisionReviewBar({
  barRef,
  currentIndex,
  total,
  canDecide,
  disabled,
  onPrevious,
  onNext,
  onJumpToCurrent,
  onAcceptCurrent,
  onRejectCurrent,
  onAcceptAll,
  onRejectAll,
  onShortcutKeyDown,
}: RevisionReviewBarProps) {
  const displayIndex = currentIndex >= 0 ? currentIndex + 1 : 1;

  return (
    <div
      ref={barRef}
      className={cn(
        "revision-review-bar",
        canDecide && "revision-review-bar--can-decide",
      )}
      data-testid="revision-review-bar"
      data-review-bar="true"
      role="toolbar"
      aria-label="Review changes"
      onKeyDown={onShortcutKeyDown}
    >
      <div className="revision-review-bar-nav">
        <ReviewBarButton
          tip="Previous change"
          aria-label="Previous change"
          data-testid="revision-previous-change"
          variant="ghost"
          size="icon"
          onClick={onPrevious}
        >
          <ArrowUp aria-hidden="true" />
        </ReviewBarButton>
        <ReviewBarButton
          tip="Jump to current change"
          aria-label={`Change ${displayIndex} of ${total}`}
          data-testid="revision-change-position"
          variant="ghost"
          size="sm"
          className="revision-review-bar-position tabular-nums font-medium"
          onClick={onJumpToCurrent}
        >
          <span data-testid="revision-current-change">{displayIndex}</span>
          <span aria-hidden="true" className="text-muted-foreground">
            /
          </span>
          <span data-testid="revision-pending">{total}</span>
        </ReviewBarButton>
        <ReviewBarButton
          tip="Next change"
          aria-label="Next change"
          data-testid="revision-next-change"
          variant="ghost"
          size="icon"
          onClick={onNext}
        >
          <ArrowDown aria-hidden="true" />
        </ReviewBarButton>
      </div>
      {canDecide && (
        <>
          <div className="revision-review-bar-divider" aria-hidden="true" />
          <div className="revision-review-bar-current">
            <ReviewBarButton
              tip={`Accept current change (${reviewShortcutLabel("accept")})`}
              data-testid="revision-accept-current"
              size="sm"
              disabled={disabled}
              className="bg-emerald-600 text-white hover:bg-emerald-700 dark:bg-emerald-600 dark:hover:bg-emerald-500"
              onClick={onAcceptCurrent}
            >
              <Check aria-hidden="true" />
              <span>Accept</span>
            </ReviewBarButton>
            <ReviewBarButton
              tip={`Reject current change (${reviewShortcutLabel("reject")})`}
              data-testid="revision-reject-current"
              variant="outline"
              size="sm"
              disabled={disabled}
              className="border-rose-200 text-rose-700 hover:bg-rose-50 dark:border-rose-800/70 dark:text-rose-300 dark:hover:bg-rose-950/60"
              onClick={onRejectCurrent}
            >
              <X aria-hidden="true" />
              <span>Reject</span>
            </ReviewBarButton>
          </div>
          <div className="revision-review-bar-divider" aria-hidden="true" />
          <div className="revision-review-bar-bulk">
            <ReviewBarButton
              tip={`Accept all ${total} pending changes`}
              data-testid="revision-accept-all"
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={onAcceptAll}
            >
              Accept all
            </ReviewBarButton>
            <ReviewBarButton
              tip={`Reject all ${total} pending changes`}
              data-testid="revision-reject-all"
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={onRejectAll}
            >
              Reject all
            </ReviewBarButton>
          </div>
        </>
      )}
    </div>
  );
}
