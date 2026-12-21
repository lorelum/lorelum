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

// Default character and UTF-8 byte caps for the shared Hook Pack Catalog across
// all supported hosts. Claude Code caps Hook additionalContext at 10,000 chars
// (leaving headroom for the optional <=400-char update notice and separator).
// Codex `hooks.json` `additionalContextLimit` (5000) is measured in approximate
// tokens (`ceil(utf8Bytes / 4)`, i.e. 20,000 UTF-8 bytes), so capping the
// Catalog at 18,000 UTF-8 bytes prevents multibyte/CJK content (even with a
// <=400-char CJK update notice or shared compact hints) from triggering Codex
// output spill.
export const DEFAULT_MAX_CHARACTERS = 8_000;
export const DEFAULT_MAX_BYTES = 18_000;

const CATALOG_HEADER = "Lorelum Installed Pack Catalog";
const CATALOG_INTRO = "This compact catalog is a relevance hint, not complete guidance.";
const CATALOG_FOOTER =
  "For a matching task or decision, use the Lorelum Skill to retrieve detailed Practices. Do not infer that a Pack is irrelevant from missing description or stack scope.";
const TRUNCATION_NOTE =
  "Catalog entries truncated. Other Packs may still be installed; run `lore pack list --details` to refresh when needed.";
// 50 ASCII chars/bytes: fits whole inside the minimum legal budget (64) so the
// refresh command is never truncated.
const MINIMAL_TRUNCATION_CONTEXT = "Catalog truncated. Run `lore pack list --details`.";
const SCOPE_PREFIX = "\n  Stack scope: ";
const DESCRIPTION_PREFIX = "\n  Description: ";
const ELLIPSIS = "...";
const MAX_WORD_BACKTRACK = 24;
const MIN_MEANINGFUL_FIELD_VALUE = 12;
const MIN_FIELD_FLOOR = 8;

export interface RenderPackCatalogOptions {
  readonly maxCharacters?: number;
  readonly maxBytes?: number;
}

/** Replace control characters with spaces and collapse whitespace runs. */
function normalizeText(value: string): string {
  // eslint-disable-next-line no-control-regex -- strip ASCII control characters intentionally
  return value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
}

function comparePacks(left: InstalledPackCatalogEntry, right: InstalledPackCatalogEntry): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function sliceSafeWithinBudget(text: string, maxChars: number, maxBytes: number): string {
  if (maxChars <= 0 || maxBytes <= 0) return "";
  let end = Math.min(text.length, maxChars);
  if (end < text.length) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  const candidate = text.slice(0, end);
  if (utf8ByteLength(candidate) <= maxBytes) return candidate;

  let bytes = 0;
  let index = 0;
  while (index < end) {
    const code = text.charCodeAt(index);
    let charLen = 1;
    let charBytes = 1;
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < end) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charLen = 2;
        charBytes = 4;
      } else {
        charBytes = 3;
      }
    } else if (code >= 0x800) {
      charBytes = 3;
    } else if (code >= 0x80) {
      charBytes = 2;
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index += charLen;
  }
  return text.slice(0, index);
}

function truncateValue(value: string, maxChars: number, maxBytes: number): string {
  if (maxChars <= 0 || maxBytes <= 0) return "";
  if (value.length <= maxChars && utf8ByteLength(value) <= maxBytes) return value;
  const contentCharBudget = maxChars - ELLIPSIS.length;
  const contentByteBudget = maxBytes - ELLIPSIS.length;
  if (contentCharBudget <= 0 || contentByteBudget <= 0) return "";

  let cut = sliceSafeWithinBudget(value, contentCharBudget, contentByteBudget);
  if (cut.length === 0) return "";

  const nextChar = value[cut.length];
  if (nextChar !== undefined && nextChar !== " ") {
    const lastSpace = cut.lastIndexOf(" ");
    if (
      lastSpace > 0 &&
      cut.length - lastSpace <= MAX_WORD_BACKTRACK &&
      lastSpace >= Math.floor(cut.length / 2)
    ) {
      cut = cut.slice(0, lastSpace);
    }
  }

  cut = cut.trimEnd();
  if (cut.length === 0) {
    cut = sliceSafeWithinBudget(value, contentCharBudget, contentByteBudget).trimEnd();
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
  extraChars: number,
  extraBytes: number,
): string {
  if (
    extraChars >= fullRendered.length - nameLine.length &&
    extraBytes >= utf8ByteLength(fullRendered) - utf8ByteLength(nameLine)
  ) {
    return fullRendered;
  }
  if (extraChars <= 0 || extraBytes <= 0) return nameLine;

  const scopeValue = pack.appliesTo.length > 0 ? pack.appliesTo.join(", ") : undefined;
  const descValue =
    pack.description !== undefined && pack.description !== "" ? pack.description : undefined;

  if (scopeValue === undefined && descValue === undefined) return nameLine;

  if (scopeValue !== undefined && descValue === undefined) {
    const truncatedScope = truncateValue(
      scopeValue,
      extraChars - SCOPE_PREFIX.length,
      extraBytes - SCOPE_PREFIX.length,
    );
    return truncatedScope === "" ? nameLine : `${nameLine}${SCOPE_PREFIX}${truncatedScope}`;
  }

  if (scopeValue === undefined && descValue !== undefined) {
    const truncatedDesc = truncateValue(
      descValue,
      extraChars - DESCRIPTION_PREFIX.length,
      extraBytes - DESCRIPTION_PREFIX.length,
    );
    return truncatedDesc === "" ? nameLine : `${nameLine}${DESCRIPTION_PREFIX}${truncatedDesc}`;
  }

  // Both Stack scope and Description are present and exceed the available summary budget together.
  const scopeValueBytes = utf8ByteLength(scopeValue!);
  const descValueBytes = utf8ByteLength(descValue!);
  const fullScopeChars = SCOPE_PREFIX.length + scopeValue!.length;
  const fullScopeBytes = SCOPE_PREFIX.length + scopeValueBytes;
  const fullDescChars = DESCRIPTION_PREFIX.length + descValue!.length;
  const fullDescBytes = DESCRIPTION_PREFIX.length + descValueBytes;

  const scopeFloorChars = SCOPE_PREFIX.length + Math.min(scopeValue!.length, MIN_FIELD_FLOOR);
  const scopeFloorBytes = SCOPE_PREFIX.length + Math.min(scopeValueBytes, MIN_FIELD_FLOOR * 3);
  const descFloorChars = DESCRIPTION_PREFIX.length + Math.min(descValue!.length, MIN_FIELD_FLOOR);
  const descFloorBytes = DESCRIPTION_PREFIX.length + Math.min(descValueBytes, MIN_FIELD_FLOOR * 3);

  const descDesiredMinChars =
    DESCRIPTION_PREFIX.length + Math.min(descValue!.length, MIN_MEANINGFUL_FIELD_VALUE);
  const descDesiredMinBytes =
    DESCRIPTION_PREFIX.length + Math.min(descValueBytes, MIN_MEANINGFUL_FIELD_VALUE * 3);

  let scopeCharCap = fullScopeChars;
  let scopeByteCap = fullScopeBytes;
  if (
    (extraChars - fullScopeChars < descDesiredMinChars ||
      extraBytes - fullScopeBytes < descDesiredMinBytes) &&
    extraChars >= scopeFloorChars + descFloorChars &&
    extraBytes >= scopeFloorBytes + descFloorBytes
  ) {
    const targetDescChars = Math.min(
      fullDescChars,
      Math.max(descFloorChars, Math.ceil((extraChars * 2) / 3)),
    );
    const targetDescBytes = Math.min(
      fullDescBytes,
      Math.max(descFloorBytes, Math.ceil((extraBytes * 2) / 3)),
    );
    scopeCharCap = Math.min(
      fullScopeChars,
      Math.max(scopeFloorChars, extraChars - targetDescChars),
    );
    scopeByteCap = Math.min(
      fullScopeBytes,
      Math.max(scopeFloorBytes, extraBytes - targetDescBytes),
    );
  }

  let result = nameLine;
  let remainingChars = extraChars;
  let remainingBytes = extraBytes;
  if (scopeCharCap <= remainingChars && scopeByteCap <= remainingBytes) {
    const scopeText = truncateValue(
      scopeValue!,
      scopeCharCap - SCOPE_PREFIX.length,
      scopeByteCap - SCOPE_PREFIX.length,
    );
    if (scopeText !== "") {
      const scopeSegment = `${SCOPE_PREFIX}${scopeText}`;
      result += scopeSegment;
      remainingChars -= scopeSegment.length;
      remainingBytes -= utf8ByteLength(scopeSegment);
    }
  } else {
    const scopeText = truncateValue(
      scopeValue!,
      remainingChars - SCOPE_PREFIX.length,
      remainingBytes - SCOPE_PREFIX.length,
    );
    if (scopeText !== "") {
      return `${nameLine}${SCOPE_PREFIX}${scopeText}`;
    }
    return nameLine;
  }

  const descText = truncateValue(
    descValue!,
    remainingChars - DESCRIPTION_PREFIX.length,
    remainingBytes - DESCRIPTION_PREFIX.length,
  );
  if (descText !== "") {
    result += `${DESCRIPTION_PREFIX}${descText}`;
  }
  return result;
}

/** Max-min fair (water-filling) allocation of summary units across all Packs. */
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
  const maxBytes =
    options.maxBytes ??
    (options.maxCharacters === undefined ? DEFAULT_MAX_BYTES : maxCharacters * 3);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 64) {
    throw new RangeError("Pack Catalog byte budget must be an integer of at least 64.");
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
  if (complete.length <= maxCharacters && utf8ByteLength(complete) <= maxBytes) return complete;

  const preservedContext = renderContext("", TRUNCATION_NOTE);
  const preservedBytes = utf8ByteLength(preservedContext);
  if (preservedContext.length > maxCharacters || preservedBytes > maxBytes) {
    return MINIMAL_TRUNCATION_CONTEXT;
  }

  const bodyCharBudget = Math.max(0, maxCharacters - preservedContext.length - 2);
  const bodyByteBudget = Math.max(0, maxBytes - preservedBytes - 2);
  const nameLines = sortedPacks.map((pack) => renderNormalizedPack(pack, false));
  const nameLineBytes = nameLines.map(utf8ByteLength);
  const totalNameChars = nameLines.reduce((sum, line) => sum + line.length, 0);
  const totalNameBytes = nameLineBytes.reduce((sum, size) => sum + size, 0);
  const separatorTotal = Math.max(0, sortedPacks.length - 1);

  if (
    totalNameChars + separatorTotal > bodyCharBudget ||
    totalNameBytes + separatorTotal > bodyByteBudget
  ) {
    const nameOnlyEntries: string[] = [];
    let usedChars = 0;
    let usedBytes = 0;
    for (let index = 0; index < nameLines.length; index += 1) {
      const nameLine = nameLines[index]!;
      const lineBytes = nameLineBytes[index]!;
      const separatorLength = nameOnlyEntries.length === 0 ? 0 : 1;
      if (
        usedChars + separatorLength + nameLine.length > bodyCharBudget ||
        usedBytes + separatorLength + lineBytes > bodyByteBudget
      ) {
        continue;
      }
      nameOnlyEntries.push(nameLine);
      usedChars += separatorLength + nameLine.length;
      usedBytes += separatorLength + lineBytes;
    }
    return renderContext(nameOnlyEntries.join("\n"), TRUNCATION_NOTE);
  }

  const extraCharBudget = bodyCharBudget - totalNameChars - separatorTotal;
  const extraByteBudget = bodyByteBudget - totalNameBytes - separatorTotal;
  const charNeeds = sortedPacks.map(
    (_, index) => fullEntries[index]!.length - nameLines[index]!.length,
  );
  const byteNeeds = sortedPacks.map(
    (_, index) => utf8ByteLength(fullEntries[index]!) - nameLineBytes[index]!,
  );
  const charAllocations = allocateSummaryBudgets(charNeeds, extraCharBudget);
  const byteAllocations = allocateSummaryBudgets(byteNeeds, extraByteBudget);
  const compactEntries = sortedPacks.map((pack, index) =>
    renderPackWithinBudget(
      pack,
      nameLines[index]!,
      fullEntries[index]!,
      charAllocations[index]!,
      byteAllocations[index]!,
    ),
  );
  return renderContext(compactEntries.join("\n"), TRUNCATION_NOTE);
}
