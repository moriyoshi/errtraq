import { authMode, uiConfig } from "../auth/config";
import { handleUnauthorized, peekToken } from "../auth/session";
import { createApiClient } from "./client";

/**
 * The API's origin from the page's settings, for a UI served on another origin than the API (the
 * API then needs CORS). Empty means same origin: `/api/0/...`.
 */
export const apiBase: string = uiConfig.apiBase;

export const api = createApiClient({
  base: apiBase,
  getToken: peekToken,
  proxy: authMode === "proxy",
  onUnauthorized: handleUnauthorized,
});
