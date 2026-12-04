import { UnsupportedQueryError } from "./errors.js";

/** At most this many distinct words in one free-text search. */
export const ISSUE_SEARCH_MAX_WORDS = 8;
/** A word longer than this (in characters) is rejected, not truncated. */
export const ISSUE_SEARCH_MAX_WORD_LENGTH = 64;

/**
 * The words of an issue free-text search (`IssueQuery.text`): runs of letters, digits and
 * underscores, in order of first appearance and without repeats. Every other character is a
 * separator, so operator characters of a store's own search syntax (`+ - * " ( ) < > ~ @`) carry
 * no meaning and cannot change the query. Case is left to the store (matching ignores it).
 *
 * Text without a word, with too many words or with a word that is too long is rejected with
 * `UnsupportedQueryError`: a search is never narrowed or ignored silently.
 */
export function issueSearchWords(text: string): string[] {
  const words = [
    ...new Set(
      (text.normalize("NFC").match(/[\p{L}\p{N}_]+/gu) ?? []).map((word) =>
        word.toLowerCase(),
      ),
    ),
  ];
  if (words.length === 0)
    throw new UnsupportedQueryError("Search text has no searchable word");
  if (words.length > ISSUE_SEARCH_MAX_WORDS)
    throw new UnsupportedQueryError(
      `Search text has more than ${ISSUE_SEARCH_MAX_WORDS} words`,
    );
  if (words.some((word) => [...word].length > ISSUE_SEARCH_MAX_WORD_LENGTH))
    throw new UnsupportedQueryError(
      `A search word is longer than ${ISSUE_SEARCH_MAX_WORD_LENGTH} characters`,
    );
  return words;
}
