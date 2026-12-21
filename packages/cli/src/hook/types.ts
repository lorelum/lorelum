import type { SessionRef } from "../runtime/session-ref.js";
import type { JsonValue, OutputWriter } from "../output/protocol.js";
import type { Logger } from "@lorelum/log";

export type HookHost = "agy" | "codex" | "claude" | "cursor" | "workbuddy" | "zcode" | "omp";
export type JsonObject = Extract<JsonValue, Readonly<Record<string, unknown>>>;
export type ShellSyntax = "posix" | "powershell" | "cmd" | "fish" | "unknown";

export interface TextInput {
  text(): Promise<string>;
}

export interface CatalogReader {
  readCatalog(options?: {
    readonly maxCharacters?: number;
    readonly maxBytes?: number;
  }): Promise<string>;
}

export interface AutoUpdatePoller {
  poll(deliver: boolean): Promise<string | undefined>;
}

export interface ShellAssociator {
  associateShell(input: {
    readonly session: SessionRef;
    readonly command: string;
    readonly syntax: ShellSyntax;
  }): Promise<string | undefined>;
}

export interface ReadHintReader {
  readHintContext(session: SessionRef): Promise<string | undefined>;
}

/** A protocol boundary, not a common host lifecycle. */
export interface HookEndpoint {
  readonly label: string;
  handle(payload: unknown, context: { readonly byteLength: number }): Promise<JsonObject>;
  fallback(payload: unknown): JsonObject;
}

export interface HookRunResult {
  readonly response: JsonObject;
  readonly degraded: boolean;
  readonly error?: unknown;
}

export interface HookIO {
  readonly host: HookHost;
  readonly stdin: TextInput;
  readonly stdout: OutputWriter;
  readonly stderr: OutputWriter;
  readonly log?: Logger;
  readonly onResult?: (result: HookRunResult) => void;
}
