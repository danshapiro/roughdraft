import { DOMSerializer, type Node } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";
import { type MarkdownOptions, renderedMarkdownImageUrl } from "./markdown";

interface Dimensions {
  width: number;
  height: number;
}
const dimensions = new WeakMap<Document, Map<string, Dimensions>>();

/** Images are leaf nodes; loading/error chrome never enters the saved document. */
export function imagePreviewView(
  initial: Node,
  document: Document,
  options?: MarkdownOptions,
): NodeView {
  const cache = dimensions.get(document) ?? new Map<string, Dimensions>();
  dimensions.set(document, cache);
  const dom = document.createElement("div");
  dom.className = "markdown-image-preview";
  dom.dataset.markdownImagePreview = "true";
  dom.contentEditable = "false";
  const image = document.createElement("img");
  const placeholder = document.createElement("div");
  placeholder.className = "markdown-image-placeholder";
  placeholder.dataset.imagePlaceholder = "true";
  placeholder.setAttribute("role", "img");
  dom.append(image, placeholder);
  let node = initial;
  let source: string | null = null;

  const reserve = (size?: Dimensions) => {
    dom.style.width = size ? `${size.width}px` : "100%";
    dom.style.aspectRatio = size ? `${size.width} / ${size.height}` : "";
    dom.style.minHeight = size ? "" : "6rem";
  };
  const state = (next: "loading" | "error" | "loaded") => {
    dom.dataset.imageState = next;
    // Keep the image in layout while loading: display:none prevents native
    // lazy loading from ever requesting an otherwise visible image.
    image.setAttribute("aria-hidden", String(next !== "loaded"));
    placeholder.hidden = next === "loaded";
    const alt = image.getAttribute("alt");
    const label = next === "error" ? "Image unavailable" : "Loading image";
    placeholder.textContent = `${label}${alt ? `: ${alt}` : ""}`;
    placeholder.setAttribute("aria-label", placeholder.textContent);
    placeholder.title = node.attrs.dataMarkdownSrc ?? node.attrs.src ?? "";
  };
  const loaded = () => {
    if (image.naturalWidth > 0 && image.naturalHeight > 0) {
      const size = { width: image.naturalWidth, height: image.naturalHeight };
      reserve(size);
      if (source) {
        cache.set(source, size);
        while (cache.size > 64)
          cache.delete(cache.keys().next().value as string);
      }
      state("loaded");
    }
  };
  const failed = () => {
    state("error");
    console.warn(
      JSON.stringify({
        severity: "warn",
        component: "images",
        event: "image-preview-unavailable",
      }),
    );
  };
  image.addEventListener("load", loaded);
  image.addEventListener("error", failed);
  const update = (next: Node) => {
    if (next.type !== initial.type) return false;
    node = next;
    const markdown = node.attrs.dataMarkdownSrc;
    const rendered =
      markdown && options
        ? node.type.create(
            { ...node.attrs, src: renderedMarkdownImageUrl(markdown, options) },
            node.content,
            node.marks,
          )
        : node;
    const spec = node.type.spec.toDOM?.(rendered);
    if (!spec) return false;
    const target = DOMSerializer.renderSpec(document, spec).dom;
    if (
      !document.defaultView ||
      !(target instanceof document.defaultView.HTMLImageElement)
    )
      return false;
    const nextSource = target.getAttribute("src");
    const changedSource = source !== nextSource;
    if (changedSource) {
      source = nextSource;
      reserve(source ? cache.get(source) : undefined);
    }
    for (const attribute of [...image.attributes]) {
      if (
        !target.hasAttribute(attribute.name) &&
        attribute.name !== "aria-hidden"
      )
        image.removeAttribute(attribute.name);
    }
    for (const attribute of [...target.attributes]) {
      if (image.getAttribute(attribute.name) !== attribute.value)
        image.setAttribute(attribute.name, attribute.value);
    }
    state(
      changedSource
        ? "loading"
        : (dom.dataset.imageState as "loading" | "error" | "loaded"),
    );
    // Cached image loads may finish before listeners see a future event.
    if (image.complete && image.naturalWidth > 0) loaded();
    return true;
  };
  update(initial);
  return {
    dom,
    update,
    ignoreMutation: () => true,
    destroy() {
      image.removeEventListener("load", loaded);
      image.removeEventListener("error", failed);
    },
  };
}
