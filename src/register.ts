// The server entry of the Google OAuth connector.
//
// Nothing is read while it registers. Every member looks its host service up
// when it is called, so the order of activation is free.
//
// SDK imports are types only and the capability ids are literals: the values of
// the host's SDK are not available to a server entry.

import type { ExtensionHostContext, HostGoogleOAuthService, SignInClientProvider } from "@cinatra-ai/sdk-extensions";
import { registerGoogleOAuthConnector } from "./deps";
import { createGoogleOAuthClient } from "./lib/google-oauth-client";

const PACKAGE_NAME = "@cinatra-ai/google-oauth-connector";

export function register(ctx: ExtensionHostContext): void {
  const client = createGoogleOAuthClient(ctx);

  // Sign-in uses the setup page's settings and has its own redirect address.
  ctx.capabilities.registerProvider("sign-in-client", {
    packageName: PACKAGE_NAME,
    impl: {
      signInId: "google",
      readClient: async () => {
        const { clientId, clientSecret } = await client.getSettings();
        if (typeof clientId !== "string" || !clientId.trim()) return null;
        if (typeof clientSecret !== "string" || !clientSecret.trim()) return null;
        return { clientId, clientSecret };
      },
    } satisfies SignInClientProvider,
  });

  // Ask the host for the setup state without reading credentials.
  ctx.capabilities.registerProvider("connection-configuration-presence", {
    packageName: PACKAGE_NAME,
    impl: {
      readPresence: async (): Promise<{ state: "present" | "absent" | "unknown" }> => {
        try {
          const provider = ctx.capabilities.resolveProviders("@cinatra-ai/host:google-oauth")[0];
          const service = provider?.impl as HostGoogleOAuthService | undefined;
          if (!service?.readConfigurationPresence) return { state: "unknown" };
          const { state } = await service.readConfigurationPresence();
          return { state };
        } catch {
          return { state: "unknown" };
        }
      },
    },
  });

  registerGoogleOAuthConnector(client);
}
