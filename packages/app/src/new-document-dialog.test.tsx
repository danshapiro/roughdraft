import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Homepage } from "./App";
import { NewDocumentDialog } from "./NewDocumentDialog";

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function createButton() {
  const button = document.querySelector<HTMLButtonElement>(
    '[data-testid="new-document-create"]',
  );
  if (!button) throw new Error("Missing Create action");
  return button;
}
async function filename(value: string) {
  const input = document.querySelector<HTMLInputElement>(
    '[data-testid="new-document-filename"]',
  );
  if (!input) throw new Error("Missing filename field");
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function server(
  response: (body: Record<string, unknown>) => Promise<object> = async () => ({
    ok: true,
    json: async () => ({ id: "created-document" }),
  }),
) {
  const request = vi.fn(async (url: string, options?: RequestInit) =>
    url.endsWith("/api/status")
      ? { ok: true, json: async () => ({ projectDir: "/practice" }) }
      : response(JSON.parse(String(options?.body))),
  );
  vi.stubGlobal("fetch", request);
  return request;
}
async function render(onCreated = vi.fn()) {
  await act(async () =>
    root.render(
      <NewDocumentDialog open onOpenChange={() => {}} onCreated={onCreated} />,
    ),
  );
  return onCreated;
}

test("the homepage offers named creation and opens its filename prompt", async () => {
  const request = server();
  await act(async () =>
    root.render(<Homepage message="Review Markdown" updateStatus={null} />),
  );
  const button = container.querySelector<HTMLButtonElement>(
    '[data-testid="new-document"]',
  );
  expect(button).not.toBeNull();
  expect(
    document.querySelector('[data-testid="new-document-dialog"]'),
  ).toBeNull();
  await act(async () => button?.click());
  expect(
    document.querySelector('[data-testid="new-document-filename"]'),
  ).not.toBeNull();
  expect(createButton().disabled).toBe(true);
  expect(
    request.mock.calls.filter(([url]) => !url.endsWith("/api/status")),
  ).toHaveLength(0);
});

test("creation requires a Markdown filename and binds autosave to the named file", async () => {
  const request = server();
  const onCreated = await render();
  expect(createButton().disabled).toBe(true);
  await filename("/practice/");
  expect(createButton().disabled).toBe(true);
  await filename("notes.md");
  expect(createButton().disabled).toBe(false);
  await act(async () => createButton().click());
  const createRequest = request.mock.calls.find(([url]) =>
    url.endsWith("/api/comparisons/document"),
  );
  expect(createRequest?.[1]?.method).toBe("POST");
  expect(JSON.parse(String(createRequest?.[1]?.body))).toEqual({
    targetPath: "/practice/notes.md",
    create: true,
    autosave: "/practice/notes.md",
  });
  expect(onCreated).toHaveBeenCalledExactlyOnceWith({ id: "created-document" });
});

test("an existing-file refusal retains the filename and cannot open an editor", async () => {
  server(async () => ({
    ok: false,
    json: async () => ({ error: "A file already exists at this path." }),
  }));
  const onCreated = await render();
  await filename("existing.md");
  await act(async () => createButton().click());
  expect(onCreated).not.toHaveBeenCalled();
  expect(
    document.querySelector('[data-testid="new-document-dialog"] [role="alert"]')
      ?.textContent,
  ).toBe("A file already exists at this path.");
  expect(
    document.querySelector<HTMLInputElement>(
      '[data-testid="new-document-filename"]',
    )?.value,
  ).toBe("existing.md");
  expect(createButton().disabled).toBe(false);
});

test("a pending creation opens no editor and two clicks create only one file", async () => {
  let finish: (value: object) => void = () => {};
  const request = server(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const onCreated = await render();
  await filename("/other-folder/notes.md");
  await act(async () => {
    createButton().click();
    createButton().click();
  });
  expect(onCreated).not.toHaveBeenCalled();
  expect(
    request.mock.calls.filter(([url]) =>
      url.endsWith("/api/comparisons/document"),
    ),
  ).toHaveLength(1);
  expect(createButton().disabled).toBe(true);
  await act(async () =>
    finish({ ok: true, json: async () => ({ id: "created-after-write" }) }),
  );
  expect(onCreated).toHaveBeenCalledExactlyOnceWith({
    id: "created-after-write",
  });
});

test("an absolute filename can be created when default-folder lookup fails", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.endsWith("/api/status")
        ? { ok: false }
        : { ok: true, json: async () => ({ id: "absolute-created" }) },
    ),
  );
  const onCreated = await render();
  await filename("relative.md");
  expect(createButton().disabled).toBe(true);
  await filename("/practice/absolute.md");
  await act(async () => createButton().click());
  expect(onCreated).toHaveBeenCalledExactlyOnceWith({ id: "absolute-created" });
});
