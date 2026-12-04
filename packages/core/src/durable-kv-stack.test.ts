import { describe, expect, it } from "vitest";
import {
  durableBindingName,
  kvPersistenceOf,
  moduleName,
  slotKind,
} from "./stack.js";
import type { AdapterSelection } from "./stack-model.js";

describe("durableKv slot naming", () => {
  it("snake-cases only the durableKv module and keeps every other name", () => {
    expect(moduleName("kv")).toBe("kv");
    expect(moduleName("durableKv")).toBe("durable_kv");
    expect(moduleName("durableKv.cache")).toBe("durable_kv_cache");
    expect(moduleName("store.fooBar")).toBe("store_fooBar");
  });
  it("maps the slot to the kind of KV", () => {
    expect(slotKind("durableKv")).toBe("kv");
    expect(slotKind("kv")).toBe("kv");
    expect(slotKind("nope")).toBeUndefined();
  });
});

describe("durableBindingName", () => {
  it("scopes an ERRTRAQ_ binding to the durable slot and prefixes any other", () => {
    expect(durableBindingName("ERRTRAQ_KV_REDIS_HOST")).toBe(
      "ERRTRAQ_DURABLE_KV_REDIS_HOST",
    );
    expect(durableBindingName("OTHER")).toBe("DURABLE_OTHER");
  });
});

describe("kvPersistenceOf", () => {
  const select = (capabilities: Record<string, string>) =>
    ({ manifest: { capabilities } }) as unknown as AdapterSelection;
  it("reads the declaration and treats silence or garbage as unknown", () => {
    expect(kvPersistenceOf(select({ kvPersistence: "persistent" }))).toBe(
      "persistent",
    );
    expect(kvPersistenceOf(select({ kvPersistence: "volatile" }))).toBe(
      "volatile",
    );
    expect(kvPersistenceOf(select({}))).toBe("unknown");
    expect(kvPersistenceOf(select({ kvPersistence: "maybe" }))).toBe("unknown");
  });
});
