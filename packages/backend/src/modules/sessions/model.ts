import { z } from "zod";

export const hostKeySchema = z.enum([
  "agy",
  "claude",
  "codex",
  "cursor",
  "dsh",
  "workbuddy",
  "zcode",
  "omp",
]);
export type HostKey = z.infer<typeof hostKeySchema>;

// Reject lone UTF-16 surrogates without allocating a round-trip Buffer.
const loneSurrogatePattern =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const sessionIdSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      Buffer.byteLength(value, "utf8") <= 120 &&
      !loneSurrogatePattern.test(value) &&
      value !== "." &&
      value !== ".." &&
      !/[\\/]/.test(value) &&
      !value.includes("\0"),
    "sessionId must be valid UTF-8, at most 120 bytes, and a single path component",
  );

export const sessionRefSchema = z.strictObject({
  hostKey: hostKeySchema,
  sessionId: sessionIdSchema,
});
export type SessionRef = z.infer<typeof sessionRefSchema>;
