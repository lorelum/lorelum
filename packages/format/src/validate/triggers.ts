const BARE_EXTENSION_GLOB_REGEX = /^\*(?:\.[A-Za-z0-9_+-]+|\.\{[A-Za-z0-9_+, -]+\})?$/;
const CATCH_ALL_SEGMENTS = new Set(["*", "**", "*.*"]);

// Detect overly broad repository-wide path globs (such as "*", "**", "**/*",
// "*.ts", "**/*.tsx", "**/*.{ts,tsx}") that lack a narrowing directory or
// concrete filename prefix.
export function isBroadTriggerPath(pattern: string): boolean {
  let normalized = pattern.trim();
  if (normalized.length === 0) return false;
  if (normalized.startsWith("!")) return true;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (normalized.length === 0) return false;

  const segments = normalized.split("/");
  if (segments.every((segment) => CATCH_ALL_SEGMENTS.has(segment))) {
    return true;
  }

  let index = 0;
  while (index < segments.length - 1 && segments[index] === "**") {
    index += 1;
  }
  if (index === segments.length - 1) {
    const leaf = segments[index]!;
    if (CATCH_ALL_SEGMENTS.has(leaf) || BARE_EXTENSION_GLOB_REGEX.test(leaf)) {
      return true;
    }
  }
  return false;
}
