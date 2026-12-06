import type { LinkItemType } from "fumadocs-ui/layouts/shared";

/**
 * The in-browser demo, published beside the docs at `<base>/demo/`. It is a static app, not a Next
 * route, so links to it are plain anchors with the base path written in.
 */
export const demoUrl = `${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/demo/`;

/** The header's link to the demo. */
export const demoLink: LinkItemType = {
  text: "Live demo",
  url: demoUrl,
  external: true,
};
