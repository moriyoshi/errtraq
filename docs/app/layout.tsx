import "@fontsource/barlow/400.css";
import "@fontsource/barlow/400-italic.css";
import "@fontsource/barlow/500.css";
import "@fontsource/barlow/600.css";
import "@fontsource/barlow/700.css";
import "./global.css";
import { RootProvider } from "fumadocs-ui/provider/next";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { DocsLink } from "@/components/docs-link";
import { socialMetadata } from "@/lib/metadata";

export const metadata: Metadata = {
  // Social cards need absolute URLs: the Pages workflow passes the site's origin.
  metadataBase: new URL(
    process.env.DOCS_SITE_ORIGIN ?? "http://localhost:3000",
  ),
  title: { default: "Errtraq", template: "%s | Errtraq" },
  description:
    "A Sentry-compatible, serverless-first issue tracker with pluggable storage, queues and compute.",
  ...socialMetadata(),
};

const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        <RootProvider
          components={{ Link: DocsLink }}
          search={{
            options: { type: "static", api: `${basePath}/api/search` },
          }}
        >
          {children}
        </RootProvider>
      </body>
    </html>
  );
}
