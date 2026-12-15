import {
  buildReport,
  parsePackInput,
  validateResourceLinks,
  validateResourcePath,
  validateParsedPack,
  type UnvalidatedPackInput,
  type ValidatePackOptions,
  type ValidationIssue,
} from "@lorelum/format";

import { canonicalizePractice } from "./canonical-practice";
import { InvalidResourcePathError, InvalidSourcePathError, PackValidationError } from "./errors";
import type { PackCandidate, PackResource, PackSnapshot, PracticeSource } from "./types";

// eslint-disable-next-line no-control-regex -- intentionally rejects ASCII control chars in filenames
const UNSAFE_PATH_CHARS = /[\x00-\x1f\x7f\\:*<>|"?]/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])$/;

function isWindowsReservedPathSegment(segment: string): boolean {
  const dot = segment.indexOf(".");
  const baseName = (dot === -1 ? segment : segment.slice(0, dot)).toLowerCase();
  return WINDOWS_RESERVED_NAME.test(baseName);
}

/** Verify a Pack-root-relative Practice source path without resolving it on disk. */
export function isPracticeSourcePath(path: string): boolean {
  if (!/^practices\/(?:[^/]+\/)*[^/]+\.md$/.test(path) || UNSAFE_PATH_CHARS.test(path)) {
    return false;
  }
  for (const segment of path.split("/")) {
    if (segment === "." || segment === ".." || isWindowsReservedPathSegment(segment)) {
      return false;
    }
  }
  return true;
}

/** Verify a Pack-root-relative resource path without resolving it on disk. */
export function isPackResourcePath(path: string): boolean {
  return validateResourcePath(path).valid;
}

/** Construct a storage-ready candidate after the format authoring gate passes. */
export function createPackCandidate(
  input: UnvalidatedPackInput,
  sourcePathsByPracticeId: Readonly<Record<string, string>>,
  resources: readonly PackResource[] = [],
  validateOptions?: ValidatePackOptions,
): { candidate: PackCandidate; diagnostics: readonly ValidationIssue[] } {
  const parsed = parsePackInput(input, "portable");
  if (!parsed.ok) throw new PackValidationError(parsed.report);
  const { pack, practices, decisions } = parsed.value;
  const report = validateParsedPack(parsed.value, validateOptions);
  if (!report.valid) throw new PackValidationError(report);

  const practiceIds = new Set(practices.map((practice) => practice.id));
  for (const sourcePracticeId of Object.keys(sourcePathsByPracticeId)) {
    if (!practiceIds.has(sourcePracticeId)) {
      throw new InvalidSourcePathError(
        sourcePracticeId,
        sourcePathsByPracticeId[sourcePracticeId] ?? "(missing)",
      );
    }
  }

  const seenPaths = new Set<string>();
  const sources: PracticeSource[] = practices.map((practice) => {
    const sourcePath = Object.hasOwn(sourcePathsByPracticeId, practice.id)
      ? sourcePathsByPracticeId[practice.id]
      : undefined;
    if (sourcePath === undefined || !isPracticeSourcePath(sourcePath)) {
      throw new InvalidSourcePathError(practice.id, sourcePath ?? "(missing)");
    }
    if (seenPaths.has(sourcePath)) {
      throw new InvalidSourcePathError(practice.id, `${sourcePath} (duplicate)`);
    }
    seenPaths.add(sourcePath);

    const canonicalPractice = canonicalizePractice(practice);
    return {
      packName: pack.name,
      practiceId: practice.id,
      contentDigest: canonicalPractice.contentDigest,
      sourcePath,
      canonicalPractice,
    };
  });

  const availableResourcePaths = new Set<string>();
  const resourceSnapshots: PackResource[] = resources.map((resource) => {
    const pathValidation = validateResourcePath(resource.sourcePath);
    if (!pathValidation.valid) {
      throw new InvalidResourcePathError(resource.sourcePath, pathValidation.reason);
    }
    if (!(resource.bytes instanceof Uint8Array)) {
      throw new InvalidResourcePathError(resource.sourcePath, "contents are not raw bytes");
    }
    if (availableResourcePaths.has(resource.sourcePath)) {
      throw new InvalidResourcePathError(resource.sourcePath, "duplicate path");
    }
    availableResourcePaths.add(resource.sourcePath);
    return { sourcePath: resource.sourcePath, bytes: resource.bytes };
  });

  const resourceLinkIssues = sources.flatMap((source) =>
    validateResourceLinks(source.canonicalPractice.practice.body ?? "", {
      sourcePath: source.sourcePath,
      availablePaths: availableResourcePaths,
    }),
  );
  if (resourceLinkIssues.length > 0) {
    throw new PackValidationError(
      buildReport([...report.warnings, ...report.infos, ...resourceLinkIssues]),
    );
  }

  return {
    candidate: {
      pack: pack as PackSnapshot,
      sources,
      decisions,
      resources: resourceSnapshots,
    },
    diagnostics: [...report.warnings, ...report.infos],
  };
}
