import { uiShell } from "../../../packages/platforms/cloudflare/src/ui-assets.ts";

// A Worker with the platform's real shell fallback and nothing else: the routing contract of the
// static assets does not need the API behind it (`pnpm emulate:cf-ui` runs the real bundle).
export default {
  async fetch(request: Request, env: { ERRTRAQ_UI_SHELL: string }) {
    const { pathname } = new URL(request.url);
    if (pathname === "/_errtraq/health") return Response.json({ status: "ok" });
    if (pathname === "/api" || pathname.startsWith("/api/"))
      return Response.json({ detail: "worker" }, { status: 401 });
    const shell = await uiShell(env.ERRTRAQ_UI_SHELL)(
      { req: { raw: request } } as never,
      async () => {},
    );
    return shell ?? new Response("404 Not Found", { status: 404 });
  },
};
