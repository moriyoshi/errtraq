import { describe, expect, it } from "vitest";
import {
  claimReload,
  createRenewer,
  RELOAD_INTERVAL_MS,
  RENEW_FAILED,
  RENEW_PARAM,
  renewUrl,
  withoutRenewParam,
} from "./proxy";

const memory = () => {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
};

describe("proxy reload limit", () => {
  it("allows one reload a minute and then refuses", () => {
    const store = memory();
    expect(claimReload(store, 1_000_000)).toBe(true);
    expect(claimReload(store, 1_000_000 + RELOAD_INTERVAL_MS - 1)).toBe(false);
    expect(claimReload(store, 1_000_000 + RELOAD_INTERVAL_MS)).toBe(true);
  });
  it("refuses when it cannot remember, so a reload loop is impossible", () => {
    const broken = {
      getItem: () => null,
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(claimReload(broken, 5)).toBe(false);
  });
});

describe("proxy session renewal", () => {
  const setup = (store: ReturnType<typeof memory> | null = memory()) => {
    let now = 1_000_000;
    const navigations: string[] = [];
    const failures: string[] = [];
    const renew = createRenewer({
      store: store ?? undefined,
      now: () => now,
      href: () => "https://errtraq.example.com/acme/web/issues?query=a#top",
      navigate: (url) => void navigations.push(url),
      fail: (message) => void failures.push(message),
    });
    return {
      renew,
      navigations,
      failures,
      advance: (ms: number) => {
        now += ms;
      },
    };
  };

  it("navigates once when several calls fail together, and shows no error", () => {
    const { renew, navigations, failures } = setup();
    for (let i = 0; i < 6; i++) renew();
    expect(navigations).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it("navigates to the current URL with a cache-busting parameter", () => {
    const { renew, navigations } = setup();
    renew();
    const url = new URL(navigations[0] ?? "");
    expect(url.pathname).toBe("/acme/web/issues");
    expect(url.searchParams.get("query")).toBe("a");
    expect(url.searchParams.get(RENEW_PARAM)).toBe("1000000");
    expect(url.hash).toBe("#top");
  });

  it("shows the error only when a later page still gets 401 within the minute", () => {
    const store = memory();
    // The first page claims and navigates; the page after the navigation is a new renewer.
    setup(store).renew();
    const second = setup(store);
    second.renew();
    expect(second.navigations).toEqual([]);
    expect(second.failures).toEqual([RENEW_FAILED]);
  });

  it("renews again after the interval", () => {
    const store = memory();
    setup(store).renew();
    const later = setup(store);
    later.advance(RELOAD_INTERVAL_MS);
    later.renew();
    expect(later.navigations).toHaveLength(1);
  });

  it("shows the error without storage instead of navigating", () => {
    const { renew, navigations, failures } = setup(null);
    renew();
    expect(navigations).toEqual([]);
    expect(failures).toEqual([RENEW_FAILED]);
  });

  it("removes the renewal parameter and leaves other URLs alone", () => {
    const renewed = renewUrl("https://x.example.com/a?b=1", 5);
    expect(withoutRenewParam(renewed)).toBe("https://x.example.com/a?b=1");
    expect(withoutRenewParam("https://x.example.com/a?b=1")).toBeUndefined();
  });
});
