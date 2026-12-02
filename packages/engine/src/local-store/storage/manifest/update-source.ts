import { validateRegistryAlias, validateRemoteLocator } from "@lorelum/config";
import { ManifestError } from "../errors";

/** An update preference, not a release or a record of where Pack bytes came from. */
export type PackUpdateSource =
  | Readonly<{ kind: "remote"; locator: string }>
  | Readonly<{ kind: "local-registry"; alias: string }>
  | Readonly<{ kind: "directory" }>;

export function parsePackUpdateSource(value: unknown, path: string): PackUpdateSource {
  const invalid = () => new ManifestError(path, "contains an invalid Pack update source");
  if (typeof value !== "object" || value === null || !("kind" in value)) throw invalid();
  const fields = Object.keys(value).length;
  switch (value.kind) {
    case "directory":
      if (fields === 1) return Object.freeze({ kind: "directory" });
      break;
    case "local-registry":
      if (fields !== 2 || !("alias" in value) || typeof value.alias !== "string") break;
      try {
        validateRegistryAlias(value.alias);
      } catch {
        throw invalid();
      }
      return Object.freeze({ kind: "local-registry", alias: value.alias });
    case "remote":
      if (fields !== 2 || !("locator" in value) || typeof value.locator !== "string") break;
      try {
        if (value.locator !== "official") validateRemoteLocator(value.locator);
      } catch {
        throw invalid();
      }
      return Object.freeze({ kind: "remote", locator: value.locator });
  }
  throw invalid();
}

export function updateSourcesEqual(
  left: PackUpdateSource | undefined,
  right: PackUpdateSource | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  switch (left.kind) {
    case "directory":
      return right.kind === "directory";
    case "remote":
      return right.kind === "remote" && left.locator === right.locator;
    case "local-registry":
      return right.kind === "local-registry" && left.alias === right.alias;
  }
}
