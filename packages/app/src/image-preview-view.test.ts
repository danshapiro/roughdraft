import { Editor, getSchema } from "@tiptap/core";
import { afterEach, expect, test } from "vitest";
import {
  criticMarkdownToEditorState,
  editorStateToCriticMarkdown,
} from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";

let editor: Editor | undefined;
afterEach(() => editor?.destroy());

test("image loading and error displays retain their frame and the original Markdown source", () => {
  const markdown = "![Chart](/journal/images/chart.png)\n";
  const parsed = criticMarkdownToEditorState(markdown);
  editor = new Editor({
    extensions: createEditorExtensions("", {
      resolveFileUrl: () => "/resolved/chart.png",
    }),
    content: parsed.doc,
  });
  const frame = editor.view.dom.querySelector<HTMLElement>(
    "[data-markdown-image-preview]",
  );
  const image = frame?.querySelector("img"); // selector-check-ignore: assert the native image nodeview contract.
  expect(frame).toBeTruthy();
  expect(image?.getAttribute("src")).toBe("/resolved/chart.png");
  expect(frame?.dataset.imageState).toBe("loading");
  const placeholder = frame?.querySelector<HTMLElement>(
    "[data-image-placeholder]",
  );
  expect(placeholder?.hidden).toBe(false);
  expect(image?.hidden).toBe(false);
  expect(image?.getAttribute("loading")).toBe("lazy");
  image?.dispatchEvent(new Event("error"));
  expect(frame?.dataset.imageState).toBe("error");
  expect(placeholder?.hidden).toBe(false);
  expect(placeholder?.textContent).toContain("Image unavailable");
  expect(image?.hidden).toBe(false);
  expect(placeholder?.title).toBe("/journal/images/chart.png");
  expect(editorStateToCriticMarkdown(editor.getJSON(), new Map()).trim()).toBe(
    markdown.trim(),
  );
});

test("image state updates reuse the image node and recover after a source change", () => {
  const schema = getSchema(createEditorExtensions(""));
  const image = schema.nodes.image.create({
    src: "./first.png",
    dataMarkdownSrc: "./first.png",
    alt: "First",
  });
  editor = new Editor({
    extensions: createEditorExtensions("", {
      resolveFileUrl: (src) => `/resolved/${src.slice(2)}`,
    }),
    content: schema.nodes.doc.create(null, image).toJSON(),
  });
  const element = editor.view.dom.querySelector("img"); // selector-check-ignore: retain this exact native image across updates.
  const frame = element?.parentElement;
  element?.dispatchEvent(new Event("error"));
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(0, undefined, {
      ...editor.state.doc.firstChild?.attrs,
      alt: "Updated description",
    }),
  );
  expect(editor.view.dom.querySelector("img")).toBe(element); // selector-check-ignore: native image identity is the behavior under test.
  expect(frame?.dataset.imageState).toBe("error");
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(0, undefined, {
      ...editor.state.doc.firstChild?.attrs,
      src: "./second.png",
      dataMarkdownSrc: "./second.png",
    }),
  );
  expect(editor.view.dom.querySelector("img")).toBe(element); // selector-check-ignore: native image identity is the behavior under test.
  expect(element?.getAttribute("src")).toBe("/resolved/second.png");
  expect(frame?.dataset.imageState).toBe("loading");
  Object.defineProperty(element, "naturalWidth", { value: 600 });
  Object.defineProperty(element, "naturalHeight", { value: 300 });
  element?.dispatchEvent(new Event("load"));
  expect(frame?.dataset.imageState).toBe("loaded");
  expect(element?.hidden).toBe(false);
  expect(
    frame?.querySelector<HTMLElement>("[data-image-placeholder]")?.hidden,
  ).toBe(true);
});
