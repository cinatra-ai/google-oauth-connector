// The Google OAuth client that is stored in the host's connector configuration.
//
// `readStoredClient` alone decides whether a stored pair is complete. Whoever
// needs the client, or needs to know whether there is one, asks it, so the
// sign-in and the setup state cannot disagree.

import type { ExtensionHostContext, HostConnectorConfigService } from "@cinatra-ai/sdk-extensions";

export const SETTINGS_KEY = "google_oauth";

export type StoredClient = { clientId: string; clientSecret: string };

const isFilled = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

type Context = Pick<ExtensionHostContext, "capabilities">;

export function configuration(ctx: Context): HostConnectorConfigService {
  const provider = ctx.capabilities.resolveProviders("@cinatra-ai/host:connector-config")[0];
  if (!provider) {
    throw new Error("The host service for the connector configuration is not registered.");
  }
  return provider.impl as HostConnectorConfigService;
}

// Partial values are useful for displaying the form and identifying a stale ID.
export function readSettings(ctx: Context) {
  const row = configuration(ctx).read<Record<string, unknown> | null>(SETTINGS_KEY, null);
  return {
    clientId: isFilled(row?.clientId) ? row.clientId : undefined,
    clientSecret: isFilled(row?.clientSecret) ? row.clientSecret : undefined,
    redirectUri: isFilled(row?.redirectUri) ? row.redirectUri : undefined,
  };
}

/**
 * The stored client, or null when the id or the secret is missing, blank or not
 * text. Throws when the row cannot be read. The host looks the row up on every
 * call; nothing is kept here.
 */
export function readStoredClient(ctx: Context, settings = readSettings(ctx)): StoredClient | null {
  const { clientId, clientSecret } = settings;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}
