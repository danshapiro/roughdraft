import type { JSONContent } from "@tiptap/core";
import { diffArrays } from "diff";
import type { ControlledReviewBlockHighlight } from "./controlled-review";
import type { CriticChangeAttrs, CriticChangeKind } from "./critic-markup";
import { noteKey } from "./endnotes";
import { stableMarkdownDestination } from "./markdown";
import { shouldMergeDiffGap } from "./semantic-diff";

export interface RenderedComparisonDifference {
  content: JSONContent[];
  blockHighlights: ControlledReviewBlockHighlight[];
  oldText: string;
  newText: string;
  changed: boolean;
}

export interface RenderedSourceDifference {
  rewriteGapBefore?: boolean;
  oldFrom: number;
  oldTo: number;
  newFrom: number;
  newTo: number;
  structural: boolean;
  oldText: string;
  newText: string;
}

type DifferenceObserver = (
  difference: RenderedSourceDifference,
  localDifference?: RenderedSourceDifference,
) => void;

const TEXT_BLOCKS = new Set([
  "paragraph",
  "heading",
  "codeBlock",
  "yamlFrontmatter",
]);
const POSITIONAL_CHILDREN = new Set([
  "bulletList",
  "orderedList",
  "taskList",
  "listItem",
  "taskItem",
  "table",
  "tableRow",
  "tableCell",
  "tableHeader",
  "blockquote",
  "endnoteDefinition",
]);
const ATOMS = new Set([
  "image",
  "horizontalRule",
  "hardBreak",
  "rawMarkdownBlock",
  "endnoteReference",
]);
const TABLE_PARTS = new Set(["table", "tableRow", "tableCell", "tableHeader"]);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function semanticAttributes(
  type: string | undefined,
  attrs: NonNullable<JSONContent["attrs"]> = {},
) {
  if (type === "yamlFrontmatter") {
    const {
      lineEnding: _lineEnding,
      opening: _opening,
      closing: _closing,
      ...attributes
    } = attrs;
    return attributes;
  }
  if (type === "endnoteDefinition") {
    const { source: _source, original: _original, ...attributes } = attrs;
    return attributes;
  }
  if (type === "endnoteReference") {
    const { occurrence: _occurrence, ...attributes } = attrs;
    return attributes;
  }
  const source = attrs.dataMarkdownSrc;
  if (!source) return attrs;
  // A relative asset is resolved differently in each frozen input's folder.
  // Assess the Markdown destination, not its generated preview URL.
  const destination = stableMarkdownDestination(String(source));
  if (type === "link")
    return { ...attrs, href: destination, dataMarkdownSrc: destination };
  if (type === "image")
    return { ...attrs, src: destination, dataMarkdownSrc: destination };
  return attrs;
}

function semanticMarks(node: JSONContent) {
  return (node.marks ?? [])
    .filter(
      (mark) => mark.type !== "criticChange" && mark.type !== "commentRef",
    )
    .map((mark) =>
      canonical({ ...mark, attrs: semanticAttributes(mark.type, mark.attrs) }),
    )
    .sort();
}

function createSemanticKey() {
  const semanticCache = new WeakMap<JSONContent, string>();
  const attributeCache = new WeakMap<object, string>();
  const attributesKey = (node: JSONContent) => {
    const { attrs } = node;
    if (!attrs) return "{}";
    const attributes = semanticAttributes(node.type, attrs);
    // Ordinary attrs are immutable and often shared by many text blocks.
    // Normalized link and endnote attrs are new objects, so they cannot alias
    // an unnormalized value with the same source attrs.
    if (attributes !== attrs) return canonical(attributes);
    let value = attributeCache.get(attrs);
    if (value === undefined) {
      value = canonical(attrs);
      attributeCache.set(attrs, value);
    }
    return value;
  };
  const semanticKey = (node: JSONContent): string => {
    let key = semanticCache.get(node);
    if (key === undefined) {
      // Keep the canonical field order and nulls: these bytes are also used
      // for persisted review IDs. The schema of this object is fixed.
      const content = node.content?.map(semanticKey) ?? [];
      key = `{"attrs":${attributesKey(node)},"content":${JSON.stringify(content)},"marks":${JSON.stringify(semanticMarks(node))},"text":${JSON.stringify(node.text ?? null)},"type":${JSON.stringify(node.type ?? null)}}`;
      semanticCache.set(node, key);
    }
    return key;
  };
  return semanticKey;
}

function tableStructure(node: JSONContent): unknown {
  return {
    type: node.type,
    attrs: node.attrs ?? {},
    // Cell contents may be diffed normally. The grid itself must stay intact.
    ...(node.type === "table" || node.type === "tableRow"
      ? { content: (node.content ?? []).map(tableStructure) }
      : {}),
  };
}

function visibleText(node: JSONContent): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "image")
    return `Image${node.attrs?.alt ? `: ${node.attrs.alt}` : ""} (${node.attrs?.dataMarkdownSrc ?? node.attrs?.src ?? ""})`;
  if (node.type === "horizontalRule") return "Horizontal rule";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "rawMarkdownBlock") return "Markdown block";
  if (node.type === "endnoteReference")
    return `Endnote ${node.attrs?.number ?? node.attrs?.label ?? ""}`;
  return (node.content ?? [])
    .map(visibleText)
    .join(TEXT_BLOCKS.has(node.type ?? "") ? "" : "\n");
}

function textTokens(content: JSONContent[]): JSONContent[] {
  return content.flatMap((node) =>
    node.type === "text"
      ? (
          node.text?.match(/\s+|[\p{L}\p{N}\p{M}_]+|[^\s\p{L}\p{N}\p{M}_]/gu) ??
          []
        ).map((text) => ({ ...node, text }))
      : [node],
  );
}

function nodeSize(node: JSONContent): number {
  if (node.type === "text") return node.text?.length ?? 0;
  if (ATOMS.has(node.type ?? "")) return 1;
  return (
    2 +
    (node.content ?? []).reduce((total, child) => total + nodeSize(child), 0)
  );
}

function joinText(content: JSONContent[]) {
  const result: JSONContent[] = [];
  for (const node of content) {
    const previous = result.at(-1);
    if (
      previous?.type === "text" &&
      node.type === "text" &&
      canonical(previous.marks ?? []) === canonical(node.marks ?? [])
    ) {
      previous.text = `${previous.text ?? ""}${node.text ?? ""}`;
    } else {
      // Preserve atom identity so its node decoration survives text joining.
      result.push(node.type === "text" ? { ...node } : node);
    }
  }
  return result;
}

export function summarizeComparisonContent(
  content: JSONContent[],
  formatting: boolean,
): string {
  const text = content.map(visibleText).join("").trim();
  const descriptors = new Set<string>();
  const visit = (node: JSONContent) => {
    if (formatting && TABLE_PARTS.has(node.type ?? "")) {
      const attributes = Object.entries(node.attrs ?? {})
        .filter(([, value]) => value !== null && value !== undefined)
        .map(([key, value]) => `${key}=${canonical(value)}`);
      descriptors.add(
        `${node.type}${attributes.length ? `: ${attributes.join(", ")}` : ""}`,
      );
    }
    for (const mark of node.marks ?? []) {
      if (mark.type === "link")
        descriptors.add(
          `link: ${mark.attrs?.dataMarkdownSrc ?? mark.attrs?.href ?? ""}${mark.attrs?.title ? `, title: ${mark.attrs.title}` : ""}`,
        );
      else if (
        formatting &&
        mark.type !== "criticChange" &&
        mark.type !== "commentRef"
      )
        descriptors.add(mark.type);
    }
    for (const child of node.content ?? []) visit(child);
  };
  for (const node of content) visit(node);
  if (formatting && !descriptors.size) descriptors.add("plain text");
  const suffix = descriptors.size ? ` (${[...descriptors].join(", ")})` : "";
  const emptyLabel = content.some((node) => node.type === "hardBreak")
    ? "Line break"
    : content.length
      ? "Whitespace"
      : "";
  return `${text || emptyLabel}${suffix}`;
}

function createMatcher(reusable: boolean) {
  const semanticKey = createSemanticKey();
  const equal = (left: JSONContent, right: JSONContent) =>
    semanticKey(left) === semanticKey(right);
  const textByNode = new WeakMap<JSONContent, string>();
  const wordsByNode = new WeakMap<
    JSONContent,
    { counts: Map<string, number>; total: number }
  >();
  const text = (node: JSONContent) => {
    const cached = textByNode.get(node);
    if (cached !== undefined) return cached;
    const value = visibleText(node);
    textByNode.set(node, value);
    return value;
  };
  const words = (node: JSONContent) => {
    const cached = wordsByNode.get(node);
    if (cached) return cached;
    const tokens = text(node).match(/[\p{L}\p{N}\p{M}_]+/gu) ?? [];
    const counts = new Map<string, number>();
    for (const word of tokens) counts.set(word, (counts.get(word) ?? 0) + 1);
    const histogram = { counts, total: tokens.length };
    wordsByNode.set(node, histogram);
    return histogram;
  };
  const wordOverlap = (left: JSONContent, right: JSONContent) => {
    const a = words(left);
    const b = words(right);
    const [smaller, larger] = a.counts.size <= b.counts.size ? [a, b] : [b, a];
    let common = 0;
    for (const [word, count] of smaller.counts)
      common += Math.min(count, larger.counts.get(word) ?? 0);
    return common / Math.max(1, Math.min(a.total, b.total));
  };
  const score = (
    left: JSONContent,
    right: JSONContent,
    positional: boolean,
  ) => {
    if (
      left.type !== right.type ||
      ATOMS.has(left.type ?? "") ||
      left.type === "text"
    )
      return 0;
    if (
      (left.type === "heading" &&
        canonical(left.attrs) !== canonical(right.attrs)) ||
      (left.type === "table" &&
        canonical(tableStructure(left)) !== canonical(tableStructure(right)))
    )
      return 0;
    if (left.type === "endnoteDefinition")
      return noteKey(left.attrs?.label ?? "") ===
        noteKey(right.attrs?.label ?? "")
        ? Math.max(0.1, wordOverlap(left, right))
        : 0;
    const overlap = wordOverlap(left, right);
    return positional ||
      overlap >= 0.4 ||
      text(left) === text(right) ||
      (left.content ?? []).some((oldChild) =>
        (right.content ?? []).some((newChild) => equal(oldChild, newChild)),
      )
      ? Math.max(0.1, overlap)
      : 0;
  };
  const scores = [
    new WeakMap<JSONContent, WeakMap<JSONContent, number>>(),
    new WeakMap<JSONContent, WeakMap<JSONContent, number>>(),
  ];
  const mergeScore: typeof score = (left, right, positional) => {
    if (!reusable || left.type !== right.type)
      return score(left, right, positional);
    const index = scores[positional ? 1 : 0];
    let row = index.get(left);
    if (!row) {
      row = new WeakMap();
      index.set(left, row);
    }
    const cached = row.get(right);
    if (cached !== undefined) return cached;
    const value = score(left, right, positional);
    row.set(right, value);
    return value;
  };
  const blockRewriteScore = (left: JSONContent, right: JSONContent) => {
    if (left.type === right.type) {
      const sameType = score(left, right, false);
      if (sameType > 0 || left.type !== "heading") return sameType;
    }
    if (ATOMS.has(left.type ?? "") || ATOMS.has(right.type ?? "")) return 0;
    if (left.type === "text" || right.type === "text") return 0;
    const leftText = text(left);
    const rightText = text(right);
    if (leftText && leftText === rightText) return 1.5;
    const overlap = wordOverlap(left, right);
    return overlap >= 0.4 ? Math.max(0.1, overlap) : 0;
  };
  return { equal, mergeScore, blockRewriteScore, semanticKey };
}

/** Align native rendered structure, then diff words without changing source. */
export function diffRenderedComparison(
  before: JSONContent[],
  after: JSONContent[],
  change: CriticChangeAttrs,
  onDifference?: DifferenceObserver,
): RenderedComparisonDifference {
  return compareRendered(
    before,
    after,
    change,
    onDifference,
    createMatcher(false),
  );
}

/** Keep reusable comparisons local to one reference editor. */
export function createRenderedComparisonObserver(originalBase?: JSONContent[]) {
  const matcher = createMatcher(true);
  const subtrees: SubtreeCache = new WeakMap();
  const originalSubtrees = originalBase
    ? new WeakMap<JSONContent, SubtreeCache>()
    : undefined;
  const runs: RunCache = new WeakMap();
  type Alignment = ReturnType<typeof alignment>;
  type AlignmentCache = {
    reference: JSONContent[];
    onLeft: boolean;
    referenceKeys: Set<string>;
    editable: JSONContent[];
    parts: Alignment;
  };
  let cache: AlignmentCache | undefined;
  const key = matcher.semanticKey;
  const topLevelAlignment = (
    before: JSONContent[],
    after: JSONContent[],
    onLeft: boolean,
  ) => {
    if (cache?.onLeft === onLeft) {
      const editable = cache.onLeft ? after : before;
      const reference = cache.onLeft ? before : after;
      const { referenceKeys, editable: previous } = cache;
      // Replacing one unmatched block with another cannot change the exact
      // Myers alignment: neither block can match anything on the fixed side.
      if (
        reference === cache.reference &&
        previous.length === editable.length &&
        editable.every((node, index) => {
          const old = previous[index];
          if (node === old) return true;
          const a = key(old);
          const b = key(node);
          return a === b || (!referenceKeys.has(a) && !referenceKeys.has(b));
        })
      ) {
        cache.editable = editable;
        return cache.parts;
      }
    }
    const parts = alignment(before, after, key);
    const reference = onLeft ? before : after;
    cache = {
      reference,
      onLeft,
      referenceKeys: new Set(reference.map(key)),
      editable: onLeft ? after : before,
      parts,
    };
    return parts;
  };
  let fixedIndices: number[] | undefined;
  const resolveFixedIndices = (
    fixed: JSONContent[],
    reference: JSONContent[],
  ) => {
    if (fixedIndices) return fixedIndices;
    const pairs: number[] = [];
    const parts = alignment(fixed, reference, key);
    let oldIndex = 0;
    let newIndex = 0;
    for (let i = 0; i < parts.length; ) {
      const oldStart = oldIndex;
      const newStart = newIndex;
      if (!parts[i].added && !parts[i].removed) {
        const { count } = parts[i++];
        for (let offset = 0; offset < count; offset++)
          pairs[newStart + offset] = oldStart + offset;
        oldIndex += count;
        newIndex += count;
        continue;
      }
      while (i < parts.length && (parts[i].added || parts[i].removed)) {
        const part = parts[i++];
        if (part.added) newIndex += part.count;
        else oldIndex += part.count;
      }
      const oldSlice = fixed.slice(oldStart, oldIndex);
      const newSlice = reference.slice(newStart, newIndex);
      if (
        oldSlice.length === newSlice.length &&
        oldSlice.every(
          (node, offset) =>
            matcher.mergeScore(node, newSlice[offset], false) > 0,
        )
      ) {
        for (let offset = 0; offset < oldSlice.length; offset++)
          pairs[newStart + offset] = oldStart + offset;
      } else if (oldSlice.length && newSlice.length) {
        const matched = alignBlocksByScore(oldSlice, newSlice, (left, right) =>
          matcher.mergeScore(left, right, false),
        );
        for (const [oldOffset, newOffset] of matched)
          pairs[newStart + newOffset] = oldStart + oldOffset;
      }
    }
    fixedIndices = pairs;
    return pairs;
  };
  const observe = (
    before: JSONContent[],
    after: JSONContent[],
    observe: DifferenceObserver,
    referenceOnLeft: boolean,
  ) => {
    let originalIndices: number[] | undefined;
    const fixed = referenceOnLeft ? before : after;
    const edited = referenceOnLeft ? after : before;
    const ensurePairs = () => {
      if (!originalBase) return undefined;
      const fixedMap = resolveFixedIndices(fixed, originalBase);
      originalIndices ??= pairedBlockIndices(
        originalBase,
        edited,
        key,
        true,
        matcher.blockRewriteScore,
      );
      return { fixedMap, originalIndices };
    };
    const getOriginalPair = originalBase
      ? (fixedBlockIndex: number, editedBlockIndex: number) => {
          const maps = ensurePairs();
          if (!maps) return undefined;
          const original = maps.originalIndices[editedBlockIndex];
          return original !== undefined &&
            maps.fixedMap[original] === fixedBlockIndex
            ? original
            : undefined;
        }
      : undefined;
    compareRendered(
      before,
      after,
      null,
      observe,
      matcher,
      subtrees,
      runs,
      (left, right) => topLevelAlignment(left, right, referenceOnLeft),
      getOriginalPair
        ? (left, right) =>
            getOriginalPair(
              referenceOnLeft ? left : right,
              referenceOnLeft ? right : left,
            ) !== undefined
        : undefined,
      getOriginalPair && originalBase
        ? (oldBlockIndex, newBlockIndex) => {
            const original = getOriginalPair(
              referenceOnLeft ? oldBlockIndex : newBlockIndex,
              referenceOnLeft ? newBlockIndex : oldBlockIndex,
            );
            return original !== undefined ? originalBase[original] : undefined;
          }
        : undefined,
      originalBase
        ? (oldStart, oldCount, newStart, newCount) => {
            const maps = ensurePairs();
            if (!maps) return [];
            const fixedStart = referenceOnLeft ? oldStart : newStart;
            const fixedCount = referenceOnLeft ? oldCount : newCount;
            const editedStart = referenceOnLeft ? newStart : oldStart;
            const editedCount = referenceOnLeft ? newCount : oldCount;
            const out: Array<JSONContent | undefined> = [];
            for (let k = 0; k < fixedCount; k++) {
              const origIdx = maps.fixedMap.indexOf(fixedStart + k);
              out.push(origIdx >= 0 ? originalBase[origIdx] : undefined);
            }
            for (let k = 0; k < editedCount; k++) {
              const origIdx = maps.originalIndices[editedStart + k];
              out.push(
                origIdx !== undefined ? originalBase[origIdx] : undefined,
              );
            }
            return out;
          }
        : undefined,
      referenceOnLeft,
      originalSubtrees,
    );
  };
  return {
    observe,
    // Use the same semantic keys for alignment and persisted change identity.
    identity: (content: JSONContent[]) => JSON.stringify(content.map(key)),
  };
}

function alignment(
  before: JSONContent[],
  after: JSONContent[],
  key: (node: JSONContent) => string,
) {
  const tokens = new Map<string, number>();
  const tokenId = (node: JSONContent) => {
    const value = key(node);
    let id = tokens.get(value);
    if (id === undefined) {
      id = tokens.size;
      tokens.set(value, id);
    }
    return id;
  };
  return diffArrays(before.map(tokenId), after.map(tokenId));
}

function alignBlocksByScore(
  previous: JSONContent[],
  next: JSONContent[],
  scorePair: (
    left: JSONContent,
    right: JSONContent,
    oldIndex: number,
    newIndex: number,
  ) => number,
): Array<[number, number]> {
  if (!previous.length || !next.length) return [];
  const width = next.length + 1;
  const scores = new Float64Array((previous.length + 1) * width);
  const matchScores = previous.map((left, oldIndex) =>
    next.map((right, newIndex) => scorePair(left, right, oldIndex, newIndex)),
  );
  for (let oldIndex = 1; oldIndex <= previous.length; oldIndex++) {
    for (let newIndex = 1; newIndex <= next.length; newIndex++) {
      const score = matchScores[oldIndex - 1][newIndex - 1];
      scores[oldIndex * width + newIndex] = Math.max(
        scores[(oldIndex - 1) * width + newIndex],
        scores[oldIndex * width + newIndex - 1],
        score ? scores[(oldIndex - 1) * width + newIndex - 1] + score : 0,
      );
    }
  }
  const matches: Array<[number, number]> = [];
  let oldIndex = previous.length;
  let newIndex = next.length;
  while (oldIndex && newIndex) {
    const score = matchScores[oldIndex - 1][newIndex - 1];
    if (
      score &&
      scores[oldIndex * width + newIndex] ===
        scores[(oldIndex - 1) * width + newIndex - 1] + score
    ) {
      matches.push([--oldIndex, --newIndex]);
    } else if (
      scores[(oldIndex - 1) * width + newIndex] >=
      scores[oldIndex * width + newIndex - 1]
    ) {
      oldIndex--;
    } else {
      newIndex--;
    }
  }
  return matches.reverse();
}

/** Match unchanged blocks first. Between two such anchors, a one-for-one
 * rewrite retains the block in its place even when block type changed. */
function pairedBlockIndices(
  before: JSONContent[],
  after: JSONContent[],
  key: (node: JSONContent) => string,
  includeRewrites: boolean,
  scoreBlock?: (left: JSONContent, right: JSONContent) => number,
): number[] {
  const pairs: number[] = [];
  const parts = alignment(before, after, key);
  let oldIndex = 0,
    newIndex = 0;
  for (let i = 0; i < parts.length; ) {
    const oldStart = oldIndex,
      newStart = newIndex;
    const changed = parts[i].added || parts[i].removed;
    if (changed) {
      while (i < parts.length && (parts[i].added || parts[i].removed)) {
        const part = parts[i++];
        if (part.added) newIndex += part.count;
        else oldIndex += part.count;
      }
      if (!includeRewrites) continue;
      if (
        oldIndex - oldStart !== newIndex - newStart ||
        (scoreBlock && (oldIndex - oldStart !== 1 || newIndex - newStart !== 1))
      ) {
        if (scoreBlock) {
          const matched = alignBlocksByScore(
            before.slice(oldStart, oldIndex),
            after.slice(newStart, newIndex),
            scoreBlock,
          );
          if (matched.length > 0) {
            for (const [oldOffset, newOffset] of matched) {
              pairs[newStart + newOffset] = oldStart + oldOffset;
            }
            continue;
          }
        }
        if (oldIndex - oldStart !== newIndex - newStart) continue;
      }
    } else {
      const { count } = parts[i++];
      oldIndex += count;
      newIndex += count;
    }
    for (let offset = 0; offset < oldIndex - oldStart; offset++) {
      pairs[newStart + offset] = oldStart + offset;
    }
  }
  return pairs;
}

type SubtreeCache = WeakMap<
  JSONContent,
  WeakMap<JSONContent, RenderedSourceDifference[]>
>;

type AlignmentPart = Omit<ReturnType<typeof alignment>[number], "value">;
type SeparatedAlignmentPart = AlignmentPart & { separate?: boolean };

function threeWayInlineAlignment(
  fixedTokens: JSONContent[],
  origTokens: JSONContent[],
  editedTokens: JSONContent[],
  referenceOnLeft: boolean,
  key: (node: JSONContent) => string,
): SeparatedAlignmentPart[] {
  const before = referenceOnLeft ? fixedTokens : editedTokens;
  const after = referenceOnLeft ? editedTokens : fixedTokens;
  if (
    origTokens.length === editedTokens.length &&
    origTokens.every((node, index) => key(node) === key(editedTokens[index]))
  ) {
    return alignment(before, after, key);
  }
  interface FixedOrigSpan {
    oStart: number;
    oEnd: number;
    fStart: number;
    fEnd: number;
    changed: boolean;
  }
  interface OrigEditSpan {
    oStart: number;
    oEnd: number;
    eStart: number;
    eEnd: number;
    changed: boolean;
  }
  const foParts = alignment(fixedTokens, origTokens, key);
  const fo: FixedOrigSpan[] = [];
  for (let idx = 0, f = 0, o = 0; idx < foParts.length; ) {
    const part = foParts[idx];
    if (!part.added && !part.removed) {
      fo.push({
        oStart: o,
        oEnd: o + part.count,
        fStart: f,
        fEnd: f + part.count,
        changed: false,
      });
      f += part.count;
      o += part.count;
      idx++;
    } else {
      const fStart = f;
      const oStart = o;
      while (
        idx < foParts.length &&
        (foParts[idx].added || foParts[idx].removed)
      ) {
        const chunk = foParts[idx++];
        if (chunk.removed) f += chunk.count;
        else o += chunk.count;
      }
      fo.push({ oStart, oEnd: o, fStart, fEnd: f, changed: true });
    }
  }
  const rawOeParts = alignment(origTokens, editedTokens, key);
  const rawOe: OrigEditSpan[] = [];
  for (let idx = 0, o = 0, e = 0; idx < rawOeParts.length; ) {
    const part = rawOeParts[idx];
    if (!part.added && !part.removed) {
      rawOe.push({
        oStart: o,
        oEnd: o + part.count,
        eStart: e,
        eEnd: e + part.count,
        changed: false,
      });
      o += part.count;
      e += part.count;
      idx++;
    } else {
      const oStart = o;
      const eStart = e;
      while (
        idx < rawOeParts.length &&
        (rawOeParts[idx].added || rawOeParts[idx].removed)
      ) {
        const chunk = rawOeParts[idx++];
        if (chunk.removed) o += chunk.count;
        else e += chunk.count;
      }
      rawOe.push({ oStart, oEnd: o, eStart, eEnd: e, changed: true });
    }
  }
  const isWhitespaceToken = (node: JSONContent) =>
    node.type === "text" && !(node.text ?? "").trim();
  const sameFoSpan = (oStart: number, oEnd: number) =>
    fo.some((span) => span.oStart <= oStart && oEnd <= span.oEnd);
  const isWhitespaceSpan = (span: OrigEditSpan) =>
    span.oStart < span.oEnd &&
    origTokens
      .slice(span.oStart, span.oEnd)
      .every((token) => isWhitespaceToken(token));
  // Myers can align an unchanged whitespace token to an inserted copy on the
  // left of an adjacent deletion (e.g., `-almost +**have** =' ' -have -' '`).
  // Slide that whitespace to the end of the pure deletion before coalescing so
  // the real equal space stays aligned with the unchanged passage.
  const normalizedOe: OrigEditSpan[] = [];
  for (let idx = 0; idx < rawOe.length; idx++) {
    const span = rawOe[idx];
    const previous = normalizedOe.at(-1);
    const next = rawOe[idx + 1];
    const w = span.oEnd - span.oStart;
    if (
      previous?.changed &&
      !span.changed &&
      next?.changed &&
      isWhitespaceSpan(span) &&
      next.eStart === next.eEnd &&
      next.oEnd - next.oStart >= w &&
      origTokens
        .slice(span.oStart, span.oEnd)
        .every(
          (token, offset) =>
            key(token) === key(origTokens[next.oEnd - w + offset]),
        )
    ) {
      previous.oEnd = next.oEnd - w;
      normalizedOe.push({
        oStart: next.oEnd - w,
        oEnd: next.oEnd,
        eStart: span.eStart,
        eEnd: span.eEnd,
        changed: false,
      });
      idx++;
      continue;
    }
    normalizedOe.push({ ...span });
  }
  // Myers can match a whitespace token between two edits on the same side of
  // every fixed->original boundary (for example, bolding `'**have**'` beside
  // `'almost'`). Never bridge across an external fixed->original boundary.
  const oe: OrigEditSpan[] = [];
  for (let idx = 0; idx < normalizedOe.length; idx++) {
    const span = normalizedOe[idx];
    const previous = oe.at(-1);
    const next = normalizedOe[idx + 1];
    if (
      previous?.changed &&
      !span.changed &&
      next?.changed &&
      isWhitespaceSpan(span) &&
      sameFoSpan(previous.oStart, next.oEnd)
    ) {
      previous.oEnd = next.oEnd;
      previous.eEnd = next.eEnd;
      idx++;
      continue;
    }
    oe.push({ ...span });
  }

  const sharesRestoredTokens = (
    fStart: number,
    fEnd: number,
    eStart: number,
    eEnd: number,
  ) => {
    const fixedSlice = fixedTokens.slice(fStart, fEnd);
    if (!fixedSlice.length) return false;
    const nonWhitespace = fixedSlice.filter(
      (token) => !isWhitespaceToken(token),
    );
    const targetKeys = new Set(
      (nonWhitespace.length ? nonWhitespace : fixedSlice).map(key),
    );
    return editedTokens
      .slice(eStart, eEnd)
      .some((token) => targetKeys.has(key(token)));
  };

  const result: SeparatedAlignmentPart[] = [];
  let prevWasChange = false;
  const emitEqual = (count: number) => {
    if (!count) return;
    result.push({ count, added: false, removed: false });
    prevWasChange = false;
  };
  const emitChange = (f0: number, f1: number, e0: number, e1: number) => {
    const beforeCount = referenceOnLeft ? f1 - f0 : e1 - e0;
    const afterCount = referenceOnLeft ? e1 - e0 : f1 - f0;
    if (!beforeCount && !afterCount) return;
    let first = true;
    if (beforeCount) {
      result.push({
        count: beforeCount,
        added: false,
        removed: true,
        ...(prevWasChange ? { separate: true } : {}),
      });
      first = false;
    }
    if (afterCount) {
      result.push({
        count: afterCount,
        added: true,
        removed: false,
        ...(first && prevWasChange ? { separate: true } : {}),
      });
    }
    prevWasChange = true;
  };
  const emitOverlap = (f0: number, f1: number, e0: number, e1: number) => {
    const beforeSlice = referenceOnLeft
      ? fixedTokens.slice(f0, f1)
      : editedTokens.slice(e0, e1);
    const afterSlice = referenceOnLeft
      ? editedTokens.slice(e0, e1)
      : fixedTokens.slice(f0, f1);
    if (!beforeSlice.length && !afterSlice.length) return;
    const sub = alignment(beforeSlice, afterSlice, key);
    for (const [subIndex, part] of sub.entries()) {
      const isChange = Boolean(part.added || part.removed);
      if (subIndex === 0 && isChange && prevWasChange) {
        result.push({ ...part, separate: true });
      } else {
        result.push(part);
      }
      prevWasChange = isChange;
    }
  };

  let i = 0;
  let j = 0;
  let o = 0;
  let f = 0;
  let e = 0;
  while (i < fo.length || j < oe.length) {
    const foSpan = fo[i];
    const oeSpan = oe[j];
    const foZero =
      Boolean(foSpan?.changed) && foSpan.oStart === o && foSpan.oEnd === o;
    const oeZero =
      Boolean(oeSpan?.changed) && oeSpan.oStart === o && oeSpan.oEnd === o;
    if (foZero && oeZero) {
      emitOverlap(foSpan.fStart, foSpan.fEnd, oeSpan.eStart, oeSpan.eEnd);
      f = foSpan.fEnd;
      e = oeSpan.eEnd;
      i++;
      j++;
      continue;
    }
    if (
      foZero &&
      !(
        oeSpan?.changed &&
        oeSpan.oStart === o &&
        sharesRestoredTokens(
          foSpan.fStart,
          foSpan.fEnd,
          oeSpan.eStart,
          oeSpan.eEnd,
        )
      )
    ) {
      emitChange(foSpan.fStart, foSpan.fEnd, e, e);
      f = foSpan.fEnd;
      i++;
      continue;
    }
    if (oeZero) {
      emitChange(f, f, oeSpan.eStart, oeSpan.eEnd);
      e = oeSpan.eEnd;
      j++;
      continue;
    }
    if (!foSpan.changed && !oeSpan.changed) {
      const step = Math.min(foSpan.oEnd, oeSpan.oEnd) - o;
      emitEqual(step);
      o += step;
      f += step;
      e += step;
      if (o === foSpan.oEnd) i++;
      if (o === oeSpan.oEnd) j++;
      continue;
    }
    if (foSpan.changed && !oeSpan.changed && foSpan.oEnd <= oeSpan.oEnd) {
      const len = foSpan.oEnd - o;
      emitChange(foSpan.fStart, foSpan.fEnd, e, e + len);
      o = foSpan.oEnd;
      f = foSpan.fEnd;
      e += len;
      i++;
      if (o === oeSpan.oEnd) j++;
      continue;
    }
    if (oeSpan.changed && !foSpan.changed && oeSpan.oEnd <= foSpan.oEnd) {
      const nextFo = fo[i + 1];
      if (
        oeSpan.oEnd === foSpan.oEnd &&
        nextFo?.changed &&
        nextFo.oStart === oeSpan.oEnd &&
        nextFo.oEnd === oeSpan.oEnd &&
        sharesRestoredTokens(
          nextFo.fStart,
          nextFo.fEnd,
          oeSpan.eStart,
          oeSpan.eEnd,
        )
      ) {
        emitOverlap(f, nextFo.fEnd, e, oeSpan.eEnd);
        o = oeSpan.oEnd;
        f = nextFo.fEnd;
        e = oeSpan.eEnd;
        i += 2;
        j++;
        continue;
      }
      const len = oeSpan.oEnd - o;
      emitOverlap(f, f + len, oeSpan.eStart, oeSpan.eEnd);
      o = oeSpan.oEnd;
      f += len;
      e = oeSpan.eEnd;
      j++;
      if (o === foSpan.oEnd) i++;
      continue;
    }
    let syncO = Math.max(
      foSpan.changed ? foSpan.oEnd : o,
      oeSpan.changed ? oeSpan.oEnd : o,
    );
    const eStart = e;
    let extended = true;
    while (extended) {
      extended = false;
      while (i < fo.length && fo[i].oStart <= syncO) {
        if (fo[i].oEnd < syncO) {
          i++;
        } else if (fo[i].oEnd === syncO) {
          if (
            fo[i].oStart === syncO &&
            !(
              fo[i].changed &&
              sharesRestoredTokens(
                fo[i].fStart,
                fo[i].fEnd,
                eStart,
                j < oe.length ? oe[j].eEnd : editedTokens.length,
              )
            )
          )
            break;
          i++;
        } else if (fo[i].changed) {
          syncO = fo[i].oEnd;
          i++;
          extended = true;
        } else {
          break;
        }
      }
      while (j < oe.length && oe[j].oStart < syncO) {
        if (oe[j].oEnd <= syncO) {
          j++;
        } else if (oe[j].changed) {
          syncO = oe[j].oEnd;
          j++;
          extended = true;
        } else {
          break;
        }
      }
    }
    const fEnd =
      i < fo.length && fo[i].oStart < syncO
        ? fo[i].fStart + (syncO - fo[i].oStart)
        : i < fo.length
          ? fo[i].fStart
          : fixedTokens.length;
    const eEnd =
      j < oe.length && oe[j].oStart < syncO
        ? oe[j].eStart + (syncO - oe[j].oStart)
        : j < oe.length
          ? oe[j].eStart
          : editedTokens.length;
    emitOverlap(f, fEnd, e, eEnd);
    o = syncO;
    f = fEnd;
    e = eEnd;
  }
  return result;
}

function proseBarrier(node: JSONContent) {
  return (
    node.type !== "text" ||
    node.marks?.some((mark) =>
      ["criticChange", "commentRef", "code"].includes(mark.type),
    )
  );
}

/** Count changed characters on both sides so a large insertion alone
 * cannot turn a mostly intact passage into a replacement. YAML fields
 * share a text block, so measure each line independently. */
function rewriteGaps(
  parts: AlignmentPart[],
  before: JSONContent[],
  after: JSONContent[],
  yaml: boolean,
) {
  const gaps = new Set<number>();
  if (parts.length < 3) return gaps;
  let oldIndex = 0,
    newIndex = 0;
  let removed = 0,
    added = 0,
    shared = 0;
  let candidates: number[] = [];
  // An unchanged field name is outside the value being compared.
  const lineStartWidth = (line: string) =>
    yaml ? line.replace(/^[\w.-]+:/u, "").length : line.length;
  const finishLine = () => {
    const changed = Math.min(removed, added);
    // Require at least two thirds of both versions, with a floor for short edits.
    if (changed >= 24 && changed >= 2 * shared) {
      for (const index of candidates) gaps.add(index);
    }
    removed = added = shared = 0;
    candidates = [];
  };
  for (const [index, part] of parts.entries()) {
    const nodes = part.removed
      ? before.slice(oldIndex, oldIndex + part.count)
      : after.slice(newIndex, newIndex + part.count);
    if (!part.added) oldIndex += part.count;
    if (!part.removed) newIndex += part.count;
    const text = nodes.map(visibleText).join("").replace(/[ \t]/g, "");
    if (part.added || part.removed) {
      if (/[\r\n]/.test(text)) finishLine();
      else if (part.added) added += text.length;
      else removed += text.length;
      continue;
    }
    const lines = text.split(/[\r\n]/);
    shared += index === 0 ? lineStartWidth(lines[0]) : lines[0].length;
    if (lines.length > 1) {
      finishLine();
      shared = lineStartWidth(lines.at(-1) ?? "");
    } else if (index > 0 && index < parts.length - 1) {
      candidates.push(index);
    }
  }
  finishLine();
  return gaps;
}

/** The observer retains atomic runs for saved IDs; rendered prose is cleaned. */
function cleanProseAlignment(
  parts: AlignmentPart[],
  before: JSONContent[],
  after: JSONContent[],
  rewrites: Set<number>,
): AlignmentPart[] {
  const result: AlignmentPart[] = [];
  let oldIndex = 0,
    newIndex = 0,
    leftOld = 0,
    leftNew = 0,
    leftBlocked = false;
  const width = (nodes: JSONContent[]) =>
    nodes.reduce((sum, node) => sum + visibleText(node).length, 0);
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (part.added || part.removed) {
      const nodes = part.removed
        ? before.slice(oldIndex, oldIndex + part.count)
        : after.slice(newIndex, newIndex + part.count);
      if (part.removed) {
        oldIndex += part.count;
        leftOld += width(nodes);
      } else {
        newIndex += part.count;
        leftNew += width(nodes);
      }
      leftBlocked ||= nodes.some(proseBarrier);
      result.push(part);
      continue;
    }
    const oldGap = before.slice(oldIndex, oldIndex + part.count),
      newGap = after.slice(newIndex, newIndex + part.count);
    oldIndex += part.count;
    newIndex += part.count;
    let nextOld = oldIndex,
      nextNew = newIndex,
      rightOld = 0,
      rightNew = 0,
      rightBlocked = false;
    for (
      let next = index + 1;
      next < parts.length && (parts[next].added || parts[next].removed);
      next++
    ) {
      const chunk = parts[next];
      const nodes = chunk.removed
        ? before.slice(nextOld, nextOld + chunk.count)
        : after.slice(nextNew, nextNew + chunk.count);
      if (chunk.removed) {
        nextOld += chunk.count;
        rightOld += width(nodes);
      } else {
        nextNew += chunk.count;
        rightNew += width(nodes);
      }
      rightBlocked ||= nodes.some(proseBarrier);
    }
    const gap = newGap.map(visibleText).join("");
    if (
      !leftBlocked &&
      !rightBlocked &&
      !oldGap.some(proseBarrier) &&
      !newGap.some(proseBarrier) &&
      (rewrites.has(index) ||
        shouldMergeDiffGap(
          gap,
          Math.max(leftOld, leftNew),
          Math.max(rightOld, rightNew),
        ))
    ) {
      result.push(
        { ...part, added: false, removed: true },
        { ...part, added: true, removed: false },
      );
      leftOld += gap.length;
      leftNew += gap.length;
    } else {
      result.push(part);
      leftOld = 0;
      leftNew = 0;
      leftBlocked = false;
    }
  }
  return result;
}
interface CachedRun {
  oldNodes: JSONContent[];
  newNodes: JSONContent[];
  origNodes?: Array<JSONContent | undefined>;
  differences: Array<[RenderedSourceDifference, RenderedSourceDifference?]>;
}
type RunCache = WeakMap<AlignmentPart, CachedRun>;

function sameNodes(
  first: Array<JSONContent | undefined>,
  second: Array<JSONContent | undefined>,
) {
  return (
    first.length === second.length &&
    first.every((node, index) => node === second[index])
  );
}

function shiftDifference(
  difference: RenderedSourceDifference,
  oldOffset: number,
  newOffset: number,
) {
  return {
    ...difference,
    oldFrom: difference.oldFrom + oldOffset,
    oldTo: difference.oldTo + oldOffset,
    newFrom: difference.newFrom + newOffset,
    newTo: difference.newTo + newOffset,
  };
}

function compareRendered(
  before: JSONContent[],
  after: JSONContent[],
  change: CriticChangeAttrs | null,
  onDifference: DifferenceObserver | undefined,
  {
    mergeScore,
    blockRewriteScore,
    semanticKey,
  }: ReturnType<typeof createMatcher>,
  subtrees?: SubtreeCache,
  runs?: RunCache,
  alignRoot?: (
    before: JSONContent[],
    after: JSONContent[],
  ) => ReturnType<typeof alignment>,
  sameOriginalBlock?: (left: number, right: number) => boolean,
  originalInlineBlock?: (
    oldBlockIndex: number,
    newBlockIndex: number,
  ) => JSONContent | undefined,
  originalRunNodes?: (
    oldStart: number,
    oldCount: number,
    newStart: number,
    newCount: number,
  ) => Array<JSONContent | undefined>,
  referenceOnLeft = true,
  originalSubtrees?: WeakMap<JSONContent, SubtreeCache>,
): RenderedComparisonDifference {
  const oldSummary: string[] = [];
  const newSummary: string[] = [];
  const nodeHighlights = new WeakMap<JSONContent, CriticChangeKind>();
  let changed = false;
  const annotate = (
    node: JSONContent,
    kind: CriticChangeKind,
  ): JSONContent => ({
    ...node,
    ...(node.type === "text"
      ? {
          marks: [
            ...(node.marks ?? []).filter(
              (mark) => mark.type !== "criticChange",
            ),
            { type: "criticChange", attrs: { ...change, kind } },
          ],
        }
      : {}),
    ...(node.content
      ? { content: node.content.map((child) => annotate(child, kind)) }
      : {}),
  });
  const rememberSummary = (previous: JSONContent[], next: JSONContent[]) => {
    const formatting =
      previous.length > 0 &&
      next.length > 0 &&
      previous.map(visibleText).join("") === next.map(visibleText).join("");
    if (previous.length)
      oldSummary.push(summarizeComparisonContent(previous, formatting));
    if (next.length)
      newSummary.push(summarizeComparisonContent(next, formatting));
  };
  const replace = (
    previous: JSONContent[],
    next: JSONContent[],
    structural: boolean,
  ): JSONContent[] => {
    changed = true;
    if (!change) return [];
    rememberSummary(previous, next);
    const oldKind = next.length ? "substitution-old" : "deletion";
    const newKind = previous.length ? "substitution-new" : "addition";
    return [
      ...previous.map((node) => {
        const rendered = annotate(node, oldKind);
        if (structural || node.type !== "text")
          nodeHighlights.set(rendered, oldKind);
        return rendered;
      }),
      ...next.map((node) => {
        const rendered = annotate(node, newKind);
        if (structural || node.type !== "text")
          nodeHighlights.set(rendered, newKind);
        return rendered;
      }),
    ];
  };
  const alignChangedNodes = (
    previous: JSONContent[],
    next: JSONContent[],
    positional: boolean,
    paired?: (left: number, right: number) => boolean,
  ): Array<[number, number]> =>
    alignBlocksByScore(previous, next, (left, right, oldIndex, newIndex) =>
      paired?.(oldIndex, newIndex) ? 2 : mergeScore(left, right, positional),
    );
  const offsets = (nodes: JSONContent[], start: number) => {
    const positions = [start];
    for (const node of nodes)
      positions.push(positions[positions.length - 1] + nodeSize(node));
    return positions;
  };
  const report = (
    previous: JSONContent[],
    next: JSONContent[],
    oldFrom: number,
    newFrom: number,
    structural: boolean,
    observe?: DifferenceObserver,
  ) => {
    if (!observe) return;
    const formatting =
      previous.length > 0 &&
      next.length > 0 &&
      previous.map(visibleText).join("") === next.map(visibleText).join("");
    observe({
      oldFrom,
      oldTo: offsets(previous, oldFrom)[previous.length],
      newFrom,
      newTo: offsets(next, newFrom)[next.length],
      structural,
      oldText: previous.length
        ? summarizeComparisonContent(previous, formatting)
        : "",
      newText: next.length ? summarizeComparisonContent(next, formatting) : "",
    });
  };
  const mergeNode = (
    previous: JSONContent,
    next: JSONContent,
    oldFrom: number,
    newFrom: number,
    observe?: DifferenceObserver,
    origNode?: JSONContent,
  ): JSONContent => {
    const previousAttributes = semanticAttributes(
      previous.type,
      previous.attrs,
    );
    const nextAttributes = semanticAttributes(next.type, next.attrs);
    const changedAttributes =
      canonical(previousAttributes) !== canonical(nextAttributes);
    const inline = TEXT_BLOCKS.has(next.type ?? "");
    const oldChildren = previous.content ?? [];
    const newChildren = next.content ?? [];
    const origChildren =
      origNode && origNode.type === next.type && origNode.type === previous.type
        ? (origNode.content ?? [])
        : undefined;
    const rendered = {
      ...next,
      content: mergeChildren(
        inline ? textTokens(oldChildren) : oldChildren,
        inline ? textTokens(newChildren) : newChildren,
        next.type ?? "",
        oldFrom + 1,
        newFrom + 1,
        changedAttributes ? undefined : observe,
        origChildren
          ? inline
            ? textTokens(origChildren)
            : origChildren
          : undefined,
      ),
    };
    if (changedAttributes) {
      changed = true;
      const keys = [
        ...new Set([
          ...Object.keys(previousAttributes),
          ...Object.keys(nextAttributes),
        ]),
      ].filter(
        (key) =>
          canonical(previousAttributes[key]) !== canonical(nextAttributes[key]),
      );
      const describe = (node: JSONContent) =>
        `${node.type} attributes: ${keys.map((key) => `${key}=${canonical(node.attrs?.[key])}`).join(", ")}`;
      if (change) {
        oldSummary.push(describe(previous));
        newSummary.push(describe(next));
        nodeHighlights.set(rendered, "substitution-new");
      }
      observe?.({
        oldFrom,
        oldTo: oldFrom + nodeSize(previous),
        newFrom,
        newTo: newFrom + nodeSize(next),
        structural: true,
        oldText: describe(previous),
        newText: describe(next),
      });
    }
    return rendered;
  };
  const mergeChildren = (
    previous: JSONContent[],
    next: JSONContent[],
    parent: string,
    oldFrom: number,
    newFrom: number,
    observe?: DifferenceObserver,
    origChildren?: JSONContent[],
  ): JSONContent[] => {
    const inline = TEXT_BLOCKS.has(parent);
    const aligned =
      parent === "doc" && alignRoot
        ? alignRoot(previous, next)
        : inline && origChildren
          ? threeWayInlineAlignment(
              referenceOnLeft ? previous : next,
              origChildren,
              referenceOnLeft ? next : previous,
              referenceOnLeft,
              semanticKey,
            )
          : alignment(previous, next, semanticKey);
    const rewrites =
      parent === "paragraph" || parent === "yamlFrontmatter"
        ? rewriteGaps(aligned, previous, next, parent === "yamlFrontmatter")
        : undefined;
    const parts =
      change && rewrites
        ? cleanProseAlignment(aligned, previous, next, rewrites)
        : aligned;
    let oldIndex = 0;
    let newIndex = 0;
    const result: JSONContent[] = [];
    let oldPosition = oldFrom;
    let newPosition = newFrom;
    const nestedLookup =
      !inline && origChildren && parent !== "doc"
        ? (() => {
            const fixedChildren = referenceOnLeft ? previous : next;
            const editedChildren = referenceOnLeft ? next : previous;
            const fixedMap = pairedBlockIndices(
              fixedChildren,
              origChildren,
              semanticKey,
              true,
              (left, right) => mergeScore(left, right, false),
            );
            const origMap = pairedBlockIndices(
              origChildren,
              editedChildren,
              semanticKey,
              true,
              blockRewriteScore,
            );
            return (oldBlockIndex: number, newBlockIndex: number) => {
              const fixedIdx = referenceOnLeft ? oldBlockIndex : newBlockIndex;
              const editedIdx = referenceOnLeft ? newBlockIndex : oldBlockIndex;
              const origIdx = origMap[editedIdx];
              return origIdx !== undefined && fixedMap[origIdx] === fixedIdx
                ? origChildren[origIdx]
                : undefined;
            };
          })()
        : undefined;
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index];
      if (!part.added && !part.removed) {
        const equalNodes = next.slice(newIndex, newIndex + part.count);
        newIndex += part.count;
        oldIndex += part.count;
        if (change) result.push(...equalNodes);
        const width = offsets(equalNodes, 0)[equalNodes.length];
        oldPosition += width;
        newPosition += width;
        continue;
      }
      const rewriteGapBefore = rewrites?.has(index - 1);
      const oldNodes: JSONContent[] = [];
      const newNodes: JSONContent[] = [];
      const runStart = index;
      while (
        index < parts.length &&
        (parts[index].added || parts[index].removed) &&
        !(index > runStart && (parts[index] as SeparatedAlignmentPart).separate)
      ) {
        const chunk = parts[index];
        if (chunk.removed) {
          oldNodes.push(...previous.slice(oldIndex, oldIndex + chunk.count));
          oldIndex += chunk.count;
        } else {
          newNodes.push(...next.slice(newIndex, newIndex + chunk.count));
          newIndex += chunk.count;
        }
        index++;
      }
      index--;
      const oldBlockOffset = oldIndex - oldNodes.length;
      const newBlockOffset = newIndex - newNodes.length;
      const runOldStart = oldPosition;
      const runNewStart = newPosition;
      const oldOffsets = offsets(oldNodes, runOldStart);
      const newOffsets = offsets(newNodes, runNewStart);
      oldPosition = oldOffsets[oldNodes.length];
      newPosition = newOffsets[newNodes.length];
      const runOrigNodes =
        parent === "doc" && originalRunNodes
          ? originalRunNodes(
              oldBlockOffset,
              oldNodes.length,
              newBlockOffset,
              newNodes.length,
            )
          : undefined;
      const run = parent === "doc" && observe ? runs?.get(part) : undefined;
      if (
        run &&
        observe &&
        sameNodes(run.oldNodes, oldNodes) &&
        sameNodes(run.newNodes, newNodes) &&
        (!runOrigNodes ||
          (run.origNodes !== undefined &&
            sameNodes(run.origNodes, runOrigNodes)))
      ) {
        for (const [local, nested] of run.differences)
          observe(
            shiftDifference(local, runOldStart, runNewStart),
            nested ?? local,
          );
        continue;
      }
      let reportRun: DifferenceObserver | undefined =
        rewriteGapBefore && observe
          ? (event) => observe({ ...event, rewriteGapBefore })
          : observe;
      if (runs && parent === "doc" && observe) {
        const differences: CachedRun["differences"] = [];
        runs.set(part, {
          oldNodes,
          newNodes,
          origNodes: runOrigNodes,
          differences,
        });
        reportRun = (event, nested) => {
          const local = shiftDifference(event, -runOldStart, -runNewStart);
          differences.push([local, nested]);
          observe(event, nested ?? local);
        };
      }
      const replaceRange = (
        oldStart: number,
        oldEnd: number,
        newStart: number,
        newEnd: number,
      ) => {
        const oldSlice = oldNodes.slice(oldStart, oldEnd);
        const newSlice = newNodes.slice(newStart, newEnd);
        report(
          oldSlice,
          newSlice,
          oldOffsets[oldStart],
          newOffsets[newStart],
          !inline,
          reportRun,
        );
        result.push(...replace(oldSlice, newSlice, !inline));
      };
      const mergeAt = (oldOffset: number, newOffset: number) => {
        const oldNode = oldNodes[oldOffset];
        const newNode = newNodes[newOffset];
        const oldFrom = oldOffsets[oldOffset];
        const newFrom = newOffsets[newOffset];
        const origNode =
          parent === "doc"
            ? originalInlineBlock?.(
                oldBlockOffset + oldOffset,
                newBlockOffset + newOffset,
              )
            : nestedLookup?.(
                oldBlockOffset + oldOffset,
                newBlockOffset + newOffset,
              );
        if (!subtrees || !reportRun)
          return mergeNode(
            oldNode,
            newNode,
            oldFrom,
            newFrom,
            reportRun,
            origNode,
          );
        let cache = subtrees;
        if (origNode && originalSubtrees) {
          let scoped = originalSubtrees.get(origNode);
          if (!scoped) {
            scoped = new WeakMap();
            originalSubtrees.set(origNode, scoped);
          }
          cache = scoped;
        }
        let row = cache.get(oldNode);
        if (!row) {
          row = new WeakMap();
          cache.set(oldNode, row);
        }
        let local = row.get(newNode);
        if (!local) {
          local = [];
          const differences = local;
          mergeNode(
            oldNode,
            newNode,
            0,
            0,
            (event) => differences.push(event),
            origNode,
          );
          row.set(newNode, local);
        }
        for (const event of local)
          reportRun(shiftDifference(event, oldFrom, newFrom), event);
        return newNode;
      };
      const positional = POSITIONAL_CHILDREN.has(parent);
      if (inline) {
        replaceRange(0, oldNodes.length, 0, newNodes.length);
      } else if (
        oldNodes.length === newNodes.length &&
        oldNodes.every(
          (node, offset) => mergeScore(node, newNodes[offset], positional) > 0,
        )
      ) {
        result.push(...oldNodes.map((_, offset) => mergeAt(offset, offset)));
      } else {
        let oldStart = 0;
        let newStart = 0;
        const containerPair =
          parent === "doc" &&
          sameOriginalBlock &&
          (oldNodes.length > 1 || newNodes.length > 1)
            ? (left: number, right: number) =>
                sameOriginalBlock(oldBlockOffset + left, newBlockOffset + right)
            : nestedLookup && (oldNodes.length > 1 || newNodes.length > 1)
              ? (left: number, right: number) =>
                  nestedLookup(
                    oldBlockOffset + left,
                    newBlockOffset + right,
                  ) !== undefined
              : undefined;
        for (const [oldIndex, newIndex] of alignChangedNodes(
          oldNodes,
          newNodes,
          positional,
          containerPair,
        )) {
          if (oldIndex > oldStart || newIndex > newStart)
            replaceRange(oldStart, oldIndex, newStart, newIndex);
          if (mergeScore(oldNodes[oldIndex], newNodes[newIndex], positional))
            result.push(mergeAt(oldIndex, newIndex));
          else replaceRange(oldIndex, oldIndex + 1, newIndex, newIndex + 1);
          oldStart = oldIndex + 1;
          newStart = newIndex + 1;
        }
        if (oldStart < oldNodes.length || newStart < newNodes.length)
          replaceRange(oldStart, oldNodes.length, newStart, newNodes.length);
      }
    }
    return inline ? joinText(result) : result;
  };
  const content = mergeChildren(before, after, "doc", 0, 0, onDifference);
  const blockHighlights: ControlledReviewBlockHighlight[] = [];
  const measure = (nodes: JSONContent[], offset: number) => {
    let position = offset;
    for (const node of nodes) {
      const size = nodeSize(node);
      const kind = nodeHighlights.get(node);
      if (kind)
        blockHighlights.push({
          from: position,
          to: position + size,
          kind,
          changeId: change?.changeId ?? "",
        });
      if (node.content) measure(node.content, position + 1);
      position += size;
    }
  };
  if (change) measure(content, 0);
  return {
    content,
    blockHighlights,
    oldText: oldSummary.filter(Boolean).join(" … "),
    newText: newSummary.filter(Boolean).join(" … "),
    changed,
  };
}
