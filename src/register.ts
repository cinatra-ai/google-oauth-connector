// The server entry of the Google OAuth connector.
//
// It hands the connection to the setup page and registers what the application
// and the other Google connectors read. Nothing is read here: every member looks
// its host service up when it is called, so the order of activation is free.
//
// SDK imports are types only and the capability ids are literals: the values of
// the host's SDK are not available to a server entry.

import type {
  ConnectorReadinessProvider,
  ExtensionHostContext,
  HostGoogleOAuthService,
  SignInClientProvider,
} from "@cinatra-ai/sdk-extensions";
import { registerGoogleOAuthConnector } from "./deps";
import { createGoogleOAuthClient } from "./lib/google-oauth-client";

const PACKAGE_NAME = "@cinatra-ai/google-oauth-connector";

export function register(ctx: ExtensionHostContext): void {
  const client = createGoogleOAuthClient(ctx);
  registerGoogleOAuthConnector(client);

  const provide = (capability: string, impl: unknown) =>
    ctx.capabilities.registerProvider(capability, { packageName: PACKAGE_NAME, impl });

  // What the Gmail, Calendar, Appointment Schedules and YouTube connectors call.
  provide("@cinatra-ai/host:google-oauth", {
    getStatus: () => client.getStatus(),
    apiFetch: client.apiFetch,
    refreshAccessTokenIfNeeded: (options) =>
      client.refreshAccessTokenIfNeeded(options as Parameters<typeof client.refreshAccessTokenIfNeeded>[0]),
    readConfigurationPresence: client.readConfigurationPresence,
  } satisfies HostGoogleOAuthService);

  // The client of "Sign in with Google". The stored redirect address is the one
  // of the connection service, not of the sign-in, so it is not passed on.
  provide("sign-in-client", {
    signInId: "google",
    readClient: async () => {
      const { clientId, clientSecret } = await client.getSettings();
      return clientId && clientSecret ? { clientId, clientSecret } : null;
    },
  } satisfies SignInClientProvider);

  // One connection for the whole instance, so it does not matter who asks.
  provide("connector-readiness", {
    read: async () => ({ connected: (await client.getStatus()).status === "connected" }),
  } satisfies ConnectorReadinessProvider);

  provide("connection-configuration-presence", { readPresence: client.readConfigurationPresence });
}
