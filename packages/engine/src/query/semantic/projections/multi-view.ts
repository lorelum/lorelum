import type { EffectivePractice } from "../../../local-store";
import type { EmbeddingInput, PracticeVectorProjection } from "../representation";
import { createEmbeddingInput, createPracticeVectorProjection } from "./identity";
import type { DocumentProjection, DocumentProjectionRecipe } from "./types";

/**
 * Views are cut by an estimated token budget, not by a character count: a
 * character budget silently truncates at the model context about four times
 * sooner for CJK text than for Latin text.
 */
export const SEMANTIC_VIEW_MAX_ESTIMATED_TOKENS = 384;

export const multiViewDocumentProjectionRecipe: DocumentProjectionRecipe = Object.freeze({
  projectionId: "multi-view-vector",
  version: 6,
});

interface MarkdownUnit {
  readonly headingPath: readonly string[];
  readonly text: string;
}

type ProjectionPractice = EffectivePractice["practice"];

function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}

function charTokenCost(code: number): number {
  return isCjkCodePoint(code) ? 1 : 0.25;
}

/** Conservative O(N) token estimate: CJK ideographs and kana cost about one token each. */
export function estimatedTokens(text: string): number {
  let tokens = 0;
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    tokens += charTokenCost(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return tokens;
}

function joinNonEmpty(values: readonly string[]): string {
  return values
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .join("\n\n");
}

function antiPatternTriggers(practice: ProjectionPractice): string {
  return (
    practice.anti_patterns
      // The anti-pattern id is a slug: embedding it would smuggle a lexical anchor in.
      ?.map((antiPattern) => `${antiPattern.name}\n${antiPattern.description}`)
      .join("\n\n") ?? ""
  );
}

function taskCardText(practice: ProjectionPractice): string {
  return joinNonEmpty([
    practice.title,
    practice.applies_when,
    practice.stage,
    antiPatternTriggers(practice),
  ]);
}

function markdownUnits(body: string): readonly MarkdownUnit[] {
  const normalized = body.includes("\r") ? body.replace(/\r\n?/g, "\n") : body;
  const lines = normalized.split("\n");
  const headingPath: string[] = [];
  const current: string[] = [];
  const units: MarkdownUnit[] = [];
  const flush = () => {
    const text = current.join("\n").trim();
    current.length = 0;
    if (text.length > 0) units.push({ headingPath: [...headingPath], text });
  };

  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading !== null) {
      flush();
      const level = heading[1]!.length;
      headingPath.splice(level - 1);
      headingPath.push(heading[2]!.trim());
      continue;
    }
    if (line.trim().length === 0) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return units;
}

const NON_WHITESPACE_CHAR = /\S/;

/** O(L) linear hard-split using a running token accumulator. */
function hardSplit(text: string, maximum: number): readonly string[] {
  const chunks: string[] = [];
  let start = 0;
  let hasNonSpace = false;
  let tokens = 0;
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const cost = charTokenCost(cp);
    if (hasNonSpace && tokens + cost > maximum) {
      const piece = text.slice(start, i).trim();
      if (piece.length > 0) chunks.push(piece);
      start = i;
      tokens = 0;
      hasNonSpace = false;
    }
    if (!hasNonSpace) {
      // Fast ASCII path, falling back to Unicode \S (handles NBSP, ideographic space, etc.).
      hasNonSpace =
        cp < 0x80
          ? cp !== 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d && cp !== 0x0b && cp !== 0x0c
          : NON_WHITESPACE_CHAR.test(text.slice(i, i + step));
    }
    tokens += cost;
    i += step;
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) chunks.push(tail);
  return chunks;
}

function splitByTokenBudget(text: string, maximum: number): readonly string[] {
  const whole = text.trim();
  if (whole.length === 0) return [];
  if (estimatedTokens(whole) <= maximum) return [whole];

  const sentences = text
    .split(/(?<=[.!?\u3002\uFF01\uFF1F])/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const chunks: string[] = [];
  let current = "";
  let currentTokens = 0;
  const push = () => {
    const value = current.trim();
    current = "";
    currentTokens = 0;
    if (value.length > 0) chunks.push(value);
  };

  for (const sentence of sentences) {
    const sentenceTokens = estimatedTokens(sentence);
    if (sentenceTokens > maximum) {
      push();
      chunks.push(...hardSplit(sentence, maximum));
      continue;
    }
    const separatorTokens = current.length === 0 ? 0 : 0.25;
    if (currentTokens + separatorTokens + sentenceTokens > maximum) {
      push();
      current = sentence;
      currentTokens = sentenceTokens;
    } else {
      current = current.length === 0 ? sentence : `${current} ${sentence}`;
      currentTokens += separatorTokens + sentenceTokens;
    }
  }
  push();
  return chunks;
}

function headingPrefix(headingPath: readonly string[], maximum: number): string {
  const segments = [...headingPath];
  while (segments.length > 1 && estimatedTokens(segments.join(" > ")) > maximum) segments.shift();
  const heading = segments.join(" > ");
  return estimatedTokens(heading) > maximum ? (hardSplit(heading, maximum)[0] ?? "") : heading;
}

function bodyChunkTexts(body: string): readonly string[] {
  const chunks: string[] = [];
  for (const unit of markdownUnits(body)) {
    const heading = headingPrefix(unit.headingPath, SEMANTIC_VIEW_MAX_ESTIMATED_TOKENS / 2);
    const prefix = heading.length === 0 ? "" : `${heading}\n\n`;
    const budget = SEMANTIC_VIEW_MAX_ESTIMATED_TOKENS - estimatedTokens(prefix);
    for (const part of splitByTokenBudget(unit.text, budget)) {
      chunks.push(`${prefix}${part}`);
    }
  }
  return chunks;
}

export function projectMultiViewDocument(
  effective: EffectivePractice,
  recipe: DocumentProjectionRecipe = multiViewDocumentProjectionRecipe,
): PracticeVectorProjection {
  const inputs: EmbeddingInput[] = [];
  const add = (channel: string, texts: readonly string[]): void => {
    for (let ordinal = 0; ordinal < texts.length; ordinal++) {
      inputs.push(createEmbeddingInput(recipe, channel, ordinal, texts[ordinal]!));
    }
  };
  add(
    "task-card",
    splitByTokenBudget(taskCardText(effective.practice), SEMANTIC_VIEW_MAX_ESTIMATED_TOKENS),
  );
  add("body", bodyChunkTexts(effective.practice.body ?? ""));
  return createPracticeVectorProjection(effective, inputs);
}

export const multiViewDocumentProjection: DocumentProjection = Object.freeze<DocumentProjection>({
  recipe: multiViewDocumentProjectionRecipe,
  project: (practice) => projectMultiViewDocument(practice, multiViewDocumentProjectionRecipe),
});
