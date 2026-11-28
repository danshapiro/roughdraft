import type { Node } from "@tiptap/pm/model";
import { browserPath } from "./browser-base-path";
import { editorStateToCriticMarkdown } from "./critic-markup";
import { downloadRevisionBlob } from "./revision-markdown";
import { outcomeDocument } from "./revision-outcomes";
import type { BaseSide } from "./revision-reference";

/** Use the complete detached outcome, independently of the visible preview. */
export function acceptedRevisionDownload(
  current: Node,
  reference: Node | null,
  base: BaseSide,
): string {
  const outcome = outcomeDocument(current, reference, base, "accept");
  const metadata = outcome.attrs.sourceMetadata;
  return editorStateToCriticMarkdown(outcome.toJSON(), new Map(), {
    frontmatter: metadata?.frontmatter,
    endmatter: metadata?.endmatter,
  });
}

export async function downloadRevisionDiskFile(
  id: string,
  filename: string,
  signal: AbortSignal,
): Promise<void> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(
    browserPath(`/api/comparisons/${encodeURIComponent(id)}/file`),
    { cache: "no-store", signal: AbortSignal.any([signal, timeout]) },
  );
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(details?.error ?? "The file could not be downloaded.");
  }
  const blob = await response.blob();
  signal.throwIfAborted();
  downloadRevisionBlob(blob, filename);
}
