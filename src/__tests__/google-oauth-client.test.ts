import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyNangoSyncFailure,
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

function axiosError(status: number): Error {
  const err = new Error(`Request failed with status code ${status}`);
  (err as Error & { response?: { status: number } }).response = { status };
  return err;
}

function socketError(code: string): Error {
  const err = new Error("connect ECONNREFUSED 127.0.0.1:3003");
  (err as Error & { code?: string }).code = code;
  return err;
}

type NangoStubOptions = {
  ensureRejectsWith?: unknown;
  ensureResolvesWith?: unknown;
  integrationCredentials?: { clientId?: string; clientSecret?: string } | null | "mirror";
  savedConnection?: { email: string; displayName?: string } | null;
  /** A person's own connection: only a read that does not ask for the installation-wide one gets it. */
  ownConnection?: { email: string };
  ensureImpl?: (input: {
    credentials?: { client_id?: string; client_secret?: string };
  }) => Promise<unknown>;
};

function installNangoStub(options: NangoStubOptions = {}) {
  const ensureCalls: { credentials?: { client_id?: string; client_secret?: string } }[] = [];
  let mirrored: { clientId?: string; clientSecret?: string } | null = null;
  const service = {
    isNangoConfigured: () => true,
    getNangoStatus: () => ({ status: "connected", detail: "" }),
    getNangoSettings: () => ({ secretKey: "not-a-real-key" }),
    providerConfigKeys: { googleOAuth: "cinatra-google-oauth" },
    getNangoOAuthCallbackUrl: () => "https://api.nango.dev/oauth/callback",
    getNangoOAuth2IntegrationCredentials: async () =>
      options.integrationCredentials === "mirror"
        ? mirrored
        : (options.integrationCredentials ?? null),
    getPrimarySavedNangoConnection: (_key?: string, read?: { scope?: string }) =>
      (read?.scope === "app" ? null : options.ownConnection) ?? options.savedConnection ?? null,
    ensureNangoIntegration: async (input: {
      credentials?: { client_id?: string; client_secret?: string };
    }) => {
      ensureCalls.push(input);
      if (options.ensureImpl) return options.ensureImpl(input);
      if (options.ensureRejectsWith !== undefined) throw options.ensureRejectsWith;
      mirrored = {
        clientId: input.credentials?.client_id,
        clientSecret: input.credentials?.client_secret,
      };
      return "ensureResolvesWith" in options ? options.ensureResolvesWith : "cinatra-google-oauth";
    },
  };
  nango = service;
  return { ensureCalls, service };
}

/** A healthy Nango: it stores what the save mirrors and reads it back. */
function installHealthyNango(options: NangoStubOptions = {}) {
  return installNangoStub({ integrationCredentials: "mirror", ...options });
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

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  configRows.clear();
  nango = undefined;
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("classifyNangoSyncFailure", () => {
  it("reads a rejected secret key off a 401 and a 403", () => {
    expect(classifyNangoSyncFailure(axiosError(401))).toBe("secret-key-rejected");
    expect(classifyNangoSyncFailure(axiosError(403))).toBe("secret-key-rejected");
  });

  it("separates an unreachable server from a rejected request and a server error", () => {
    expect(classifyNangoSyncFailure(socketError("ECONNREFUSED"))).toBe("unreachable");
    expect(classifyNangoSyncFailure(axiosError(400))).toBe("request-rejected");
    expect(classifyNangoSyncFailure(axiosError(503))).toBe("service-unavailable");
  });

  it("falls back to `unknown` rather than mis-attributing an unrecognized error", () => {
    expect(classifyNangoSyncFailure(new Error("something else entirely"))).toBe("unknown");
    expect(classifyNangoSyncFailure(undefined)).toBe("unknown");
  });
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
  it("treats a null row like an empty row with or without service credentials", async () => {
    const credentials = { clientId: "service-id", clientSecret: "service-secret" };
    for (const integrationCredentials of [null, credentials]) {
      installNangoStub({ integrationCredentials });
      configRows.set("google_oauth", {});
      const expected = await client.getSettings();
      configRows.set("google_oauth", null);
      expect(await client.getSettings()).toStrictEqual(expected);
    }
  });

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

describe("client.saveSettings ordering", () => {
  it("persists the client id and secret even when the Nango mirror 401s", async () => {
    installNangoStub({ ensureRejectsWith: axiosError(401) });

    await expect(
      client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" }),
    ).resolves.toMatchObject({ clientId: "typed-id", clientSecret: "typed-secret" });

    const row = storedRow();
    expect(row.clientId).toBe("typed-id");
    expect(row.clientSecret).toBe("typed-secret");
  });

  it("records the classified cause — and never provider-echoed text — on the row", async () => {
    installNangoStub({ ensureRejectsWith: axiosError(401) });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    expect(syncMarker()).toMatchObject({ status: "failed", code: "secret-key-rejected" });
    expect(JSON.stringify([storedRow(), syncMarker()])).not.toContain("Request failed with status code");
    expect(storedRow()).not.toHaveProperty("nangoSync");
  });

  it("still attempts the mirror, and clears the marker once it succeeds", async () => {
    installNangoStub({ ensureRejectsWith: axiosError(401) });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });
    expect(syncMarker()).not.toBeNull();

    const { ensureCalls } = installHealthyNango();
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    expect(ensureCalls).toHaveLength(1);
    expect(syncMarker()).toBeNull();
    expect(storedRow().clientId).toBe("typed-id");
  });

  it("never logs provider-echoed text — only the classified code and the status", async () => {
    const error = new Error("secret key sk-live-abc123 was rejected");
    error.name = "Rejected sk-live-name456";
    installNangoStub({ ensureRejectsWith: error });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    const logged = warnSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("code=unknown");
    expect(logged).not.toContain("sk-live-abc123");
    expect(logged).not.toContain("was rejected");
    expect(logged).not.toContain("sk-live-name456");
  });

  it("never resurrects older credentials when a concurrent save already won", async () => {
    let releaseA: () => void = () => {};
    const stalled = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let call = 0;
    installNangoStub({
      integrationCredentials: null,
      ensureImpl: async () => {
        call += 1;
        if (call === 1) {
          await stalled;
          throw axiosError(401);
        }
        return "cinatra-google-oauth";
      },
    });

    const saveA = client.saveSettings({ clientId: "id-A", clientSecret: "secret-A" });
    await client.saveSettings({ clientId: "id-B", clientSecret: "secret-B" });
    expect(storedRow().clientId).toBe("id-B");
    const newerMarker = syncMarker();
    expect(newerMarker?.code).toBe("mirror-not-confirmed");

    releaseA();
    await saveA;

    expect(storedRow().clientId).toBe("id-B");
    expect(storedRow().clientSecret).toBe("secret-B");
    expect(syncMarker()).toBe(newerMarker);
  });
});

describe("overlapping saves cannot finalize each other's mirror outcome", () => {
  it("an older save's late SUCCESS does not clear a newer save's failure marker", async () => {
    let releaseA: () => void = () => {};
    const stalled = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let call = 0;
    installNangoStub({
      integrationCredentials: { clientId: "id-A", clientSecret: "secret-A" },
      ensureImpl: async () => {
        call += 1;
        if (call === 1) {
          await stalled;
          return "cinatra-google-oauth"; // A mirrors successfully, but LATE.
        }
        throw axiosError(401); // B fails.
      },
    });

    const saveA = client.saveSettings({ clientId: "id-A", clientSecret: "secret-A" });
    await client.saveSettings({ clientId: "id-B", clientSecret: "secret-B" });
    expect(syncMarker()?.code).toBe("secret-key-rejected");

    releaseA();
    await saveA;

    expect(syncMarker()?.code).toBe("secret-key-rejected");
    expect((await client.getStatus()).status).toBe("incomplete");
    expect((await client.getSettings()).clientId).toBe("id-B");
  });
});

describe("retrying after a failed mirror (the recourse copy says 'save again')", () => {
  it("keeps the rotation when the operator re-saves with the secret left blank", async () => {
    installNangoStub({
      ensureRejectsWith: axiosError(401),
      integrationCredentials: { clientId: "previous-id", clientSecret: "previous-secret" },
    });
    await client.saveSettings({ clientId: "rotated-id", clientSecret: "rotated-secret" });
    expect(storedRow()).toMatchObject({ clientId: "rotated-id", clientSecret: "rotated-secret" });

    const shown = await client.getSettings();
    expect(shown.clientId).toBe("rotated-id");

    await client.saveSettings({ clientId: shown.clientId, clientSecret: undefined });

    expect(storedRow().clientId).toBe("rotated-id");
    expect(storedRow().clientSecret).toBe("rotated-secret");
  });

  it("clears the marker and reports connected once the retry mirrors cleanly", async () => {
    installNangoStub({
      ensureRejectsWith: axiosError(401),
      integrationCredentials: { clientId: "previous-id", clientSecret: "previous-secret" },
    });
    await client.saveSettings({ clientId: "rotated-id", clientSecret: "rotated-secret" });

    installHealthyNango();
    await client.saveSettings({ clientId: undefined, clientSecret: undefined });

    expect(syncMarker()).toBeNull();
    expect(storedRow().clientId).toBe("rotated-id");
    expect((await client.getStatus()).status).toBe("connected");
  });
});

describe("what counts as a completed mirror (the gateway swallows rejections)", () => {
  it("flags `service-not-configured` when the gateway makes no call at all", async () => {
    installNangoStub({ ensureResolvesWith: null });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    expect(syncMarker()?.code).toBe("service-not-configured");
    expect((await client.getStatus()).detail).toContain("NANGO_SECRET_KEY");
  });

  it("flags `mirror-not-confirmed` when the gateway resolves but Nango holds nothing", async () => {
    installNangoStub({ integrationCredentials: null });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    expect(syncMarker()?.code).toBe("mirror-not-confirmed");
    expect((await client.getStatus()).status).toBe("incomplete");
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
    installNangoStub({ ensureRejectsWith: axiosError(401) });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    const status = await client.getStatus();
    expect(status.status).toBe("incomplete");
    expect(status.detail).toContain("NANGO_SECRET_KEY");
  });

  it("self-heals to `connected` once Nango actually holds the client", async () => {
    installNangoStub({ ensureRejectsWith: axiosError(401) });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    installNangoStub({
      integrationCredentials: { clientId: "typed-id", clientSecret: "typed-secret" },
    });

    const status = await client.getStatus();
    expect(status.status).toBe("connected");
    expect(syncMarker()).not.toBeNull();
  });

  it("keeps reporting degraded when a client ROTATION failed to mirror", async () => {
    installNangoStub({
      ensureRejectsWith: axiosError(401),
      integrationCredentials: { clientId: "previous-id", clientSecret: "previous-secret" },
    });
    await client.saveSettings({ clientId: "rotated-id", clientSecret: "rotated-secret" });

    expect(storedRow().clientId).toBe("rotated-id");
    expect((await client.getStatus()).status).toBe("incomplete");
  });

  it("keeps reporting degraded when only the SECRET was rotated", async () => {
    installNangoStub({
      ensureRejectsWith: axiosError(401),
      integrationCredentials: { clientId: "same-id", clientSecret: "previous-secret" },
    });
    await client.saveSettings({ clientId: "same-id", clientSecret: "rotated-secret" });

    expect((await client.getStatus()).status).toBe("incomplete");
  });

  it("does not hide a failed rotation behind an existing connected account", async () => {
    installNangoStub({
      ensureRejectsWith: axiosError(401),
      integrationCredentials: { clientId: "previous-id", clientSecret: "previous-secret" },
      savedConnection: { email: "ops@example.com", displayName: "Ops" },
    });
    await client.saveSettings({ clientId: "rotated-id", clientSecret: "rotated-secret" });

    const status = await client.getStatus();
    expect(status.status).toBe("incomplete");
    expect(status.accountEmail).toBe("ops@example.com");
    expect(status.detail).toContain("not in effect yet");
  });

  it("reports `connected` for a clean save (no regression on the happy path)", async () => {
    installHealthyNango();
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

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
    installHealthyNango({ savedConnection: { email: "ops@example.com", displayName: "Ops" } });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    const status = await client.getStatus();
    expect(status.status).toBe("connected");
    expect(status.accountEmail).toBe("ops@example.com");
  });
});

describe("resolving and saving Google OAuth settings", () => {
  const pair = { clientId: "id", clientSecret: "secret" };
  const redirectUri = "https://example.com/callback";

  it.each([
    [" new-id ", " ", "new-id", "secret"],
    [" ", " new-secret ", "id", "new-secret"],
    [" ", "", "id", "secret"],
  ])("merges ID '%s' and secret '%s' before writing and copying again", async (
    clientId, clientSecret, expectedId, expectedSecret,
  ) => {
    const { ensureCalls } = installHealthyNango();
    await client.saveSettings({ ...pair, redirectUri: ` ${redirectUri} ` });
    const first = storedRow();
    expect(first.redirectUri).toBe(redirectUri);
    await client.saveSettings({ clientId, clientSecret, redirectUri: " " });
    expect(storedRow()).not.toBe(first);
    expect(storedRow()).toEqual({ clientId: expectedId, clientSecret: expectedSecret, redirectUri });
    expect(ensureCalls).toHaveLength(2);
    expect(ensureCalls[1].credentials).toMatchObject({
      client_id: expectedId, client_secret: expectedSecret,
    });
  });

  it("writes the callback alone on a blank first save and skips the copy", async () => {
    const { ensureCalls } = installHealthyNango();
    await client.saveSettings({ clientId: "", clientSecret: " " });
    expect(storedRow()).toStrictEqual({
      clientId: undefined, clientSecret: undefined, redirectUri: "https://api.nango.dev/oauth/callback",
    });
    expect(ensureCalls).toHaveLength(0);
  });

  it("shows and merges a client held only by the service", async () => {
    const { ensureCalls } = installNangoStub({ integrationCredentials: pair });
    expect(await client.getSettings()).toMatchObject(pair);
    expect((await client.getStatus()).status).toBe("connected");
    expect(configRows.size).toBe(0);
    await client.saveSettings({ clientId: "new", clientSecret: "" });
    expect(storedRow()).toMatchObject({ clientId: "new", clientSecret: "secret" });
    expect(ensureCalls[0].credentials).toMatchObject({ client_id: "new", client_secret: "secret" });
  });

  it("requires a callback before writing, but classifies a missing service during the copy", async () => {
    await expect(client.saveSettings(pair)).rejects.toThrow("nango-system");
    expect(configRows.size).toBe(0);
    await client.saveSettings({ ...pair, redirectUri });
    expect(storedRow()).toEqual({ ...pair, redirectUri });
    expect(syncMarker()).toEqual({ status: "failed", code: "unknown", at: expect.any(String) });
  });

  it("propagates a failed initial service read before any write or copy", async () => {
    const { service, ensureCalls } = installHealthyNango();
    const error = socketError("ECONNREFUSED");
    vi.spyOn(service, "getNangoOAuth2IntegrationCredentials").mockRejectedValue(error);
    await expect(client.getSettings()).rejects.toBe(error);
    await expect(client.getStatus()).rejects.toBe(error);
    await expect(client.saveSettings(pair)).rejects.toBe(error);
    expect(configRows.size).toBe(0);
    expect(ensureCalls).toHaveLength(0);
  });

  it("writes before copying and classifies a failed read-back without retrying", async () => {
    const { service } = installHealthyNango();
    const read = vi.spyOn(service, "getNangoOAuth2IntegrationCredentials")
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(axiosError(503));
    const write = vi.spyOn(config, "write");
    const copy = vi.spyOn(service, "ensureNangoIntegration");
    await client.saveSettings(pair);
    expect(write.mock.calls[0]).toEqual(["google_oauth", expect.objectContaining(pair)]);
    expect(write.mock.invocationCallOrder[0]).toBeLessThan(copy.mock.invocationCallOrder[0]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(syncMarker()?.code).toBe("service-unavailable");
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
