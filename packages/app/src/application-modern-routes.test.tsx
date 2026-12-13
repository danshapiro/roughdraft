import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Application } from "./Application";

vi.mock("./App", () => ({
  App: () => <div data-testid="informational-app" />,
}));
vi.mock("./ComparisonReview", () => ({
  ComparisonReview: ({
    id,
    linkedPath,
  }: {
    id: string;
    linkedPath?: string;
  }) => (
    <div
      data-testid="modern-review"
      data-review-id={id}
      data-path={linkedPath}
    />
  ),
}));
vi.mock("./comparison-bootstrap", () => ({
  preloadComparison: vi.fn(async () => ({ id: "existing-review" })),
}));

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

async function render(url: string) {
  window.history.replaceState(null, "", url);
  await act(async () => {
    root.render(<Application />);
    // Settle actual route downloads inside React's update boundary. Routing
    // assertions must not race a cold dialog bundle under the full-suite load.
    await Promise.all([
      import("./App"),
      import("./ComparisonReview"),
      import("./NewDocumentDialog"),
    ]);
  });
}

test.each([
  "/?path=%2Fpractice%2Fnotes.md",
  "/practice/notes.md",
])("existing Markdown route %s opens the modern review", async (url) => {
  await render(url);
  await vi.waitFor(() =>
    expect(
      container
        .querySelector('[data-testid="modern-review"]')
        ?.getAttribute("data-path"),
    ).toBe("/practice/notes.md"),
  );
  expect(
    container.querySelector('[data-testid="informational-app"]'),
  ).toBeNull();
});

test("retired session links cannot mount the legacy document editor", async () => {
  await render("/?session=retired-inline-session");
  expect(
    container.querySelector('[data-testid="informational-app"]'),
  ).toBeNull();
  await vi.waitFor(() =>
    expect(
      container.querySelector('[data-testid="retired-session-notice"]'),
    ).not.toBeNull(),
  );
  expect(
    container.querySelector('[data-testid="new-document"]'),
  ).not.toBeNull();
});

test.each([
  "/",
  "/preview",
  "/roughdraft-flavored-markdown",
])("informational route %s is preserved", async (url) => {
  await render(url);
  await vi.waitFor(() =>
    expect(
      container.querySelector('[data-testid="informational-app"]'),
    ).not.toBeNull(),
  );
});

test("saved comparison links still open their review", async () => {
  await render("/?comparison=existing-review");
  await vi.waitFor(() =>
    expect(
      container
        .querySelector('[data-testid="modern-review"]')
        ?.getAttribute("data-review-id"),
    ).toBe("existing-review"),
  );
});
