// The order matters: the shim and the stored token must be in place before the UI's modules run.
import { demoHost, installFetchShim, signIn } from "../src/shim";

const host = demoHost();
if (host) {
  installFetchShim(host);
  signIn(host);
}

await import("../../ui/src/main");
