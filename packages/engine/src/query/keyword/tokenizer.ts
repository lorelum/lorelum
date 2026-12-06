const CJK_OR_NON_CJK =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)|([^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)/gu;
const WORD_CHARACTERS = /[\p{L}\p{N}]+/gu;
const SIMPLE_LOWERCASE_WORD = /^[a-z]+$/;

function appendCjkTokens(text: string, tokens: string[]): void {
  const characters = Array.from(text);
  if (characters.length === 1) {
    tokens.push(characters[0]!);
    return;
  }
  for (let index = 0; index < characters.length - 1; index++) {
    tokens.push(`${characters[index]}${characters[index + 1]}`);
  }
}

function appendTechnicalTokens(text: string, tokens: string[]): void {
  for (const match of text.matchAll(WORD_CHARACTERS)) {
    const original = match[0];
    if (SIMPLE_LOWERCASE_WORD.test(original)) {
      tokens.push(original);
      continue;
    }
    const segments = original
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .replace(/([\p{L}])(\d)/gu, "$1 $2")
      .replace(/(\d)([\p{L}])/gu, "$1 $2")
      .match(/[^\s]+/g);
    if (segments === null || segments.length === 0) continue;
    if (segments.length > 1) tokens.push(original.toLowerCase());
    for (const segment of segments) {
      tokens.push(segment.toLowerCase());
    }
  }
}

/**
 * Produce the same normalized token stream for document fields and queries.
 * Contiguous CJK text uses overlapping bigrams; a one-character run is kept.
 */
export function tokenizeKeywordText(text: string): readonly string[] {
  const normalized = text.normalize("NFKC");
  const tokens: string[] = [];
  for (const match of normalized.matchAll(CJK_OR_NON_CJK)) {
    if (match[1] !== undefined) appendCjkTokens(match[1], tokens);
    else if (match[2] !== undefined) appendTechnicalTokens(match[2], tokens);
  }
  return tokens;
}

/** Encode already-tokenized text as literal FTS5 terms, never raw MATCH syntax. */
export function encodeKeywordMatch(tokens: readonly string[]): string | undefined {
  const uniqueTokens = [...new Set(tokens)];
  if (uniqueTokens.length === 0) return undefined;
  return uniqueTokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
}
