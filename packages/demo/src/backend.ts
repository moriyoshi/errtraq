/**
 * The one import point for the demo's backend: the in-memory Errtraq of
 * `@moriyoshi/errtraq-platform-browser`. (`dev/stub-backend.ts` is a tiny stand-in that unit tests
 * use to exercise the terminal without booting the whole pipeline.)
 */
export type {
  DemoAlert,
  DemoBackend,
} from "@moriyoshi/errtraq-platform-browser";
export { createBrowserBackend as createBackend } from "@moriyoshi/errtraq-platform-browser";
