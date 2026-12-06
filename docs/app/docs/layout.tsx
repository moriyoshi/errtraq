import { DocsLayout } from "fumadocs-ui/layouts/docs";
import type { ReactNode } from "react";
import { Wordmark } from "@/components/wordmark";
import { demoLink } from "@/lib/demo";
import { source } from "@/lib/source";

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout
      tree={source.getPageTree()}
      nav={{ title: <Wordmark className="h-5 w-auto" /> }}
      links={[demoLink]}
      githubUrl="https://github.com/moriyoshi/errtraq"
    >
      {children}
    </DocsLayout>
  );
}
