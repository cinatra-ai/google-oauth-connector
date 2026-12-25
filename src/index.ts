// The descriptor of the Google OAuth connector. The connection itself (stored
// client, status, tokens) is in `./lib/google-oauth-client`; `./register` creates
// it and registers what the application and the other Google connectors read.

import type { HostRequiredPackageDefinition } from "@cinatra-ai/sdk-extensions";

export const googleOAuthConnectorPackage: HostRequiredPackageDefinition = {
  packageId: "@cinatra-ai/google-oauth-connector",
  name: "Google OAuth",
  slug: "connector-google-oauth",
  description:
    "The Google OAuth client of the workspace, for sign-in with Google and for the connections of the other Google connectors.",
  settingsHref: "/connectors/cinatra-ai/google-oauth-connector/setup",
};
