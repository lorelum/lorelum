import { validateRegistryAlias, validateRemoteLocator } from "@lorelum/config";
import { ManifestError } from "../errors";

/** An update preference, not a release or a record of where Pack bytes came from. */
export type PackUpdateSource =
  | Readonly<{ kind: "remote"; locator: string }>
  | Readonly<{ kind: "local-registry"; alias: string }>
  | Readonly<{ kind: "directory" }>;

/** Project a stored preference for use or display. Never return an unvalidated raw value. */
export function usablePackUpdateSource(value: unknown): PackUpdateSource | null {
  if (typeof value !== "object" || value === null || !("kind" in value)) return null;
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
        return null;
      }
      return Object.freeze({ kind: "local-registry", alias: value.alias });
    case "remote":
      if (fields !== 2 || !("locator" in value) || typeof value.locator !== "string") break;
      try {
        if (value.locator !== "official") validateRemoteLocator(value.locator);
      } catch {
        return null;
      }
      return Object.freeze({ kind: "remote", locator: value.locator });
  }
  return null;
}

/** New writes must supply a usable source; a rejected selector is never persisted. */
export function parsePackUpdateSource(value: unknown, path: string): PackUpdateSource {
  const source = usablePackUpdateSource(value);
  if (source === null) throw new ManifestError(path, "contains an invalid Pack update source");
  return source;
}
