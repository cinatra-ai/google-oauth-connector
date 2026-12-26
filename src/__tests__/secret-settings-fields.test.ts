import { readFileSync } from "node:fs";
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";
import { describe, expect, it, vi } from "vitest";
import { createGoogleOAuthClient } from "../lib/google-oauth-client";

const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const secretFields: Record<string, string[]> | undefined = manifest.cinatra.secretSettingsFields;

describe("Google OAuth secret settings", () => {
  // red-first-expect: The manifest must declare the Google OAuth client secret
  it("declares only clientSecret on google_oauth", () => {
    expect(secretFields, "The manifest must declare the Google OAuth client secret").toEqual({
      google_oauth: ["clientSecret"],
    });
  });

  // red-first-expect: The saved client secret must match a manifest declaration
  it("saves the client secret under a declared settings ID and field", async () => {
    const credentials = { clientId: "dummy-id", clientSecret: "dummy-secret" };
    const rows = new Map<string, Record<string, unknown>>();
    const config = {
      read: (id: string, fallback: unknown) => rows.get(id) ?? fallback,
      write: (id: string, value: Record<string, unknown>) => { rows.set(id, value); },
      delete: (id: string) => { rows.delete(id); },
    };
    const nango = {
      isNangoConfigured: () => true,
      getNangoStatus: vi.fn(),
      getNangoSettings: vi.fn(),
      providerConfigKeys: { googleOAuth: "dummy-google" },
      getNangoOAuthCallbackUrl: () => "https://example.test/callback",
      getNangoOAuth2IntegrationCredentials: vi.fn().mockResolvedValueOnce(null).mockResolvedValue(credentials),
      ensureNangoIntegration: async () => "dummy-google",
    };
    const ctx = {
      capabilities: {
        resolveProviders(id: string) {
          if (id === "@cinatra-ai/host:connector-config") return [{ impl: config }];
          if (id === "nango-system") return [{ impl: nango }];
          return [];
        },
      },
    } as unknown as ExtensionHostContext;

    await createGoogleOAuthClient(ctx).saveSettings(credentials);

    const declared = Object.entries(secretFields ?? {}).some(([id, fields]) =>
      fields.some((field) => rows.get(id)?.[field] === credentials.clientSecret),
    );
    expect(declared, "The saved client secret must match a manifest declaration").toBe(true);
  });
});
