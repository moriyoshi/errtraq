/**
 * The Errtraq wordmark (the project's logo text), drawn in the current text colour so it follows
 * the theme. Inline paths, so the strict CSP needs no image source. The <title> names it for
 * assistive technology and is its text content.
 */
import { WORDMARK } from "../assets/wordmark-path";

export function Wordmark() {
  return (
    <svg class="wordmark" viewBox="2 5.5 297.5 53.5" role="img">
      <title>Errtraq</title>
      <path d={WORDMARK} fill="currentColor" />
    </svg>
  );
}
