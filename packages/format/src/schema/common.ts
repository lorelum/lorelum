import { z } from "zod";

import {
  ID_REGEX,
  isPortablePackName,
  PACK_NAME_REGEX,
  SEMVER_REGEX,
  SEVERITIES,
} from "../primitives";

export { ID_REGEX, isPortablePackName, PACK_NAME_REGEX, SEMVER_REGEX, SEVERITIES };

export const SeverityEnum = z
  .enum(SEVERITIES)
  .describe("Severity for lore check ordering; spec default is warn.");

/** Pack author: free-form string or `{ name }`. Registry concern; local mode ignores. */
export const AuthorSchema = z
  .union([z.string(), z.object({ name: z.string() })])
  .describe("Registry ownership; local mode does not depend on it.");
