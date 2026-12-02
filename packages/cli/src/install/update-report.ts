import type { JsonSchema } from "../output/protocol.js";
import { safeErrorMessage } from "../output/safe-message.js";
import type { CommandResult } from "../registry.js";
import type { CliError } from "../runtime/errors.js";
import { stringSchema } from "../store/mutation-result.js";

const checkStatuses = ["available", "current", "manual"] as const;
const updateStatuses = ["updated", "unchanged", "skipped", "not-attempted"] as const;

export type ReportItem = {
  name: string;
  source?: string;
  previousVersion?: string;
  version?: string;
  installedVersion?: string;
  latestVersion?: string;
  message?: string;
  status: (typeof checkStatuses)[number] | (typeof updateStatuses)[number] | "failed";
  error?: { code: string; message: string };
};

export function reportSchema(kind: "update" | "outdated"): JsonSchema {
  const fields =
    kind === "outdated" ? ["installedVersion", "latestVersion"] : ["previousVersion", "version"];
  const properties = {
    name: stringSchema,
    source: stringSchema,
    ...Object.fromEntries(fields.map((key) => [key, stringSchema])),
  };
  return {
    type: "object",
    additionalProperties: false,
    required: ["items"],
    properties: {
      items: {
        type: "array",
        items: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              required: ["name", "status"],
              properties: {
                ...properties,
                status: { enum: kind === "outdated" ? checkStatuses : updateStatuses },
                message: stringSchema,
              },
            },
            {
              type: "object",
              additionalProperties: false,
              required: ["name", "status", "error"],
              properties: {
                ...properties,
                status: { const: "failed" },
                error: {
                  type: "object",
                  additionalProperties: false,
                  required: ["code", "message"],
                  properties: { code: stringSchema, message: stringSchema },
                },
              },
            },
          ],
        },
      },
    },
  };
}

export function failedItem(
  base: Omit<ReportItem, "status" | "error">,
  error: CliError,
): ReportItem {
  return {
    ...base,
    status: "failed",
    error: { code: error.code, message: safeErrorMessage(error.message) },
  };
}

export function packReport(items: ReportItem[]): CommandResult {
  return {
    data: { items },
    exitCode: items.some((item) => item.status === "failed" || item.status === "not-attempted")
      ? 1
      : 0,
    textRenderer: () =>
      items.length === 0
        ? "No installed Packs."
        : items
            .map((item) => {
              const status = item.status[0]!.toUpperCase() + item.status.slice(1);
              const previous = item.previousVersion ?? item.installedVersion;
              const next = item.version ?? item.latestVersion;
              const versions =
                previous === undefined
                  ? ""
                  : next === undefined || previous === next
                    ? `  ${previous}`
                    : item.status === "current"
                      ? `  ${previous} (latest stable: ${next})`
                      : `  ${previous} -> ${next}`;
              const reason =
                item.error === undefined
                  ? item.message
                  : `${item.error.code}: ${item.error.message}`;
              return `${status}  ${item.name}${versions}${item.source === undefined ? "" : `  [${item.source}]`}${reason === undefined ? "" : ` — ${reason}`}`;
            })
            .join("\n"),
  };
}
