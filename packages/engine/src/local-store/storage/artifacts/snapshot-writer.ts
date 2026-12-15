import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { PackCandidate } from "../../model";
import { ArtifactIntegrityError } from "../errors";

const NUL = Buffer.from([0]);
const LF = Buffer.from([10]);

function frontmatterFields(
  practice: PackCandidate["sources"][number]["canonicalPractice"]["practice"],
): object {
  const { id, title, stage, tech_stack, applies_when, severity, anti_patterns, triggers } =
    practice;
  return {
    id,
    title,
    stage,
    tech_stack,
    applies_when,
    ...(severity === undefined ? {} : { severity }),
    ...(anti_patterns === undefined || anti_patterns.length === 0 ? {} : { anti_patterns }),
    ...(triggers === undefined ? {} : { triggers }),
  };
}

/**
 * Materialize a candidate into a staging snapshot directory and compute its
 * exact SHA-256 artifact digest directly from the written bytes (no disk re-read).
 */
export async function writeSnapshotFromCandidate(
  snapshotPath: string,
  candidate: PackCandidate,
): Promise<string> {
  const files: { readonly rel: string; readonly bytes: Uint8Array }[] = [];
  const packBytes = Buffer.from(JSON.stringify(candidate.pack), "utf8");
  files.push({ rel: "pack.yaml", bytes: packBytes });

  if (candidate.decisions.length > 0) {
    files.push({
      rel: "decisions.yaml",
      bytes: Buffer.from(JSON.stringify(candidate.decisions), "utf8"),
    });
  }

  for (const source of candidate.sources) {
    const practice = source.canonicalPractice.practice;
    const frontmatter = JSON.stringify(frontmatterFields(practice));
    const body = practice.body ?? "";
    files.push({
      rel: source.sourcePath,
      bytes: Buffer.from(`---\n${frontmatter}\n---\n${body}`, "utf8"),
    });
  }

  for (const resource of candidate.resources) {
    files.push({ rel: resource.sourcePath, bytes: resource.bytes });
  }

  // Create each unique parent directory once before writing files in parallel.
  const dirs = new Set<string>([snapshotPath]);
  for (const file of files) {
    dirs.add(dirname(join(snapshotPath, file.rel)));
  }
  await Promise.all([...dirs].map((dir) => mkdir(dir, { recursive: true })));

  await Promise.all(
    files.map(async (file) => {
      try {
        await writeFile(join(snapshotPath, file.rel), file.bytes);
      } catch (error) {
        throw new ArtifactIntegrityError(
          snapshotPath,
          `cannot write ${file.rel}: ${error instanceof Error ? error.message : String(error)}`,
          error,
        );
      }
    }),
  );

  // Compute exact path-NUL-content-LF SHA-256 digest in memory.
  files.sort((l, r) => (l.rel < r.rel ? -1 : l.rel > r.rel ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.rel, "utf8");
    hash.update(NUL);
    hash.update(file.bytes);
    hash.update(LF);
  }
  return hash.digest("hex");
}
