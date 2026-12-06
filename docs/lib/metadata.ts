import type { Metadata } from "next";

/**
 * The site's one social-card image, rendered at build time by app/og.png/route.tsx. A plain URL
 * (not the opengraph-image file convention, which exports without an extension), so the base path
 * is written in; metadataBase makes it absolute.
 */
export const ogImage = {
  url: `${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/og.png`,
  width: 1200,
  height: 630,
  alt: "Errtraq: error tracking on your own stack",
  type: "image/png",
};

/**
 * A page's social-card metadata: its own title and description, and the site's image. A page that
 * sets openGraph or twitter replaces its parent's, so every page passes the image again.
 */
export function socialMetadata(
  title?: string,
  description?: string,
): Pick<Metadata, "openGraph" | "twitter"> {
  return {
    openGraph: {
      siteName: "Errtraq",
      type: "website",
      title,
      description,
      images: [ogImage],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [ogImage],
    },
  };
}
