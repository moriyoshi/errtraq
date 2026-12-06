import { Step, Steps } from "fumadocs-ui/components/steps";
import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";
import { ConceptDiagram } from "@/components/concept-diagrams";
import { Diagram } from "@/components/diagram";
import { StackDiagram } from "@/components/stack-diagrams";

export function getMDXComponents(components?: MDXComponents): MDXComponents {
  return {
    ...defaultMdxComponents,
    Step,
    Steps,
    Diagram,
    StackDiagram,
    ConceptDiagram,
    ...components,
  };
}
