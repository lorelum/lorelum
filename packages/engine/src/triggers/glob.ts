import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Convert `targetPath` into a POSIX path relative to `basePath`.
 * Returns `undefined` when `targetPath` is outside `basePath` or equals `basePath`.
 */
export function toRelativePosixPath(basePath: string, targetPath: string): string | undefined {
  const normalizedTarget = targetPath.includes("\\")
    ? targetPath.replaceAll("\\", sep)
    : targetPath;
  const resolvedBase = resolve(basePath);
  const resolvedTarget = isAbsolute(normalizedTarget)
    ? resolve(normalizedTarget)
    : resolve(resolvedBase, normalizedTarget);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined;
  }
  return sep === "/" ? rel : rel.split(sep).join("/");
}

/**
 * Match a normalized POSIX relative path against one safe relative POSIX glob.
 * Isolated in a single module so glob semantics stay consistent across Engine callers.
 */
export function matchTriggerPathGlob(pattern: string, relativePosixPath: string): boolean {
  if (relativePosixPath.length === 0) return false;
  return new Bun.Glob(pattern).match(relativePosixPath);
}
