import type { Practice } from "@lorelum/format";

import type { CanonicalPractice, PracticeSnapshot } from "./types";

function normalizeLineEndings(value: string): string {
  return value.includes("\r") ? value.replace(/\r\n?/g, "\n") : value;
}

type ReadonlyPractice = {
  readonly id: string;
  readonly title: string;
  readonly stage: string;
  readonly tech_stack: readonly string[];
  readonly applies_when: string;
  readonly severity?: Practice["severity"] | undefined;
  readonly body?: string | undefined;
  readonly anti_patterns?:
    | readonly Readonly<NonNullable<Practice["anti_patterns"]>[number]>[]
    | undefined;
};

/**
 * Build the canonical JSON and SHA-256 digest for one Practice in a single pass.
 * Key order is fixed; author-provided array order is preserved.
 */
export function canonicalizePractice(practice: ReadonlyPractice): CanonicalPractice {
  const canonicalObject = {
    id: normalizeLineEndings(practice.id),
    title: normalizeLineEndings(practice.title),
    stage: normalizeLineEndings(practice.stage),
    tech_stack: practice.tech_stack.map(normalizeLineEndings),
    applies_when: normalizeLineEndings(practice.applies_when),
    severity: practice.severity ?? "warn",
    body: normalizeLineEndings(practice.body ?? ""),
    anti_patterns: (practice.anti_patterns ?? []).map((antiPattern) => ({
      id: normalizeLineEndings(antiPattern.id),
      name: normalizeLineEndings(antiPattern.name),
      description: normalizeLineEndings(antiPattern.description),
      severity: antiPattern.severity ?? "warn",
    })),
  };
  const canonicalContent = JSON.stringify(canonicalObject);
  const contentDigest = new Bun.CryptoHasher("sha256").update(canonicalContent).digest("hex");
  return {
    practice: canonicalObject as unknown as PracticeSnapshot,
    canonicalContent,
    contentDigest,
  };
}
