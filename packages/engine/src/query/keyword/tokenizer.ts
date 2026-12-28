const CJK_OR_NON_CJK =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)|([^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)/gu;
const WORD_CHARACTERS = /[\p{L}\p{N}]+/gu;
const SIMPLE_LOWERCASE_WORD = /^[a-z]+$/;

/**
 * High-frequency English function words filtered from FTS5 query MATCH expressions.
 * Deliberately excludes technical terms and domain nouns; never applied during document indexing.
 */
const ENGLISH_QUERY_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "in",
  "on",
  "at",
  "to",
  "for",
  "of",
  "with",
  "by",
  "from",
  "as",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "should",
  "can",
  "could",
  "may",
  "might",
  "must",
  "shall",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "i",
  "we",
  "you",
  "they",
  "our",
  "your",
  "their",
  "my",
  "me",
  "us",
  "them",
  "how",
  "what",
  "when",
  "where",
  "why",
  "which",
  "who",
  "while",
  "if",
  "then",
  "than",
  "into",
  "about",
  "across",
  "without",
  "not",
  "no",
  "so",
]);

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

/**
 * Drop high-frequency English function words from query tokens before FTS5 MATCH encoding.
 * Falls back to the original tokens when every token is a stopword so legal queries never empty out.
 */
export function filterKeywordQueryTokens(tokens: readonly string[]): readonly string[] {
  const filtered = tokens.filter((token) => !ENGLISH_QUERY_STOPWORDS.has(token));
  return filtered.length > 0 ? Object.freeze(filtered) : tokens;
}

/** Encode already-tokenized text as literal FTS5 terms, never raw MATCH syntax. */
export function encodeKeywordMatch(tokens: readonly string[]): string | undefined {
  const uniqueTokens = [...new Set(tokens)];
  if (uniqueTokens.length === 0) return undefined;
  return uniqueTokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
}
