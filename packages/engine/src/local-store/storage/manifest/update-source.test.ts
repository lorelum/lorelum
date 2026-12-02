import { expect, test } from "bun:test";
import { ManifestError } from "../errors";
import { parsePackUpdateSource } from "./update-source";

test.each([
  { kind: "directory" },
  { kind: "local-registry", alias: "team-local" },
  { kind: "remote", locator: "official" },
  { kind: "remote", locator: "https://github.com/team/packs.git" },
  { kind: "remote", locator: "ssh://deploy@git.example:2202/team/packs.git" },
  { kind: "remote", locator: "git@git.example:team/packs.git" },
])("update source round-trips without changing transport or identity: %j", (source) => {
  const restored = parsePackUpdateSource(JSON.parse(JSON.stringify(source)), "manifest");
  expect(restored).toEqual(source);
  expect(Object.isFrozen(restored)).toBe(true);
});

test.each([
  { kind: "directory", path: "/private/secret" },
  { kind: "local-registry", alias: "team", worktree: "/private/secret" },
  { kind: "local-registry", alias: "/private/secret" },
  { kind: "local-registry", alias: "official" },
  ...[
    "file:secret",
    "file:///private/secret",
    "C:secret",
    "./private/secret",
    "/private/secret",
    "https://secret@git.example/team/packs",
    "ssh://user:secret@git.example/team/packs",
    "ssh://git@git.example/team/packs?token=secret",
    "https://git.example/team/packs#secret",
    "git@git.example:team/packs?token=secret",
    "ext::secret",
  ].map((locator) => ({ kind: "remote", locator })),
])("invalid source is rejected without echoing input: %j", (source) => {
  expect(() => parsePackUpdateSource(source, "manifest")).toThrow(
    new ManifestError("manifest", "contains an invalid Pack update source"),
  );
});
