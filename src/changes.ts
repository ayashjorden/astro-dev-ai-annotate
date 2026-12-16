import { diffArrays } from "diff";
import { createTypeId } from "./ids.js";
import type {
  AnnotationItem,
  ChangeKind,
  ChangeSummary,
  RevertConflict,
} from "./types.js";

export interface ChangeRecord extends ChangeSummary {
  /** Absolute path on disk (validated inside projectRoot before writing). */
  absPath: string;
  /** Removed line tokens (with original newline suffixes) for `kind === "hunk"`. */
  beforeLines: string[];
  /** Added line tokens (with original newline suffixes) for `kind === "hunk"`. */
  afterLines: string[];
  /** Up to 2 unchanged line tokens immediately before the hunk in `after`. */
  contextBefore: string[];
  /** Up to 2 unchanged line tokens immediately after the hunk in `after`. */
  contextAfter: string[];
  /** Whether the hunk started at token index 0 in `after`. */
  atFileStart: boolean;
  /** Whether the hunk ended at `afterTokens.length` in `after`. */
  atFileEnd: boolean;
  /** Full file content for `kind === "created"` or `"deleted"`. */
  fullFileSnapshot?: string;
}

/**
 * Split file content into line tokens preserving each line's exact `\r?\n`
 * suffix so `splitLinesExact(s).join("") === s` byte-for-byte.
 */
export function splitLinesExact(content: string): string[] {
  if (content.length === 0) return [];
  const matches = content.match(/[^\r\n]*(?:\r?\n|$)/g);
  if (!matches) return [content];
  // `match` with `$` appends one trailing empty string at end of input
  if (matches.length > 0 && matches[matches.length - 1] === "") {
    matches.pop();
  }
  return matches;
}

/**
 * Strip common Markdown/MDX/HTML formatting so rendered browser text can be
 * matched against raw Markdown source lines.
 */
export function stripMarkdownForMatch(input: string): string {
  return input
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^[ \t]*(?:#{1,6}|>|-|\*|\+|\d+\.)[ \t]+/gm, "")
    .replace(/(\*\*|__|~~|\*|_)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function wordsOf(normalized: string): string[] {
  if (!normalized) return [];
  return normalized.split(/[^a-z0-9]+/i).filter((w) => w.length >= 2);
}

function wordOverlapRatio(
  shorterWords: string[],
  longerSet: Set<string>
): number {
  if (shorterWords.length === 0) return 0;
  let hits = 0;
  for (const w of shorterWords) {
    if (longerSet.has(w)) hits++;
  }
  return hits / shorterWords.length;
}

function scoreProseOverlap(sourceNorm: string, ann: AnnotationItem): number {
  if (!sourceNorm) return 0;
  const sourceWords = wordsOf(sourceNorm);
  const sourceSet = new Set(sourceWords);

  let best = 0;

  if (ann.selectedText) {
    const selNorm = stripMarkdownForMatch(ann.selectedText);
    if (selNorm.length >= 3) {
      if (
        sourceNorm.includes(selNorm) ||
        (sourceNorm.length >= 4 && selNorm.includes(sourceNorm))
      ) {
        best = Math.max(best, 1.0);
      } else {
        const selWords = wordsOf(selNorm);
        if (selWords.length >= 2) {
          const ratio = wordOverlapRatio(selWords, sourceSet);
          if (ratio >= 0.6) best = Math.max(best, 0.85 * ratio);
        }
      }
    }
  }

  const blockNorm = stripMarkdownForMatch(ann.text);
  if (blockNorm.length >= 3) {
    if (sourceNorm.includes(blockNorm)) {
      best = Math.max(best, 0.9);
    } else if (sourceNorm.length >= 6 && blockNorm.includes(sourceNorm)) {
      best = Math.max(best, 0.82);
    } else {
      const blockWords = wordsOf(blockNorm);
      const [shorter, longerSet] =
        blockWords.length <= sourceWords.length
          ? [blockWords, sourceSet]
          : [sourceWords, new Set(blockWords)];
      if (shorter.length >= 3) {
        const ratio = wordOverlapRatio(shorter, longerSet);
        if (ratio >= 0.55) best = Math.max(best, 0.75 * ratio);
      }
    }
  }

  return best;
}

function attributeSingleChange(
  change: Pick<
    ChangeRecord,
    | "kind"
    | "originalText"
    | "replacementText"
    | "contextBefore"
    | "contextAfter"
  >,
  annotations: AnnotationItem[]
): string[] {
  if (annotations.length === 0) return [];

  const targeted = annotations.filter((a) => a.tagName !== "page");
  const wholePage = annotations.filter((a) => a.tagName === "page");

  const origNorm = stripMarkdownForMatch(change.originalText);

  if (origNorm.length > 0 && targeted.length > 0) {
    const scored = targeted
      .map((ann) => ({ id: ann.id, score: scoreProseOverlap(origNorm, ann) }))
      .filter((s) => s.score >= 0.55)
      .sort((a, b) => b.score - a.score);

    if (scored.length > 0) {
      const top = scored[0].score;
      const cutoff = top >= 0.85 ? 0.75 : 0.55;
      return scored.filter((s) => s.score >= cutoff).map((s) => s.id);
    }
  } else if (
    origNorm.length === 0 &&
    change.kind === "hunk" &&
    targeted.length > 0
  ) {
    // Pure insertion: match against immediate surrounding lines in the file
    const neighborNorm = stripMarkdownForMatch(
      [...change.contextBefore, ...change.contextAfter].join(" ")
    );
    if (neighborNorm.length > 0) {
      const scored = targeted
        .map((ann) => ({
          id: ann.id,
          score: scoreProseOverlap(neighborNorm, ann),
        }))
        .filter((s) => s.score >= 0.55)
        .sort((a, b) => b.score - a.score);
      if (scored.length > 0) {
        return [scored[0].id];
      }
    }
  }

  if (wholePage.length > 0) {
    return wholePage.map((a) => a.id);
  }

  return [];
}

export function buildJobChanges(params: {
  jobId: string;
  toRelativePosix: (absPath: string) => string;
  annotations: AnnotationItem[];
  before: Map<string, string>;
  after: Map<string, string>;
}): ChangeRecord[] {
  const { jobId, toRelativePosix, annotations, before, after } = params;
  const allPaths = Array.from(
    new Set([...before.keys(), ...after.keys()])
  ).sort();
  const records: ChangeRecord[] = [];

  for (const absPath of allPaths) {
    const hadBefore = before.has(absPath);
    const hasAfter = after.has(absPath);
    const prevContent = before.get(absPath) ?? "";
    const nextContent = after.get(absPath) ?? "";

    if (hadBefore && hasAfter && prevContent === nextContent) {
      continue;
    }

    const relFile = toRelativePosix(absPath);

    if (!hadBefore && hasAfter) {
      const draft = {
        kind: "created" as ChangeKind,
        originalText: "",
        replacementText: nextContent.trim(),
        contextBefore: [] as string[],
        contextAfter: [] as string[],
      };
      records.push({
        changeId: createTypeId("chg"),
        jobId,
        kind: "created",
        file: relFile,
        absPath,
        line: 1,
        originalText: draft.originalText,
        replacementText: draft.replacementText,
        annotationIds: attributeSingleChange(draft, annotations),
        reverted: false,
        beforeLines: [],
        afterLines: [],
        contextBefore: [],
        contextAfter: [],
        atFileStart: true,
        atFileEnd: true,
        fullFileSnapshot: nextContent,
      });
      continue;
    }

    if (hadBefore && !hasAfter) {
      const draft = {
        kind: "deleted" as ChangeKind,
        originalText: prevContent.trim(),
        replacementText: "",
        contextBefore: [] as string[],
        contextAfter: [] as string[],
      };
      records.push({
        changeId: createTypeId("chg"),
        jobId,
        kind: "deleted",
        file: relFile,
        absPath,
        line: 1,
        originalText: draft.originalText,
        replacementText: draft.replacementText,
        annotationIds: attributeSingleChange(draft, annotations),
        reverted: false,
        beforeLines: [],
        afterLines: [],
        contextBefore: [],
        contextAfter: [],
        atFileStart: true,
        atFileEnd: true,
        fullFileSnapshot: prevContent,
      });
      continue;
    }

    // Modified file: split into exact line tokens and extract contiguous hunks
    const beforeTokens = splitLinesExact(prevContent);
    const afterTokens = splitLinesExact(nextContent);
    const parts = diffArrays(beforeTokens, afterTokens);

    let afterCursor = 0;
    let i = 0;
    while (i < parts.length) {
      const part = parts[i];
      if (!part.added && !part.removed) {
        afterCursor += part.value.length;
        i += 1;
        continue;
      }

      const beforeLines: string[] = [];
      const afterLines: string[] = [];
      const hunkAfterStart = afterCursor;

      while (i < parts.length && (parts[i].added || parts[i].removed)) {
        if (parts[i].removed) {
          beforeLines.push(...parts[i].value);
        }
        if (parts[i].added) {
          afterLines.push(...parts[i].value);
          afterCursor += parts[i].value.length;
        }
        i += 1;
      }

      const hunkAfterEnd = hunkAfterStart + afterLines.length;
      const contextBefore = afterTokens.slice(
        Math.max(0, hunkAfterStart - 2),
        hunkAfterStart
      );
      const contextAfter = afterTokens.slice(
        hunkAfterEnd,
        Math.min(afterTokens.length, hunkAfterEnd + 2)
      );

      const originalText = beforeLines.join("").replace(/\r?\n$/, "");
      const replacementText = afterLines.join("").replace(/\r?\n$/, "");

      const draft = {
        kind: "hunk" as ChangeKind,
        originalText,
        replacementText,
        contextBefore,
        contextAfter,
      };

      records.push({
        changeId: createTypeId("chg"),
        jobId,
        kind: "hunk",
        file: relFile,
        absPath,
        line: hunkAfterStart + 1,
        originalText,
        replacementText,
        annotationIds: attributeSingleChange(draft, annotations),
        reverted: false,
        beforeLines,
        afterLines,
        contextBefore,
        contextAfter,
        atFileStart: hunkAfterStart === 0,
        atFileEnd: hunkAfterEnd === afterTokens.length,
      });
    }
  }

  return records;
}

export function toChangeSummary(record: ChangeRecord): ChangeSummary {
  return {
    changeId: record.changeId,
    jobId: record.jobId,
    kind: record.kind,
    file: record.file,
    line: record.line,
    originalText: record.originalText,
    replacementText: record.replacementText,
    annotationIds: [...record.annotationIds],
    reverted: record.reverted,
  };
}

function findSequenceMatches(
  tokens: string[],
  pre: string[],
  body: string[],
  post: string[],
  requireStart: boolean,
  requireEnd: boolean
): number[] {
  const seqLen = pre.length + body.length + post.length;
  if (seqLen > tokens.length) return [];

  if (requireStart && requireEnd && tokens.length !== seqLen) {
    return [];
  }

  const minPos = requireEnd ? tokens.length - seqLen : 0;
  const maxPos = requireStart ? 0 : tokens.length - seqLen;
  const matches: number[] = [];

  for (let pos = minPos; pos <= maxPos; pos++) {
    let ok = true;
    for (let j = 0; j < pre.length; j++) {
      if (tokens[pos + j] !== pre[j]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;

    const bodyOffset = pos + pre.length;
    for (let j = 0; j < body.length; j++) {
      if (tokens[bodyOffset + j] !== body[j]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;

    const postOffset = bodyOffset + body.length;
    for (let j = 0; j < post.length; j++) {
      if (tokens[postOffset + j] !== post[j]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push(pos);
  }

  return matches;
}

/**
 * Attempt to reverse a single hunk against `currentTokens`.
 * Returns updated tokens on clean match, or `null` if the hunk's lines (or
 * required deletion boundary) were modified since the AI edit.
 */
export function reverseHunkTokens(
  currentTokens: string[],
  hunk: ChangeRecord
): string[] | null {
  const expectedBodyIdx = Math.max(0, hunk.line - 1);

  // Tier 1: Full (up to 2+2 lines) surrounding context
  {
    const pre = hunk.contextBefore;
    const post = hunk.contextAfter;
    const reqStart = hunk.atFileStart && pre.length === 0;
    const reqEnd = hunk.atFileEnd && post.length === 0;
    const matches = findSequenceMatches(
      currentTokens,
      pre,
      hunk.afterLines,
      post,
      reqStart,
      reqEnd
    );
    if (matches.length === 1) {
      const bodyStart = matches[0] + pre.length;
      const next = [...currentTokens];
      next.splice(bodyStart, hunk.afterLines.length, ...hunk.beforeLines);
      return next;
    }
    if (matches.length > 1 && hunk.afterLines.length > 0) {
      // Disambiguate closest to original line when full context matched
      let bestPos = matches[0];
      let bestDist = Math.abs(bestPos + pre.length - expectedBodyIdx);
      for (const m of matches.slice(1)) {
        const dist = Math.abs(m + pre.length - expectedBodyIdx);
        if (dist < bestDist) {
          bestPos = m;
          bestDist = dist;
        }
      }
      const bodyStart = bestPos + pre.length;
      const next = [...currentTokens];
      next.splice(bodyStart, hunk.afterLines.length, ...hunk.beforeLines);
      return next;
    }
  }

  // Tier 2: Immediate 1-line neighbor context (allows adjacent paragraphs to revert in any order)
  {
    const pre1 = hunk.contextBefore.slice(-1);
    const post1 = hunk.contextAfter.slice(0, 1);
    const hasEnoughAnchor =
      hunk.afterLines.length > 0 ||
      ((pre1.length > 0 || hunk.atFileStart) &&
        (post1.length > 0 || hunk.atFileEnd));

    if (hasEnoughAnchor) {
      const reqStart =
        hunk.atFileStart && pre1.length === 0 && hunk.afterLines.length === 0;
      const reqEnd =
        hunk.atFileEnd && post1.length === 0 && hunk.afterLines.length === 0;
      const matches = findSequenceMatches(
        currentTokens,
        pre1,
        hunk.afterLines,
        post1,
        reqStart,
        reqEnd
      );
      if (matches.length === 1) {
        const bodyStart = matches[0] + pre1.length;
        const next = [...currentTokens];
        next.splice(bodyStart, hunk.afterLines.length, ...hunk.beforeLines);
        return next;
      }
    }
  }

  // Tier 3: Unique non-trivial added lines when both neighbors changed
  if (
    hunk.afterLines.length > 0 &&
    hunk.afterLines.join("").trim().length >= 8
  ) {
    const matches = findSequenceMatches(
      currentTokens,
      [],
      hunk.afterLines,
      [],
      false,
      false
    );
    if (matches.length === 1) {
      const next = [...currentTokens];
      next.splice(matches[0], hunk.afterLines.length, ...hunk.beforeLines);
      return next;
    }
  }

  return null;
}

export function makeConflict(
  record: ChangeRecord,
  reason: string
): RevertConflict {
  return {
    changeId: record.changeId,
    file: record.file,
    line: record.line,
    reason,
  };
}
