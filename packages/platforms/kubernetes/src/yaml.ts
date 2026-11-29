/**
 * A deterministic YAML writer for plain data. Strings are always double-quoted JSON strings (valid
 * YAML, no implicit typing surprises), object keys are sorted, empty collections are flow style.
 */
export type YamlValue =
  | null
  | boolean
  | number
  | string
  | YamlValue[]
  | { [key: string]: YamlValue };
const KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const key = (name: string) => (KEY.test(name) ? name : JSON.stringify(name));
function scalar(value: null | boolean | number | string): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && !Number.isFinite(value))
    throw new Error("Non-finite number in values");
  return String(value);
}
function lines(value: YamlValue, indent: string): string[] {
  if (Array.isArray(value)) {
    if (!value.length) return [`${indent}[]`];
    return value.flatMap((item) => {
      if (item === null || typeof item !== "object")
        return [`${indent}- ${scalar(item)}`];
      const inner = lines(item, `${indent}  `);
      const [first = "", ...rest] = inner;
      // `- ` replaces the first inner line's indentation.
      return [`${indent}- ${first.slice(indent.length + 2)}`, ...rest];
    });
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    if (!entries.length) return [`${indent}{}`];
    return entries.flatMap(([name, item]) => {
      if (item === null || typeof item !== "object")
        return [`${indent}${key(name)}: ${scalar(item)}`];
      if (Array.isArray(item) ? item.length === 0 : !Object.keys(item).length)
        return [`${indent}${key(name)}: ${Array.isArray(item) ? "[]" : "{}"}`];
      return [`${indent}${key(name)}:`, ...lines(item, `${indent}  `)];
    });
  }
  return [`${indent}${scalar(value)}`];
}
export function toYaml(value: YamlValue): string {
  return `${lines(value, "").join("\n")}\n`;
}
