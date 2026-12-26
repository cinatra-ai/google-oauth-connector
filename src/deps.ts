import type { createGoogleOAuthClient } from "./lib/google-oauth-client";

// The server action and setup page can be bundled separately from register().
type Client = ReturnType<typeof createGoogleOAuthClient>;
const key = Symbol.for("@cinatra-ai/google-oauth-connector:deps/v1");
const holder = globalThis as typeof globalThis & { [key]?: Client };

export function registerGoogleOAuthConnector(client: Client) {
  holder[key] = client;
}

export function getGoogleOAuthDeps(): Client {
  const client = holder[key];
  if (!client) throw new Error("The Google OAuth connector is not active.");
  return client;
}
