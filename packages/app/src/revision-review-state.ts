import type { JSONContent } from "@tiptap/core";
import type { Attrs, Node, Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Step, StepMap, StepResult, type Mappable } from "@tiptap/pm/transform";

const fields = new Set([
  "kept",
  "reviewed",
  "sourceMetadata",
  "suggestionCommentParents",
  "materializedReferences",
]);

// A root's immutable attrs object is preserved by ordinary content steps. Each
// metadata step creates an equal, fresh attrs object, so intermediate documents
// inherit the right snapshot without changing ProseMirror's rendered markup.
// Weak keys keep snapshots bounded by the editor/history that owns the nodes.
const snapshots = new WeakMap<object, Attrs>();
const reviewStateKey = new PluginKey<Attrs>("roughdraftReviewState");

export function reviewState(doc: Node): Attrs {
  return snapshots.get(doc.attrs) ?? doc.attrs;
}

/** Carry state explicitly when building a detached editor document. */
export function copyReviewState(from: Node, to: Node): Node {
  const current = snapshots.get(from.attrs);
  if (!current) return to;
  const copied = to.type.create({ ...to.attrs }, to.content, to.marks);
  snapshots.set(copied.attrs, current);
  return copied;
}

/** JSON exports are persistence boundaries, not the live document's markup. */
export function reviewDocumentJSON(doc: Node): JSONContent {
  const json = doc.toJSON() as JSONContent;
  const current = snapshots.get(doc.attrs);
  if (current) json.attrs = { ...json.attrs, ...current };
  return json;
}

class ReviewStateStep extends Step {
  constructor(
    readonly field: string,
    readonly value: unknown,
  ) {
    super();
  }

  apply(doc: Node): StepResult {
    const next = doc.type.create({ ...doc.attrs }, doc.content, doc.marks);
    snapshots.set(next.attrs, {
      ...reviewState(doc),
      [this.field]: this.value,
    });
    return StepResult.ok(next);
  }

  invert(doc: Node): Step {
    return new ReviewStateStep(this.field, reviewState(doc)[this.field]);
  }

  map(_mapping: Mappable): Step {
    return this;
  }

  getMap(): StepMap {
    return StepMap.empty;
  }

  toJSON() {
    return {
      stepType: "roughdraftReviewState",
      field: this.field,
      value: this.value,
    };
  }

  static fromJSON(
    _schema: Schema,
    json: { field?: string; value?: unknown },
  ): Step {
    if (!json.field || !fields.has(json.field))
      throw new RangeError("Unknown review state field");
    return new ReviewStateStep(json.field, json.value);
  }
}
Step.jsonID("roughdraftReviewState", ReviewStateStep);

/** Retain legacy detached-state semantics; live editor state uses metadata steps. */
export function setReviewState(
  transaction: Transaction,
  field: string,
  value: unknown,
): Transaction {
  if (!fields.has(field)) throw new RangeError("Unknown review state field");
  if (!snapshots.has(transaction.doc.attrs))
    return transaction.setDocAttribute(field, value);
  return transaction.step(new ReviewStateStep(field, value));
}

export function createReviewStatePlugin(): Plugin<Attrs> {
  return new Plugin<Attrs>({
    key: reviewStateKey,
    state: {
      init: (_, state) => {
        const initial = { ...reviewState(state.doc) };
        snapshots.set(state.doc.attrs, initial);
        return initial;
      },
      apply: (transaction) => reviewState(transaction.doc),
    },
  });
}
