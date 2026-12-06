"use client";
import NextLink from "next/link";
import type { ComponentProps } from "react";
import { demoPath, demoUrl } from "@/lib/demo";

/**
 * The link fumadocs renders everywhere: `next/link`, except for the demo, which is a static app
 * beside the docs rather than a Next route. That one is a plain same-tab anchor, so the router
 * neither prefetches it nor tries a client-side navigation to it.
 */
export function DocsLink({
  href = "#",
  prefetch,
  ...props
}: ComponentProps<"a"> & { prefetch?: boolean }) {
  if (href === demoPath) return <a href={demoUrl} {...props} />;
  return <NextLink href={href} prefetch={prefetch} {...props} />;
}
