// A small YAML reader for what the chart and its fixtures contain: block maps and sequences,
// flow collections, plain and quoted scalars, comments and `---` document separators. It exists so
// the chart check has no dependency; it does not implement anchors, tags or block scalars and
// throws on them rather than guessing.

function scalar(text) {
  const t = text.trim();
  if (t === "" || t === "~" || t === "null") return null;
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^-?\d+$/.test(t)) return Number(t);
  if (/^-?\d+\.\d+$/.test(t)) return Number(t);
  if (t.startsWith('"')) return JSON.parse(t);
  if (t.startsWith("'")) {
    if (!t.endsWith("'") || t.length < 2) throw new Error(`Bad scalar ${t}`);
    return t.slice(1, -1).replaceAll("''", "'");
  }
  if (/^[|>&*!]/.test(t)) throw new Error(`Unsupported YAML construct: ${t}`);
  return t;
}
/** A flow collection: `[a, "b"]` or `{ k: v }`, nested. */
function flow(text) {
  let i = 0;
  const skip = () => {
    while (text[i] === " ") i += 1;
  };
  const parseValue = () => {
    skip();
    if (text[i] === "[") {
      i += 1;
      const list = [];
      skip();
      while (text[i] !== "]") {
        list.push(parseValue());
        skip();
        if (text[i] === ",") i += 1;
        skip();
      }
      i += 1;
      return list;
    }
    if (text[i] === "{") {
      i += 1;
      const map = {};
      skip();
      while (text[i] !== "}") {
        const key = token(":");
        if (text[i] !== ":") throw new Error(`Bad flow map in ${text}`);
        i += 1;
        map[key] = parseValue();
        skip();
        if (text[i] === ",") i += 1;
        skip();
      }
      i += 1;
      return map;
    }
    return scalar(token(",]}"));
  };
  const token = (stops) => {
    skip();
    const start = i;
    if (text[i] === '"' || text[i] === "'") {
      const quote = text[i];
      i += 1;
      while (i < text.length && !(text[i] === quote && text[i - 1] !== "\\"))
        i += 1;
      i += 1;
      return text
        .slice(start, i)
        .trim()
        .replace(/^"(.*)"$/s, (m) => m);
    }
    while (i < text.length && !stops.includes(text[i])) i += 1;
    return text.slice(start, i).trim();
  };
  const value = parseValue();
  return value;
}
function value(text) {
  const t = text.trim();
  if (t.startsWith("[") || t.startsWith("{")) return flow(t);
  return scalar(t);
}
/** Split `key: rest`, with a plain or double-quoted key. */
function splitKey(text) {
  let key;
  let rest;
  if (text.startsWith('"')) {
    const end = text.indexOf('":');
    if (end < 0) return undefined;
    key = JSON.parse(text.slice(0, end + 1));
    rest = text.slice(end + 2);
  } else {
    const match = /^([^\s:#][^:]*?):(?:\s+(.*)|$)/.exec(text);
    if (!match) return undefined;
    [, key, rest = ""] = match;
  }
  return [key, rest];
}
function prepare(text) {
  return text
    .split("\n")
    .map((raw) => raw.replace(/\s+$/, ""))
    .filter((raw) => raw.trim() !== "" && !raw.trim().startsWith("#"))
    .map((raw) => ({
      indent: raw.length - raw.trimStart().length,
      text: raw.trim(),
    }));
}
function block(lines, start, indent) {
  const first = lines[start];
  if (!first) return [null, start];
  if (first.text === "-" || first.text.startsWith("- ")) {
    const list = [];
    let i = start;
    while (
      i < lines.length &&
      lines[i].indent === indent &&
      (lines[i].text === "-" || lines[i].text.startsWith("- "))
    ) {
      const rest = lines[i].text === "-" ? "" : lines[i].text.slice(2);
      if (rest === "") {
        const [item, next] = block(
          lines,
          i + 1,
          lines[i + 1]?.indent ?? indent + 1,
        );
        list.push(item);
        i = next;
      } else if (!/^[[{]/.test(rest) && splitKey(rest)) {
        // `- key: value` opens a map whose first entry sits on the dash line.
        lines[i] = { indent: indent + 2, text: rest };
        const [item, next] = block(lines, i, indent + 2);
        list.push(item);
        i = next;
      } else {
        list.push(value(rest));
        i += 1;
      }
    }
    return [list, i];
  }
  const map = {};
  let i = start;
  while (i < lines.length && lines[i].indent === indent) {
    const pair = splitKey(lines[i].text);
    if (!pair) throw new Error(`Cannot parse line: ${lines[i].text}`);
    const [key, rest] = pair;
    if (rest.trim() === "") {
      const next = lines[i + 1];
      if (
        next &&
        (next.indent > indent ||
          (next.indent === indent && next.text.startsWith("- ")))
      ) {
        const [item, after] = block(lines, i + 1, next.indent);
        map[key] = item;
        i = after;
      } else {
        map[key] = null;
        i += 1;
      }
    } else {
      map[key] = value(rest);
      i += 1;
    }
  }
  return [map, i];
}
export function parseYaml(text) {
  const lines = prepare(text);
  if (!lines.length) return null;
  const [result, end] = block(lines, 0, lines[0].indent);
  if (end !== lines.length)
    throw new Error(`Unparsed YAML near: ${lines[end].text}`);
  return result;
}
export function parseYamlDocuments(text) {
  return text
    .split(/^---\s*$/m)
    .filter((part) => part.trim() !== "")
    .map((part) => parseYaml(part));
}
