import { describe, expect, it } from "vitest";
import { identityLabel, truncate } from "./identity";

describe("identityLabel", () => {
  it("prefers the name, then the email, then the subject, then a generic label", () => {
    expect(
      identityLabel({ kind: "oidc", name: "Ann", email: "a@x", subject: "s" })
        .text,
    ).toBe("Ann");
    expect(
      identityLabel({ kind: "oidc", email: "a@x", subject: "s" }).text,
    ).toBe("a@x");
    expect(identityLabel({ kind: "proxy", subject: "alice" }).text).toBe(
      "alice",
    );
    expect(identityLabel({ kind: "errtraq" }).text).toBe("Signed in");
    expect(identityLabel({}).text).toBe("Signed in");
  });
  it("skips blank values", () => {
    expect(
      identityLabel({ kind: "oidc", name: "  ", email: "", subject: "s" }).text,
    ).toBe("s");
    expect(identityLabel({ kind: "oidc", name: null, email: null }).text).toBe(
      "Signed in",
    );
  });
  it("labels the principal kind", () => {
    expect(identityLabel({ kind: "errtraq" }).badge).toBe("Errtraq");
    expect(identityLabel({ kind: "oidc" }).badge).toBe("SSO");
    expect(identityLabel({ kind: "proxy" }).badge).toBe("proxy");
    expect(identityLabel({ kind: "other" }).badge).toBe("other");
    expect(identityLabel({}).badge).toBeNull();
  });
});

describe("truncate", () => {
  it("leaves short values alone and caps long ones with an ellipsis", () => {
    expect(truncate("abc", 3)).toBe("abc");
    expect(truncate("abcdef", 4)).toBe("abc…");
    expect(truncate("abcdef", 0)).toBe("…");
  });
  it("counts code points, not UTF-16 units", () => {
    expect(truncate("😀😀😀😀", 3)).toBe("😀😀…");
  });
});
