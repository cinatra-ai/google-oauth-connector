// The slot through which the setup page and its save action reach the Google
// OAuth connection that `register(ctx)` created.
//
// Next.js compiles the page, the action and the server entry into separate
// bundles, so a module variable of one is not that of the other. The slot is on
// `globalThis` under a symbol all of them know.

import type { GoogleOAuthClient } from "./lib/google-oauth-client";

export type GoogleOAuthConnectorDeps = Pick<
  GoogleOAuthClient,
  "getSettings" | "getStatus" | "saveSettings" | "getOAuthCallbackUrl"
>;

const DEPS_KEY = Symbol.for("@cinatra-ai/google-oauth-connector:deps/v1");
const holder = globalThis as unknown as Record<symbol, GoogleOAuthConnectorDeps | undefined>;

export function registerGoogleOAuthConnector(deps: GoogleOAuthConnectorDeps): void {
  holder[DEPS_KEY] = deps;
}

export function getGoogleOAuthDeps(): GoogleOAuthConnectorDeps {
  const deps = holder[DEPS_KEY];
  if (!deps) {
    throw new Error("@cinatra-ai/google-oauth-connector: the connector is not activated in this process.");
  }
  return deps;
}
