import type { HLJSApi } from "highlight.js";

/** The languages the stack trace highlights; anything else is shown plain. */
export type Language =
  | "javascript"
  | "typescript"
  | "python"
  | "go"
  | "java"
  | "kotlin"
  | "ruby"
  | "php"
  | "csharp"
  | "rust"
  | "swift";

const EXTENSIONS: Record<string, Language> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  rb: "ruby",
  php: "php",
  cs: "csharp",
  rs: "rust",
  swift: "swift",
};

/** Sentry platform names; "cocoa" is mostly Objective-C, which is not highlighted. */
const PLATFORMS: Record<string, Language> = {
  javascript: "javascript",
  node: "javascript",
  python: "python",
  go: "go",
  java: "java",
  kotlin: "kotlin",
  ruby: "ruby",
  php: "php",
  csharp: "csharp",
  rust: "rust",
  swift: "swift",
};

/** Lower-case extension of the path's last segment, without any query or fragment. */
function extensionOf(path: string): string | null {
  const name = (path.split(/[?#]/)[0] ?? "").split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : null;
}

/**
 * The language of a frame's source: from the extension of `filename`, then of `absPath`, and
 * only when neither names an extension from the event `platform`. A file with an extension that
 * is not in the list (a C source in a Python event) is plain rather than guessed.
 */
export function languageFor(
  frame: { filename?: string | null; abs_path?: string | null },
  platform?: string | null,
): Language | null {
  for (const path of [frame.filename, frame.abs_path]) {
    const ext = path ? extensionOf(path) : null;
    if (ext !== null) return EXTENSIONS[ext] ?? null;
  }
  return PLATFORMS[(platform ?? "").toLowerCase()] ?? null;
}

const TAG = /<span[^>]*>|<\/span>|[^<]+/g;

/**
 * Split highlight.js output into one well-formed HTML string per source line. A span open at a
 * line break is closed at the end of that line and reopened at the start of the next.
 */
export function splitHighlighted(html: string): string[] {
  const lines: string[] = [];
  const open: string[] = [];
  let line = "";
  for (const piece of html.match(TAG) ?? []) {
    if (piece.startsWith("<span")) {
      open.push(piece);
      line += piece;
    } else if (piece === "</span>") {
      open.pop();
      line += piece;
    } else {
      const parts = piece.split("\n");
      parts.forEach((part, i) => {
        if (i > 0) {
          lines.push(line + "</span>".repeat(open.length));
          line = open.join("");
        }
        line += part;
      });
    }
  }
  lines.push(line + "</span>".repeat(open.length));
  return lines;
}

const MODULES: Record<Language, () => Promise<{ default: unknown }>> = {
  javascript: () => import("highlight.js/lib/languages/javascript"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  python: () => import("highlight.js/lib/languages/python"),
  go: () => import("highlight.js/lib/languages/go"),
  java: () => import("highlight.js/lib/languages/java"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  php: () => import("highlight.js/lib/languages/php"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  rust: () => import("highlight.js/lib/languages/rust"),
  swift: () => import("highlight.js/lib/languages/swift"),
};

const loaded = new Map<Language, Promise<HLJSApi | null>>();

/**
 * Load highlight.js core and the grammar for `language` on first use (each is its own chunk).
 * The promise is cached per language; a failed load resolves to null so the code stays plain.
 */
export function loadHighlighter(language: Language): Promise<HLJSApi | null> {
  let promise = loaded.get(language);
  if (!promise) {
    promise = Promise.all([
      import("highlight.js/lib/core"),
      MODULES[language](),
    ])
      .then(([core, mod]) => {
        const hljs = core.default;
        if (!hljs.getLanguage(language))
          hljs.registerLanguage(language, mod.default as never);
        return hljs;
      })
      .catch(() => null);
    loaded.set(language, promise);
  }
  return promise;
}

/**
 * Highlight source lines as one block (so multi-line strings and comments carry over) and return
 * the HTML of each line, or null when the result does not line up with the input.
 */
export function highlightLines(
  hljs: HLJSApi,
  language: Language,
  lines: readonly string[],
): string[] | null {
  try {
    const { value } = hljs.highlight(lines.join("\n"), {
      language,
      ignoreIllegals: true,
    });
    const out = splitHighlighted(value);
    return out.length === lines.length ? out : null;
  } catch {
    return null;
  }
}
