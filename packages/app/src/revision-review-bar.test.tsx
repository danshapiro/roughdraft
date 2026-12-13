import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "./components/ui/tooltip";
import { RevisionReviewBar } from "./RevisionReviewBar";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function byId(id: string) {
  return document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

async function renderBar(
  overrides: Partial<ComponentProps<typeof RevisionReviewBar>> = {},
) {
  const props: ComponentProps<typeof RevisionReviewBar> = {
    currentIndex: 2,
    total: 24,
    canDecide: true,
    disabled: false,
    onPrevious: vi.fn(),
    onNext: vi.fn(),
    onJumpToCurrent: vi.fn(),
    onAcceptCurrent: vi.fn(),
    onRejectCurrent: vi.fn(),
    onAcceptAll: vi.fn(),
    onRejectAll: vi.fn(),
    onShortcutKeyDown: vi.fn(),
    ...overrides,
  };
  await act(async () => {
    root.render(
      <TooltipProvider>
        <RevisionReviewBar {...props} />
      </TooltipProvider>,
    );
  });
  return props;
}

describe("RevisionReviewBar", () => {
  it("displays i/N change progress and triggers every navigation and decision callback", async () => {
    const props = await renderBar({ currentIndex: 2, total: 24 });

    expect(byId("revision-current-change")?.textContent).toBe("3");
    expect(byId("revision-pending")?.textContent).toBe("24");
    expect(byId("revision-change-position")?.textContent).toBe("3/24");

    await act(async () => byId("revision-previous-change")?.click());
    await act(async () => byId("revision-next-change")?.click());
    await act(async () => byId("revision-change-position")?.click());
    await act(async () => byId("revision-accept-current")?.click());
    await act(async () => byId("revision-reject-current")?.click());
    await act(async () => byId("revision-accept-all")?.click());
    await act(async () => byId("revision-reject-all")?.click());

    expect(props.onPrevious).toHaveBeenCalledOnce();
    expect(props.onNext).toHaveBeenCalledOnce();
    expect(props.onJumpToCurrent).toHaveBeenCalledOnce();
    expect(props.onAcceptCurrent).toHaveBeenCalledOnce();
    expect(props.onRejectCurrent).toHaveBeenCalledOnce();
    expect(props.onAcceptAll).toHaveBeenCalledOnce();
    expect(props.onRejectAll).toHaveBeenCalledOnce();
  });

  it("hides decision controls in Read mode while keeping navigation", async () => {
    await renderBar({ canDecide: false, currentIndex: 0, total: 5 });

    expect(byId("revision-previous-change")).not.toBeNull();
    expect(byId("revision-change-position")?.textContent).toBe("1/5");
    expect(byId("revision-next-change")).not.toBeNull();
    expect(byId("revision-accept-current")).toBeNull();
    expect(byId("revision-reject-current")).toBeNull();
    expect(byId("revision-accept-all")).toBeNull();
    expect(byId("revision-reject-all")).toBeNull();
  });

  it("disables decision controls when disabled while keeping navigation active", async () => {
    const props = await renderBar({
      disabled: true,
      currentIndex: 1,
      total: 4,
    });

    for (const id of [
      "revision-accept-current",
      "revision-reject-current",
      "revision-accept-all",
      "revision-reject-all",
    ]) {
      expect((byId(id) as HTMLButtonElement | null)?.disabled).toBe(true);
    }
    expect(
      (byId("revision-previous-change") as HTMLButtonElement | null)?.disabled,
    ).toBe(false);
    expect(
      (byId("revision-next-change") as HTMLButtonElement | null)?.disabled,
    ).toBe(false);

    await act(async () => byId("revision-next-change")?.click());
    expect(props.onNext).toHaveBeenCalledOnce();
  });

  it("forwards keyboard events inside the floating bar to onShortcutKeyDown", async () => {
    const props = await renderBar();
    const bar = byId("revision-review-bar");
    expect(bar).not.toBeNull();

    await act(async () => {
      bar?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "a",
          ctrlKey: true,
          altKey: true,
          bubbles: true,
        }),
      );
    });

    expect(props.onShortcutKeyDown).toHaveBeenCalledOnce();
  });
});
