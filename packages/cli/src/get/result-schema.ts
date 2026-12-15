import { SEVERITIES, TRIGGER_DELIVERY_MODES, TRIGGER_EVENTS } from "@lorelum/format/primitives";

import type { JsonSchema } from "../output/protocol.js";

const stringSchema: JsonSchema = { type: "string" };
const severitySchema: JsonSchema = { enum: [...SEVERITIES] };
const triggersSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    delivery: { enum: [...TRIGGER_DELIVERY_MODES] },
    events: { type: "array", items: { enum: [...TRIGGER_EVENTS] } },
    paths: { type: "array", items: stringSchema },
  },
};

/** The canonical runtime Practice has defaults expanded by LocalStore. */
export const getResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["practice", "contentDigest", "sources"],
  properties: {
    practice: {
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "title",
        "stage",
        "tech_stack",
        "applies_when",
        "severity",
        "body",
        "anti_patterns",
      ],
      properties: {
        id: stringSchema,
        title: stringSchema,
        stage: stringSchema,
        tech_stack: { type: "array", items: stringSchema },
        applies_when: stringSchema,
        severity: severitySchema,
        body: stringSchema,
        anti_patterns: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "name", "description", "severity"],
            properties: {
              id: stringSchema,
              name: stringSchema,
              description: stringSchema,
              severity: severitySchema,
            },
          },
        },
        triggers: triggersSchema,
      },
    },
    contentDigest: stringSchema,
    sources: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["packName", "sourcePath", "packRoot"],
        properties: {
          packName: stringSchema,
          sourcePath: stringSchema,
          packRoot: stringSchema,
        },
      },
    },
  },
};
