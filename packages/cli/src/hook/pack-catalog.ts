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
    })),
    options,
  );
}

export interface InstalledPackCatalogEntry {
  readonly name: string;
  readonly description?: string;
}

// Default UTF-8 byte cap for the shared Hook Pack Catalog (20,000 bytes = 5,000
// approximate tokens at 4 bytes/token). Aligns with Codex's byte-estimated
// `additionalContextLimit` (plugin SessionStart configured at 6,000 tokens) and
// OMP's stdout byte cap while keeping English and CJK token budgets comparable.
export const DEFAULT_MAX_BYTES = 20_000;

const CATALOG_HEADER = "Lorelum Installed Pack Catalog";
const CATALOG_INTRO = "This compact catalog is a relevance hint, not complete guidance.";
const CATALOG_FOOTER =
  "For a matching task or decision, use the Lorelum Skill to retrieve detailed Practices. Do not infer that a Pack is irrelevant from a missing or truncated description.";
const TRUNCATION_NOTE =
  "Catalog entries truncated. Other Packs may still be installed; run `lore pack list --details` to refresh when needed.";
const MINIMAL_TRUNCATION_CONTEXT =
  "Lorelum catalog truncated. Run `lore pack list --details` to refresh when needed.";
const DESCRIPTION_SEPARATOR = ": ";
const DESCRIPTION_SEPARATOR_BYTES = 2;
const ELLIPSIS = "...";
const ELLIPSIS_BYTES = 3;
const MAX_WORD_BACKTRACK_BYTES = 24;

export interface RenderPackCatalogOptions {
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

function utf8CharBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/** Slice a string to at most `maxBytes` UTF-8 bytes without splitting code points. */
function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const codePoint = text.codePointAt(end)!;
    const charBytes = utf8CharBytes(codePoint);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end += codePoint > 0xffff ? 2 : 1;
  }
  return text.slice(0, end);
}

function truncateDescription(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  const contentBudget = maxBytes - ELLIPSIS_BYTES;
  if (contentBudget <= 0) return "";

  let cut = sliceUtf8Bytes(value, contentBudget);
  if (cut.length === 0) return "";

  const nextChar = value[cut.length];
  if (nextChar !== undefined && nextChar !== " ") {
    const lastSpace = cut.lastIndexOf(" ");
    if (lastSpace > 0) {
      const prefix = cut.slice(0, lastSpace);
      const prefixBytes = utf8ByteLength(prefix);
      const droppedBytes = utf8ByteLength(cut) - prefixBytes;
      if (
        droppedBytes <= MAX_WORD_BACKTRACK_BYTES &&
        prefixBytes >= Math.floor(contentBudget / 2)
      ) {
        cut = prefix;
      }
    }
  }

  cut = cut.trimEnd();
  if (cut.length === 0) {
    cut = sliceUtf8Bytes(value, contentBudget).trimEnd();
  }
  return cut.length === 0 ? "" : `${cut}${ELLIPSIS}`;
}

function renderNormalizedPack(pack: InstalledPackCatalogEntry, includeDescription = true): string {
  if (includeDescription && pack.description !== undefined && pack.description !== "") {
    return `- ${pack.name}${DESCRIPTION_SEPARATOR}${pack.description}`;
  }
  return `- ${pack.name}`;
}

function renderPackWithinBudget(
  pack: InstalledPackCatalogEntry,
  nameLine: string,
  fullRendered: string,
  fullBytes: number,
  nameBytes: number,
  extraBudget: number,
): string {
  if (extraBudget >= fullBytes - nameBytes) return fullRendered;
  if (pack.description === undefined || pack.description === "") return nameLine;
  const truncated = truncateDescription(
    pack.description,
    extraBudget - DESCRIPTION_SEPARATOR_BYTES,
  );
  return truncated === "" ? nameLine : `${nameLine}${DESCRIPTION_SEPARATOR}${truncated}`;
}

/** Max-min fair (water-filling) allocation of description bytes across all Packs. */
function allocateDescriptionBudgets(needs: readonly number[], totalExtra: number): number[] {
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

function truncateUtf8(text: string, maxBytes: number, suffix: string): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const available = Math.max(0, maxBytes - utf8ByteLength(suffix));
  return sliceUtf8Bytes(text, available).trimEnd() + suffix;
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
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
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
  if (utf8ByteLength(complete) <= maxBytes) return complete;

  const preservedContext = renderContext("", TRUNCATION_NOTE);
  const preservedBytes = utf8ByteLength(preservedContext);
  if (preservedBytes > maxBytes) {
    return truncateUtf8(MINIMAL_TRUNCATION_CONTEXT, maxBytes, "\n[Catalog truncated]");
  }

  const bodyBudget = Math.max(0, maxBytes - preservedBytes - 2);
  const nameLines = sortedPacks.map((pack) => renderNormalizedPack(pack, false));
  const nameBytes = nameLines.map(utf8ByteLength);
  const totalNameBytes = nameBytes.reduce((sum, size) => sum + size, 0);
  const separatorTotal = Math.max(0, sortedPacks.length - 1);

  if (totalNameBytes + separatorTotal > bodyBudget) {
    const nameOnlyEntries: string[] = [];
    let usedBytes = 0;
    for (let index = 0; index < nameLines.length; index += 1) {
      const separatorBytes = nameOnlyEntries.length === 0 ? 0 : 1;
      if (usedBytes + separatorBytes + nameBytes[index]! > bodyBudget) break;
      nameOnlyEntries.push(nameLines[index]!);
      usedBytes += separatorBytes + nameBytes[index]!;
    }
    return renderContext(nameOnlyEntries.join("\n"), TRUNCATION_NOTE);
  }

  const extraBudget = bodyBudget - totalNameBytes - separatorTotal;
  const fullBytes = fullEntries.map(utf8ByteLength);
  const needs = sortedPacks.map((_, index) => fullBytes[index]! - nameBytes[index]!);
  const allocations = allocateDescriptionBudgets(needs, extraBudget);
  const compactEntries = sortedPacks.map((pack, index) =>
    renderPackWithinBudget(
      pack,
      nameLines[index]!,
      fullEntries[index]!,
      fullBytes[index]!,
      nameBytes[index]!,
      allocations[index]!,
    ),
  );
  return renderContext(compactEntries.join("\n"), TRUNCATION_NOTE);
}
