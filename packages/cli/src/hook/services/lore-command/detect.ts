import { scanCmd } from "./cmd-scanner.js";
import type { DetectableShellSyntax } from "./command-match.js";
import { scanPosixLike } from "./posix-scanner.js";
import { scanPowerShell } from "./powershell-scanner.js";

/**
 * Lightweight lexical check for whether an outer shell command invokes `lore`
 * in a command position (including command substitutions and common wrappers).
 *
 * Intentionally avoids spawning shells, reading referenced script files, or
 * parsing full shell ASTs; indirect script invocations belong to `all-shell`.
 */
export function invokesLoreCommand(command: string, syntax: DetectableShellSyntax): boolean {
  if (!/lore/i.test(command)) return false;
  switch (syntax) {
    case "posix":
      return scanPosixLike(command, false);
    case "fish":
      return scanPosixLike(command, true);
    case "powershell":
      return scanPowerShell(command);
    case "cmd":
      return scanCmd(command);
  }
}
