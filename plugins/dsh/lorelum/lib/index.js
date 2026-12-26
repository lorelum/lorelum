// @ts-check
/**
 * Lorelum for DeepSeek Harness: the packaged `lorelum` Skill plus per-session Pack Catalog and
 * read-Practice hints. All data comes from the installed `lore` CLI through `lore hook dsh`.
 * @module lorelum
 */
import { createBridgeExecutor } from "./bridge.js";
import { registerLorelumContext } from "./context.js";
import { createSkillProvider } from "./skill.js";

/** Cordis plugin name. */
export const name = "lorelum";
/** `subagents` stays optional and is read with `ctx.get()` where originating-main hints need it. */
export const inject = ["skills", "systemPrompt"];

/**
 * @param {any} ctx - Cordis plugin context.
 */
export function apply(ctx) {
  ctx.skills.registerProvider(() => createSkillProvider());
  registerLorelumContext(ctx, createBridgeExecutor());
}
