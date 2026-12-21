import type { ListPackDetailsResult } from "@lorelum/engine";

/** The shared metadata projection for native Hook envelopes and extension bridges. */
export function renderInstalledPackCatalog(
  details: ListPackDetailsResult,
  options: RenderPackCatalogOptions = {},
): string {
  return renderPackCatalog(
    details.packs.map((pack) => ({
      name: pack.name,
      ...(pack.description === undefined ? {} : { description: pack.description }),
      appliesTo: pack.applies_to ?? [],
    })),
    options,
  );
}

export interface InstalledPackCatalogEntry {
  readonly name: string;
  readonly description?: string;
  readonly appliesTo: readonly string[];
}

// Default character cap for the shared Hook Pack Catalog across all supported hosts.
// Stay comfortably below host limits: Claude Code caps Hook additionalContext at
// 10,000 chars (leaving headroom for the optional <=400-char update notice and
// separator), while Codex `hooks.json` `additionalContextLimit` (5000) is measured
// in approximate tokens (~20,000 English chars; default 2,500 tokens is ~10,000).
export const DEFAULT_MAX_CHARACTERS = 8_000;

const CATALOG_HEADER = "Lorelum Installed Pack Catalog";
const CATALOG_INTRO = "This compact catalog is a relevance hint, not complete guidance.";
const CATALOG_FOOTER =
  "For a matching task or decision, use the Lorelum Skill to retrieve detailed Practices. Do not infer that a Pack is irrelevant from missing description or stack scope.";
const TRUNCATION_NOTE =
  "Catalog entries truncated. Other Packs may still be installed; run `lore pack list --details` to refresh when needed.";
const MINIMAL_TRUNCATION_CONTEXT =
  "Lorelum catalog truncated. Run `lore pack list --details` to refresh when needed.";
const SCOPE_PREFIX = "\n  Stack scope: ";
const DESCRIPTION_PREFIX = "\n  Description: ";
const ELLIPSIS = "...";
const MAX_WORD_BACKTRACK = 24;
const MIN_MEANINGFUL_FIELD_VALUE = 12;

export interface RenderPackCatalogOptions {
  readonly maxCharacters?: number;
}

/** Replace control characters with spaces and collapse whitespace runs. */
function normalizeText(value: string): string {
  // eslint-disable-next-line no-control-regex -- strip ASCII control characters intentionally
  return value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
}

function comparePacks(left: InstalledPackCatalogEntry, right: InstalledPackCatalogEntry): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

function sliceSafeCodeUnits(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  let end = maxLength;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function truncateValue(value: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (value.length <= maxLength) return value;
  const contentBudget = maxLength - ELLIPSIS.length;
  if (contentBudget <= 0) return "";

  let cut = sliceSafeCodeUnits(value, contentBudget);
  if (cut.length === 0) return "";

  const nextChar = value[cut.length];
  if (nextChar !== undefined && nextChar !== " ") {
    const lastSpace = cut.lastIndexOf(" ");
    if (
      lastSpace > 0 &&
      cut.length - lastSpace <= MAX_WORD_BACKTRACK &&
      lastSpace >= Math.floor(contentBudget / 2)
    ) {
      cut = cut.slice(0, lastSpace);
    }
  }

  cut = cut.trimEnd();
  if (cut.length === 0) {
    cut = sliceSafeCodeUnits(value, contentBudget).trimEnd();
  }
  return cut.length === 0 ? "" : `${cut}${ELLIPSIS}`;
}

function renderNormalizedPack(pack: InstalledPackCatalogEntry, includeSummary = true): string {
  const lines = [`- ${pack.name}`];
  if (includeSummary) {
    if (pack.appliesTo.length > 0) lines.push(`  Stack scope: ${pack.appliesTo.join(", ")}`);
    if (pack.description !== undefined && pack.description !== "") {
      lines.push(`  Description: ${pack.description}`);
    }
  }
  return lines.join("\n");
}

function renderPackWithinBudget(
  pack: InstalledPackCatalogEntry,
  nameLine: string,
  fullRendered: string,
  extraBudget: number,
): string {
  if (extraBudget >= fullRendered.length - nameLine.length) return fullRendered;
  if (extraBudget <= 0) return nameLine;

  const scopeValue = pack.appliesTo.length > 0 ? pack.appliesTo.join(", ") : undefined;
  const descValue =
    pack.description !== undefined && pack.description !== "" ? pack.description : undefined;

  if (scopeValue === undefined && descValue === undefined) return nameLine;

  if (scopeValue !== undefined && descValue === undefined) {
    const truncatedScope = truncateValue(scopeValue, extraBudget - SCOPE_PREFIX.length);
    return truncatedScope === "" ? nameLine : `${nameLine}${SCOPE_PREFIX}${truncatedScope}`;
  }

  if (scopeValue === undefined && descValue !== undefined) {
    const truncatedDesc = truncateValue(descValue, extraBudget - DESCRIPTION_PREFIX.length);
    return truncatedDesc === "" ? nameLine : `${nameLine}${DESCRIPTION_PREFIX}${truncatedDesc}`;
  }

  // Both Stack scope and Description are present and exceed extraBudget together.
  const fullScopeLineLength = SCOPE_PREFIX.length + scopeValue!.length;
  const minCombinedBudget =
    SCOPE_PREFIX.length +
    MIN_MEANINGFUL_FIELD_VALUE +
    DESCRIPTION_PREFIX.length +
    MIN_MEANINGFUL_FIELD_VALUE;

  let scopeBudget = fullScopeLineLength;
  if (
    extraBudget - fullScopeLineLength < DESCRIPTION_PREFIX.length + MIN_MEANINGFUL_FIELD_VALUE &&
    fullScopeLineLength > Math.floor(extraBudget / 2) &&
    extraBudget >= minCombinedBudget
  ) {
    scopeBudget = Math.min(
      fullScopeLineLength,
      Math.max(SCOPE_PREFIX.length + MIN_MEANINGFUL_FIELD_VALUE, Math.floor(extraBudget / 3)),
    );
  }

  let result = nameLine;
  let remaining = extraBudget;
  if (scopeBudget <= remaining) {
    const scopeText = truncateValue(scopeValue!, scopeBudget - SCOPE_PREFIX.length);
    if (scopeText !== "") {
      const scopeSegment = `${SCOPE_PREFIX}${scopeText}`;
      result += scopeSegment;
      remaining -= scopeSegment.length;
    }
  } else {
    const scopeText = truncateValue(scopeValue!, remaining - SCOPE_PREFIX.length);
    if (scopeText !== "") {
      return `${nameLine}${SCOPE_PREFIX}${scopeText}`;
    }
    return nameLine;
  }

  const descText = truncateValue(descValue!, remaining - DESCRIPTION_PREFIX.length);
  if (descText !== "") {
    result += `${DESCRIPTION_PREFIX}${descText}`;
  }
  return result;
}

/** Max-min fair (water-filling) allocation of summary characters across all Packs. */
function allocateSummaryBudgets(needs: readonly number[], totalExtra: number): number[] {
  const allocations = new Array<number>(needs.length).fill(0);
  let remaining = totalExtra;
  let active: number[] = [];
  for (let index = 0; index < needs.length; index += 1) {
    if (needs[index]! > 0) active.push(index);
  }

  while (active.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / active.length);
    if (share === 0) {
      for (let offset = 0; offset < remaining; offset += 1) {
        const index = active[offset]!;
        allocations[index] = allocations[index]! + 1;
      }
      break;
    }

    const nextActive: number[] = [];
    let spent = 0;
    for (const index of active) {
      const deficit = needs[index]! - allocations[index]!;
      const grant = Math.min(deficit, share);
      allocations[index] = allocations[index]! + grant;
      spent += grant;
      if (allocations[index]! < needs[index]!) {
        nextActive.push(index);
      }
    }
    remaining -= spent;
    active = nextActive;
  }

  return allocations;
}

function truncate(text: string, maxCharacters: number, suffix: string): string {
  if (text.length <= maxCharacters) return text;
  const available = Math.max(0, maxCharacters - suffix.length);
  return sliceSafeCodeUnits(text, available).trimEnd() + suffix;
}

function renderContext(body: string, truncationNote?: string): string {
  return [CATALOG_HEADER, CATALOG_INTRO, body, truncationNote, CATALOG_FOOTER]
    .filter((section): section is string => section !== undefined && section !== "")
    .join("\n\n");
}

/** Render the bounded Catalog context consumed by native Hooks and extension bridges. */
export function renderPackCatalog(
  packs: readonly InstalledPackCatalogEntry[],
  options: RenderPackCatalogOptions = {},
): string {
  const maxCharacters = options.maxCharacters ?? DEFAULT_MAX_CHARACTERS;
  if (!Number.isSafeInteger(maxCharacters) || maxCharacters < 64) {
    throw new RangeError("Pack Catalog character budget must be an integer of at least 64.");
  }

  // The manifest guarantees unique active Pack names; keep the first entry in
  // case a Store ever delivers a duplicated list anyway.
  const uniquePacks = new Map<string, InstalledPackCatalogEntry>();
  for (const pack of packs) {
    const name = normalizeText(pack.name);
    if (name !== "" && !uniquePacks.has(name)) {
      uniquePacks.set(name, {
        name,
        ...(pack.description === undefined ? {} : { description: normalizeText(pack.description) }),
        appliesTo: Object.freeze(pack.appliesTo.map(normalizeText).filter(Boolean)),
      });
    }
  }

  const sortedPacks = [...uniquePacks.values()].sort(comparePacks);
  const fullEntries = sortedPacks.map((pack) => renderNormalizedPack(pack));
  const body =
    sortedPacks.length === 0
      ? "No installed Knowledge Packs are currently available."
      : fullEntries.join("\n");
  const complete = renderContext(body);
  if (complete.length <= maxCharacters) return complete;

  const preservedContext = renderContext("", TRUNCATION_NOTE);
  if (preservedContext.length > maxCharacters) {
    return truncate(MINIMAL_TRUNCATION_CONTEXT, maxCharacters, "\n[Catalog truncated]");
  }

  const bodyBudget = Math.max(0, maxCharacters - preservedContext.length - 2);
  const nameLines = sortedPacks.map((pack) => renderNormalizedPack(pack, false));
  const totalNameLength = nameLines.reduce((sum, line) => sum + line.length, 0);
  const separatorTotal = Math.max(0, sortedPacks.length - 1);

  if (totalNameLength + separatorTotal > bodyBudget) {
    const nameOnlyEntries: string[] = [];
    let usedLength = 0;
    for (const nameLine of nameLines) {
      const separatorLength = nameOnlyEntries.length === 0 ? 0 : 1;
      if (usedLength + separatorLength + nameLine.length > bodyBudget) break;
      nameOnlyEntries.push(nameLine);
      usedLength += separatorLength + nameLine.length;
    }
    return renderContext(nameOnlyEntries.join("\n"), TRUNCATION_NOTE);
  }

  const extraBudget = bodyBudget - totalNameLength - separatorTotal;
  const needs = sortedPacks.map(
    (_, index) => fullEntries[index]!.length - nameLines[index]!.length,
  );
  const allocations = allocateSummaryBudgets(needs, extraBudget);
  const compactEntries = sortedPacks.map((pack, index) =>
    renderPackWithinBudget(pack, nameLines[index]!, fullEntries[index]!, allocations[index]!),
  );
  return renderContext(compactEntries.join("\n"), TRUNCATION_NOTE);
}
