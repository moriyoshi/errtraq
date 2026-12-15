import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  deriveDeployment,
  isOutputRef,
  type OutputType,
  type ResolvedStack,
  stackValue,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import stack from "./cloudflare.ts";
import archive from "./cloudflare-archive.ts";
import bootstrap from "./cloudflare-bootstrap.ts";
import erasure from "./cloudflare-erasure.ts";
import perTopic from "./cloudflare-per-topic.ts";

const stacks = { stack, archive, bootstrap, erasure, perTopic } as Record<
  string,
  ResolvedStack
>;
function references(value: unknown): { name: string; path: string[] }[] {
  if (isOutputRef(value))
    return [{ name: value.name, path: [...(value.path ?? [])] }];
  if (!value || typeof value !== "object") return [];
  return Object.values(value).flatMap(references);
}
function assertType(value: unknown, type: OutputType, path: string): void {
  if (typeof type === "string") {
    if (type === "string[]") {
      expect(Array.isArray(value), path).toBe(true);
      if (Array.isArray(value))
        for (const item of value) expect(item, path).toBe("string");
    } else expect(value, path).toBe("string");
    return;
  }
  expect(value && typeof value === "object", path).toBe(true);
  expect(Array.isArray(value), path).toBe(false);
  if (value && typeof value === "object")
    for (const [key, child] of Object.entries(value))
      assertType(child, type.map, `${path}.${key}`);
}
function atPath(value: unknown, path: readonly string[]): unknown {
  for (const key of path) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
      return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}
const shapes: unknown = JSON.parse(
  readFileSync(resolve("infra/modules/cloudflare/output-shapes.json"), "utf8"),
);
/** The attributes of an object-typed variable: name and whether it is optional. */
function objectAttributes(variables: string, variable: string) {
  const start = variables.indexOf(`variable "${variable}"`);
  const body = variables.slice(start, variables.indexOf("\nvariable ", start));
  const type = body.slice(body.indexOf("type"), body.indexOf("description"));
  return [...type.matchAll(/^ {4}(\w+)\s*=\s*(optional\()?/gm)].map(
    (match) => ({
      name: match[1] ?? "",
      optional: match[2] !== undefined,
    }),
  );
}
describe.each(Object.keys(stacks))(
  "Cloudflare module descriptor contracts: %s",
  (name) => {
    const selected = stacks[name] as ResolvedStack;
    it("declares exactly its HCL outputs and supplies only declared variables", () => {
      const view = deriveDeployment(selected);
      for (const selection of [
        selected.platform,
        selected.store,
        selected.queue,
        selected.blob,
        selected.kv,
        ...(selected.archive ? [selected.archive] : []),
      ]) {
        const module = selection.infra.module;
        expect(module.provider).toBe("cloudflare");
        const directory = resolve(
          "infra/modules",
          module.provider,
          module.component,
        );
        const source = readdirSync(directory)
          .filter((file) => file.endsWith(".tf"))
          .map((file) => readFileSync(resolve(directory, file), "utf8"))
          .join("\n");
        const outputs = [
          ...source.matchAll(/^output\s+"([a-zA-Z0-9_]+)"\s*\{/gm),
        ]
          .map((match) => match[1])
          .sort();
        const variables = [
          ...source.matchAll(/^variable\s+"([a-zA-Z0-9_]+)"\s*\{/gm),
        ].map((match) => match[1]);
        expect(outputs, module.component).toEqual(
          Object.keys(module.outputs).sort(),
        );
        const actual = atPath(shapes, [module.component]);
        expect(actual, `${module.component} output snapshot`).toBeTruthy();
        for (const [output, type] of Object.entries(module.outputs))
          assertType(
            atPath(actual, [output]),
            type,
            `${module.component}.${output}`,
          );
        for (const ref of references([
          selection.infra.resources,
          selection.infra.capabilities,
          selection.infra.bindings,
        ])) {
          // The snapshot has the keys of one mock run; a keyed output (the queues) is checked
          // against any entry of it, since every key has the same shape.
          const keyed = atPath(actual, [ref.name]);
          const key =
            ref.path[0] !== undefined &&
            keyed &&
            typeof keyed === "object" &&
            !Object.hasOwn(keyed, ref.path[0])
              ? Object.keys(keyed)[0]
              : undefined;
          expect(
            atPath(actual, [
              ref.name,
              ...(key === undefined ? ref.path : [key, ...ref.path.slice(1)]),
            ]),
            `${module.component}.${[ref.name, ...ref.path].join(".")}`,
          ).toBeDefined();
        }
        const inputs = selection.infra.inputs(selection.config, view);
        expect(
          Object.keys(inputs).filter((input) => !variables.includes(input)),
        ).toEqual([]);
        // A module that declares `protection` defaults it to "production", so a root that forgets
        // to pass the stack's choice silently ignores `protection: "disposable"`.
        if (variables.includes("protection"))
          expect(inputs.protection, `${module.component}.protection`).toEqual(
            stackValue("protection"),
          );
        const variablesSource = readFileSync(
          resolve(directory, "variables.tf"),
          "utf8",
        );
        for (const declaration of variablesSource.matchAll(
          /^variable\s+"([a-zA-Z0-9_]+)"\s*\{([\s\S]*?)(?=^variable\s+"|$(?![\s\S]))/gm,
        )) {
          const variable = declaration[1] ?? "";
          if (!(variable in inputs))
            expect(declaration[2], variable).toMatch(/\bdefault\s*=/);
        }
      }
    });
    it("supplies every attribute the worker-app object variables declare, and no other", () => {
      const view = deriveDeployment(selected);
      const inputs = selected.platform.infra.inputs(
        selected.platform.config,
        view,
      );
      const variables = readFileSync(
        resolve("infra/modules/cloudflare/worker-app/variables.tf"),
        "utf8",
      );
      for (const variable of ["functions", "queue_consumers"]) {
        const declared = objectAttributes(variables, variable);
        expect(declared.length, variable).toBeGreaterThan(3);
        const supplied = inputs[variable] as Record<string, object>;
        for (const [key, entry] of Object.entries(supplied)) {
          const supplied = Object.keys(entry);
          expect(
            supplied.filter((item) => !declared.some((d) => d.name === item)),
            `${variable}.${key} supplies an undeclared attribute`,
          ).toEqual([]);
          expect(
            declared
              .filter((d) => !d.optional && !supplied.includes(d.name))
              .map((d) => d.name),
            `${variable}.${key} lacks a required attribute`,
          ).toEqual([]);
        }
      }
    });
    it("hands the consumer the queue ids and dead-letter names the queues module outputs", () => {
      const view = deriveDeployment(selected);
      const inputs = selected.platform.infra.inputs(
        selected.platform.config,
        view,
      );
      const consumers = inputs.queue_consumers as Record<
        string,
        { queue_id: unknown; queue_name: unknown; dlq_name: unknown }
      >;
      expect(Object.keys(consumers).length).toBeGreaterThan(0);
      for (const consumer of Object.values(consumers)) {
        expect(
          references(consumer)
            .map((ref) => ref.path.at(-1))
            .sort(),
        ).toEqual(["dlq_name", "id", "name"]);
        // The snapshot has the keys of one mock run: every key has the same shape.
        const path = (consumer.queue_id as { path: string[] }).path;
        const keys = atPath(shapes, ["queues", "queues"]) as object;
        expect(
          atPath(shapes, [
            "queues",
            "queues",
            Object.hasOwn(keys, path[0] ?? "")
              ? (path[0] as string)
              : (Object.keys(keys)[0] as string),
            ...path.slice(1),
          ]),
        ).toBeDefined();
      }
      // The queues module no longer carries a consumer: the platform module attaches it.
      expect(
        selected.queue.infra.inputs(selected.queue.config, view),
      ).not.toHaveProperty("consumer_script_name");
    });
  },
);
