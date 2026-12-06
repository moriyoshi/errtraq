import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import { WORDMARK, WORDMARK_VIEWBOX } from "@/components/wordmark";
import { ogImage } from "@/lib/metadata";

/**
 * The one social-card image for every page (see lib/metadata.ts): the wordmark, the tagline and the
 * mascot on the top page's hero colours. Rendered once at build time, as out/og.png.
 */
export const dynamic = "force-static";

const INK = "#26261c";

export async function GET() {
  const [mascot, regular, semibold] = await Promise.all([
    readFile(join(process.cwd(), "assets/mascot.svg")),
    readFile(
      join(
        process.cwd(),
        "node_modules/@fontsource/barlow/files/barlow-latin-400-normal.woff",
      ),
    ),
    readFile(
      join(
        process.cwd(),
        "node_modules/@fontsource/barlow/files/barlow-latin-600-normal.woff",
      ),
    ),
  ]);
  return new ImageResponse(
    <div
      style={{
        display: "flex",
        width: "100%",
        height: "100%",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "72px 80px",
        background: "#ebe5d6",
        color: INK,
        fontFamily: "Barlow",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", width: 640 }}>
        <svg
          aria-hidden="true"
          width={300}
          height={54}
          viewBox={WORDMARK_VIEWBOX}
        >
          <path d={WORDMARK} fill={INK} />
        </svg>
        <div
          style={{
            marginTop: 48,
            fontSize: 80,
            fontWeight: 600,
            lineHeight: 1.02,
            letterSpacing: -2,
          }}
        >
          Error tracking on your own stack
        </div>
        <div
          style={{
            marginTop: 28,
            fontSize: 32,
            lineHeight: 1.35,
            color: "#4d4a3b",
          }}
        >
          A Sentry-compatible, serverless-first issue tracker with pluggable
          storage, queues and compute.
        </div>
      </div>
      {/* biome-ignore lint/performance/noImgElement: rendered by next/og, not the browser */}
      <img
        alt=""
        width={400}
        height={343}
        src={`data:image/svg+xml;base64,${mascot.toString("base64")}`}
      />
    </div>,
    {
      width: ogImage.width,
      height: ogImage.height,
      fonts: [
        { name: "Barlow", data: regular, weight: 400, style: "normal" },
        { name: "Barlow", data: semibold, weight: 600, style: "normal" },
      ],
    },
  );
}
