// The server entry of the Google OAuth connector: it supplies the stored client.
//
// Nothing is read while it registers. Every member looks its host service up
// when it is called, so the order of activation is free.
//
// SDK imports are types only and the capability ids are literals: the values of
// the host's SDK are not available to a server entry.

import type { ExtensionHostContext, SignInClientProvider } from "@cinatra-ai/sdk-extensions";
import { registerGoogleOAuthConnector } from "./deps";
import { createGoogleOAuthClient } from "./lib/google-oauth-client";
import { readStoredClient } from "./lib/stored-client";

const PACKAGE_NAME = "@cinatra-ai/google-oauth-connector";

export function register(ctx: ExtensionHostContext): void {
  // The client of "Sign in with Google". The stored redirect address is the one
  // of the connection service, not of the sign-in, so it is not passed on.
  ctx.capabilities.registerProvider("sign-in-client", {
    packageName: PACKAGE_NAME,
    impl: { signInId: "google", readClient: async () => readStoredClient(ctx) } satisfies SignInClientProvider,
  });

  // Is a client set up? Answers with a state only, never with a value. A row
  // that cannot be read is "unknown", never "absent".
  ctx.capabilities.registerProvider("connection-configuration-presence", {
    packageName: PACKAGE_NAME,
    impl: {
      readPresence: async (): Promise<{ state: "present" | "absent" | "unknown" }> => {
        try {
          return { state: readStoredClient(ctx) ? "present" : "absent" };
        } catch {
          return { state: "unknown" };
        }
      },
    },
  });

  registerGoogleOAuthConnector(createGoogleOAuthClient(ctx));
}
