import { EditorView as CodeMirrorView } from "@codemirror/view";
import type { Editor } from "@tiptap/core";
import type { EditorState } from "@tiptap/pm/state";
import { cleanRevisionNode, cleanSourceFromNode } from "./revision-clean-cache";
import { createSourceSpellingPreserver } from "./revision-markdown";
import { documentMetadata } from "./revision-metadata";
import { projectAcceptedDocument } from "./revision-projection";
import { parseRemoteRevision } from "./revision-remote-source";
import { reviewState } from "./revision-review-state";
import type { RevisionDraft } from "./revision-session";
import { RevisionCanonicalSpellingProof } from "./revision-spelling-proof";

export interface PrepareRevisionDraftOptions {
  beforeReflection?: boolean;
  useSourceComments?: boolean;
  cleanBaseline?: Pick<RevisionDraft, "markdown" | "cleanMarkdown">;
}

export function prepareRevisionEditorDraft(
  draft: RevisionDraft,
  editor: Editor,
  options?: PrepareRevisionDraftOptions,
): RevisionDraft | null {
  if (options?.beforeReflection) {
    if (editor.isDestroyed || editor.view.composing) return null;
    const active = document.activeElement;
    const sourceHost =
      active instanceof HTMLElement ? active.closest(".cm-editor") : null;
    const source =
      sourceHost instanceof HTMLElement
        ? CodeMirrorView.findFromDOM(sourceHost)
        : null;
    // Source changes normally reach the document synchronously. During native
    // composition its DOM can still hold text not delivered to that callback.
    // Private reply composition does not change the public document candidate.
    if (source?.composing || source?.compositionStarted) return null;
  }
  return prepareRevisionDraft(draft, editor.state, options);
}

/** Project one immutable candidate without reflecting it into the live editor. */
export function prepareRevisionDraft(
  draft: RevisionDraft,
  state: EditorState,
  options?: PrepareRevisionDraftOptions,
): RevisionDraft | null {
  try {
    const parsed = parseRemoteRevision(draft.markdown, state);
    const doc = parsed.doc.type.create(
      {
        ...parsed.doc.attrs,
        sourceMetadata: {
          markdown: draft.markdown,
          frontmatter: parsed.frontmatter,
          endmatter: parsed.endmatter,
        },
      },
      parsed.doc.content,
    );
    const clean = cleanSourceFromNode(
      draft.markdown,
      doc,
      options?.useSourceComments
        ? parsed.comments
        : new Map(draft.reviewComments.map((comment) => [comment.id, comment])),
    );
    const crlf =
      draft.markdown.includes("\r\n") &&
      !/[\r\n]/.test(draft.markdown.replaceAll("\r\n", ""));
    let cleanMarkdown = crlf ? clean.replace(/\r?\n/g, "\r\n") : clean;

    if (typeof options?.cleanBaseline?.cleanMarkdown === "string") {
      const baselineProjectedDraft = prepareRevisionDraft(
        {
          markdown: options.cleanBaseline.markdown,
          decisions: {},
          reviewComments: draft.reviewComments,
        },
        state,
        { useSourceComments: options.useSourceComments },
      );
      const baselineClean = options.cleanBaseline.cleanMarkdown;
      const baselineProjected = baselineProjectedDraft?.cleanMarkdown;
      if (baselineProjected && baselineProjected !== baselineClean) {
        const preserved = createSourceSpellingPreserver(
          baselineClean,
          baselineProjected,
        )(cleanMarkdown);
        if (preserved !== null && preserved !== cleanMarkdown) {
          const accepted = projectAcceptedDocument(doc).doc;
          const canonical = cleanRevisionNode(
            accepted.type.create(
              {
                ...reviewState(accepted),
                sourceMetadata: {
                  markdown: preserved,
                  ...documentMetadata(preserved),
                },
              },
              accepted.content,
            ),
          );
          if (
            new RevisionCanonicalSpellingProof().matches(
              preserved,
              canonical,
              accepted,
              state,
            )
          ) {
            cleanMarkdown = preserved;
          }
        }
      }
    }

    return {
      ...draft,
      cleanMarkdown,
    };
  } catch (error) {
    console.warn(
      JSON.stringify({
        severity: "warning",
        component: "revision-editor",
        event: "detached-projection-unavailable",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return null;
  }
}
