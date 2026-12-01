// The deny patterns of section 3.4 of .agents-docs/ALB_B_RUN_PLAN.md. The capture function uses them as
// a last safety net over its own redacted output (fail closed), and check-clean.mjs applies them to every
// candidate file. Matches are reported by rule and position only, never by content.

export const PLACEHOLDER_ARN =
  "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/example/0000000000000000";
export const PLACEHOLDER_IP = "203.0.113.10";
export const PLACEHOLDER_TRACE = "Root=1-00000000-000000000000000000000000";

/** The ARN of a load balancer target group, the only ARN shape the redactor accepts to replace. */
export const TARGET_GROUP_ARN =
  /^arn:aws(?:-cn|-us-gov)?:elasticloadbalancing:[a-z0-9-]+:\d{12}:targetgroup\/[A-Za-z0-9-]{1,32}\/[0-9a-f]{16}$/;

const IPV6 =
  /(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4})?|::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4}/gi;

/** Each rule returns the start offsets of its hits in the text (with the allowed placeholders blanked). */
export const RULES = [
  { id: "jwt-header-prefix", find: (t) => positions(t, /eyJ/g) },
  {
    id: "jwt-three-segments",
    find: (t) =>
      positions(
        t,
        /[A-Za-z0-9_+/=-]{8,}\.[A-Za-z0-9_+/=-]{8,}\.[A-Za-z0-9_+/=-]{8,}/g,
      ),
  },
  { id: "arn", find: (t) => positions(t, /arn:[^\s"'\\]*/g) },
  {
    id: "twelve-digit-run",
    find: (t) => positions(t, /(?<!\d)\d{12,}(?!\d)/g),
  },
  { id: "amazonaws.com", find: (t) => positions(t, /amazonaws\.com/gi) },
  { id: "cognito", find: (t) => positions(t, /cognito/gi) },
  { id: "elb.", find: (t) => positions(t, /elb\./gi) },
  { id: "at-sign", find: (t) => positions(t, /@/g) },
  {
    id: "ipv4",
    find: (t) => positions(t, /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g),
  },
  { id: "ipv6", find: (t) => positions(t, IPV6) },
  {
    id: "session-cookie-value",
    find: (t) =>
      positions(
        t,
        /AWSELBAuthSessionCookie[\w-]*=(?!<redacted:\d+>)[^;\s"\\]+/g,
      ),
  },
  { id: "bearer", find: (t) => positions(t, /Bearer\s/gi) },
  {
    id: "oidc-header-value",
    find: (t) =>
      positions(
        t,
        /x-amzn-oidc-[a-z]+["']?\s*[:=]\s*(?:\[\s*)?["']?(?![<"'\s[])[^\s"']/gi,
      ),
  },
];

function positions(text, pattern) {
  const out = [];
  for (const match of text.matchAll(pattern)) out.push(match.index ?? 0);
  return out;
}

/** The text with the few strings that are allowed to look sensitive replaced by same-length blanks. */
export function blankAllowed(text) {
  return text
    .split(PLACEHOLDER_ARN)
    .join(" ".repeat(PLACEHOLDER_ARN.length))
    .split(PLACEHOLDER_IP)
    .join(" ".repeat(PLACEHOLDER_IP.length))
    .split(PLACEHOLDER_TRACE)
    .join(" ".repeat(PLACEHOLDER_TRACE.length));
}

/** All static hits: `[{ rule, index }]`. Never carries the matched text. */
export function scan(text) {
  const blanked = blankAllowed(text);
  const hits = [];
  for (const rule of RULES)
    for (const index of rule.find(blanked)) hits.push({ rule: rule.id, index });
  return hits;
}
