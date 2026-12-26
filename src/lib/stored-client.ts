// The settings key and host configuration service used by the Google OAuth client.

import type { ExtensionHostContext, HostConnectorConfigService } from "@cinatra-ai/sdk-extensions";

export const SETTINGS_KEY = "google_oauth";

type Context = Pick<ExtensionHostContext, "capabilities">;

export function configuration(ctx: Context): HostConnectorConfigService {
  const provider = ctx.capabilities.resolveProviders("@cinatra-ai/host:connector-config")[0];
  if (!provider) {
    throw new Error("The host service for the connector configuration is not registered.");
  }
  return provider.impl as HostConnectorConfigService;
}
