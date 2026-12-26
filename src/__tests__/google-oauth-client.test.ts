import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGoogleOAuthClient,
  describeNangoSyncFailure,
  type GoogleOAuthStoredSettings,
} from "../lib/google-oauth-client";

const configRows = new Map<string, unknown>();
const config = {
  read: (id: string, fallback: unknown) => configRows.has(id) ? configRows.get(id) : fallback,
  write: (id: string, value: unknown) => { configRows.set(id, value); },
  delete: (id: string) => { configRows.delete(id); },
};
let nango: unknown;
const ctx = {
  capabilities: {
    resolveProviders(id: string) {
      if (id === "@cinatra-ai/host:connector-config") return [{ impl: config }];
      if (id === "nango-system" && nango) return [{ impl: nango }];
      return [];
    },
  },
} as unknown as ExtensionHostContext;
const client = createGoogleOAuthClient(ctx);

function socketError(code: string): Error {
  const err = new Error("connect ECONNREFUSED 127.0.0.1:3003");
  (err as Error & { code?: string }).code = code;
  return err;
}

type NangoStubOptions = {
  integrationCredentials?: { clientId?: string; clientSecret?: string } | null;
  savedConnection?: { email: string; displayName?: string } | null;
  /** A person's own connection: only a read that does not ask for the installation-wide one gets it. */
  ownConnection?: { email: string };
};

function installNangoStub(options: NangoStubOptions = {}) {
  const service = {
    isNangoConfigured: () => true,
    getNangoStatus: () => ({ status: "connected", detail: "" }),
    getNangoSettings: () => ({ secretKey: "not-a-real-key" }),
    providerConfigKeys: { googleOAuth: "cinatra-google-oauth" },
    getNangoOAuthCallbackUrl: () => "https://api.nango.dev/oauth/callback",
    getNangoOAuth2IntegrationCredentials: async () => options.integrationCredentials ?? null,
    getPrimarySavedNangoConnection: (_key?: string, read?: { scope?: string }) =>
      (read?.scope === "app" ? null : options.ownConnection) ?? options.savedConnection ?? null,
  };
  nango = service;
  return { service };
}

function failedMirror(clientId: string, clientSecret: string, code = "secret-key-rejected") {
  configRows.set("google_oauth", {
    clientId, clientSecret, redirectUri: "https://api.nango.dev/oauth/callback",
  });
  configRows.set("google_oauth_nango_sync", { status: "failed", code, at: new Date().toISOString() });
}

function storedRow(): GoogleOAuthStoredSettings {
  return (configRows.get("google_oauth") ?? {}) as GoogleOAuthStoredSettings;
}

/** The sync marker lives in its OWN row so the failure path never touches credentials. */
function syncMarker(): { status?: string; code?: string } | null {
  return (configRows.get("google_oauth_nango_sync") ?? null) as { status?: string; code?: string } | null;
}

afterEach(() => { vi.restoreAllMocks(); });

beforeEach(() => {
  configRows.clear();
  nango = undefined;
});

describe("describeNangoSyncFailure", () => {
  it("names the secret key AND the recourse in the operator copy for a 401", () => {
    const copy = describeNangoSyncFailure("secret-key-rejected");
    expect(copy).toContain("NANGO_SECRET_KEY");
    expect(copy).toContain("UUID v4");
    expect(copy).toContain("saved on this instance");
  });

  it("leads the 401 copy with the value mismatch and its recourse", () => {
    const copy = describeNangoSyncFailure("secret-key-rejected");
    expect(copy).toContain("does not match your Nango environment's secret key");
    expect(copy).toContain("If you reset Nango, re-copy the environment's secret key into NANGO_SECRET_KEY");
  });

  it("demotes the UUID-v4 format to a parenthetical secondary branch", () => {
    const copy = describeNangoSyncFailure("secret-key-rejected");
    expect(copy.indexOf("does not match")).toBeLessThan(copy.indexOf("UUID v4"));
    expect(copy).toContain("(The bundled local Nango also requires a UUID v4");
    expect(copy).toContain("only matters if the value is malformed");
  });
});

describe("client.getSettings", () => {
  it("keeps the rotation when the mirror failed", async () => {
    installNangoStub({
      integrationCredentials: { clientId: "previous-id", clientSecret: "previous-secret" },
    });
    failedMirror("rotated-id", "rotated-secret");

    const shown = await client.getSettings();
    expect(shown.clientId).toBe("rotated-id");
    expect(shown.clientSecret).toBe("rotated-secret");
  });
});

describe("client.getStatus degraded reporting", () => {
  it("reports `service-not-configured` when the gateway made no call at all", async () => {
    installNangoStub();
    failedMirror("typed-id", "typed-secret", "service-not-configured");
    expect((await client.getStatus()).detail).toContain("NANGO_SECRET_KEY");
  });

  it("reports `incomplete` for `mirror-not-confirmed` when Nango holds nothing", async () => {
    installNangoStub({ integrationCredentials: null });
    failedMirror("typed-id", "typed-secret", "mirror-not-confirmed");
    expect((await client.getStatus()).status).toBe("incomplete");
  });

  it("reports `incomplete` with the cause and the recourse after a failed mirror", async () => {
    installNangoStub();
    failedMirror("typed-id", "typed-secret");

    const status = await client.getStatus();
    expect(status.status).toBe("incomplete");
    expect(status.detail).toContain("NANGO_SECRET_KEY");
  });

  it("self-heals to `connected` once Nango actually holds the client", async () => {
    failedMirror("typed-id", "typed-secret");

    installNangoStub({
      integrationCredentials: { clientId: "typed-id", clientSecret: "typed-secret" },
    });

    const status = await client.getStatus();
    expect(status.status).toBe("connected");
    expect(syncMarker()).not.toBeNull();
  });

  it("keeps reporting degraded when a client ROTATION failed to mirror", async () => {
    installNangoStub({
      integrationCredentials: { clientId: "previous-id", clientSecret: "previous-secret" },
    });
    failedMirror("rotated-id", "rotated-secret");

    expect(storedRow().clientId).toBe("rotated-id");
    expect((await client.getStatus()).status).toBe("incomplete");
  });

  it("keeps reporting degraded when only the SECRET was rotated", async () => {
    installNangoStub({
      integrationCredentials: { clientId: "same-id", clientSecret: "previous-secret" },
    });
    failedMirror("same-id", "rotated-secret");

    expect((await client.getStatus()).status).toBe("incomplete");
  });

  it("does not hide a failed rotation behind an existing connected account", async () => {
    installNangoStub({
      integrationCredentials: { clientId: "previous-id", clientSecret: "previous-secret" },
      savedConnection: { email: "ops@example.com", displayName: "Ops" },
    });
    failedMirror("rotated-id", "rotated-secret");

    const status = await client.getStatus();
    expect(status.status).toBe("incomplete");
    expect(status.accountEmail).toBe("ops@example.com");
    expect(status.detail).toContain("not in effect yet");
  });

  it("reports `connected` for a clean save (no regression on the happy path)", async () => {
    const pair = { clientId: "typed-id", clientSecret: "typed-secret" };
    installNangoStub({ integrationCredentials: pair });
    configRows.set("google_oauth", { ...pair, redirectUri: "https://api.nango.dev/oauth/callback" });

    const status = await client.getStatus();
    expect(status.status).toBe("connected");
    expect(status.detail).toBe("Google OAuth is configured for Cinatra.");
  });

  // red-first-pin: does not report a person's own connection as the connected account
  it("does not report a person's own connection as the connected account", async () => {
    installNangoStub({
      integrationCredentials: { clientId: "typed-id", clientSecret: "typed-secret" },
      ownConnection: { email: "person@example.test" },
    });

    const status = await client.getStatus();
    expect(status.accountEmail).toBeUndefined();
    expect(status.detail).toBe("Google OAuth is configured for Cinatra.");
  });

  it("still reports a connected account normally when nothing failed", async () => {
    const pair = { clientId: "typed-id", clientSecret: "typed-secret" };
    installNangoStub({
      integrationCredentials: pair,
      savedConnection: { email: "ops@example.com", displayName: "Ops" },
    });
    configRows.set("google_oauth", { ...pair, redirectUri: "https://api.nango.dev/oauth/callback" });

    const status = await client.getStatus();
    expect(status.status).toBe("connected");
    expect(status.accountEmail).toBe("ops@example.com");
  });
});

describe("resolving Google OAuth settings", () => {
  const pair = { clientId: "id", clientSecret: "secret" };
  const redirectUri = "https://example.com/callback";

  it("shows a client held only by the service", async () => {
    installNangoStub({ integrationCredentials: pair });
    expect(await client.getSettings()).toMatchObject(pair);
    expect((await client.getStatus()).status).toBe("connected");
    expect(configRows.size).toBe(0);
  });

  it("uses service credentials when the marker has any status other than failed", async () => {
    installNangoStub({ integrationCredentials: pair });
    configRows.set("google_oauth", { clientId: "old", clientSecret: "old", redirectUri });
    configRows.set("google_oauth_nango_sync", { status: "other" });
    expect(await client.getSettings()).toEqual({ ...pair, redirectUri });
    expect((await client.getStatus()).status).toBe("connected");
  });

  it("passes through stored values without filtering them", async () => {
    installNangoStub();
    const row = { clientId: " ", clientSecret: 7, redirectUri: "" };
    configRows.set("google_oauth", row);
    expect(await client.getSettings()).toEqual(row);
  });

  it("reads local settings without Nango but requires it for account status and the callback", async () => {
    configRows.set("google_oauth", { ...pair, redirectUri });
    expect(await client.getSettings()).toEqual({ ...pair, redirectUri });
    await expect(client.getStatus()).rejects.toThrow("nango-system");
    expect(client.getOAuthCallbackUrl).toThrow("nango-system");
  });

  it("propagates a failed initial service read", async () => {
    const { service } = installNangoStub();
    const error = socketError("ECONNREFUSED");
    vi.spyOn(service, "getNangoOAuth2IntegrationCredentials").mockRejectedValue(error);
    await expect(client.getSettings()).rejects.toBe(error);
    await expect(client.getStatus()).rejects.toBe(error);
    expect(configRows.size).toBe(0);
  });
});
