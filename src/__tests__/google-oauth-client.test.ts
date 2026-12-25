// The stored Google OAuth client and its copy in the connection service.
//
// What is pinned: a save stores the values first, so a connection service that
// fails can never lose them; a failed copy is recorded as a classified code,
// never as text of the provider; the status names the cause and what to do; a
// marker left behind does no harm; a successful save removes it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  classifyNangoSyncFailure,
  createGoogleOAuthClient,
  describeNangoSyncFailure,
  type GoogleOAuthClient,
  type GoogleOAuthSettings,
} from "../lib/google-oauth-client";
import { createHost } from "./fixtures/host";
import { recordConsole } from "./fixtures/printed";

/** An axios-shaped rejection: the exact shape the Nango SDK throws. */
function axiosError(status: number): Error {
  const err = new Error(`Request failed with status code ${status}`);
  (err as Error & { response?: { status: number } }).response = { status };
  return err;
}

/** A socket-level failure: the Nango server was never reached. */
function socketError(code: string): Error {
  const err = new Error("connect ECONNREFUSED 127.0.0.1:3003");
  (err as Error & { code?: string }).code = code;
  return err;
}

type NangoStubOptions = {
  /** Thrown by `ensureNangoIntegration` — the mirror leg of the save. */
  ensureRejectsWith?: unknown;
  /** `ensureNangoIntegration`'s resolved value (`null` = Nango unconfigured). */
  ensureResolvesWith?: unknown;
  /**
   * What Nango reports it holds for the Google integration. `"mirror"` makes
   * the stub behave like a healthy Nango: whatever the save mirrors is what a
   * later read returns.
   */
  integrationCredentials?: { clientId?: string; clientSecret?: string } | null | "mirror";
  /** A pre-existing connected Google account. */
  savedConnection?: { email: string; displayName?: string } | null;
  /** Full control over the mirror leg (concurrency tests). */
  ensureImpl?: (input: {
    credentials?: { client_id?: string; client_secret?: string };
  }) => Promise<unknown>;
};

function installNangoStub(options: NangoStubOptions = {}) {
  const ensureCalls: { credentials?: { client_id?: string; client_secret?: string } }[] = [];
  let mirrored: { clientId?: string; clientSecret?: string } | null = null;
  host.provide("nango-system", {
    isNangoConfigured: () => true,
    getNangoStatus: () => ({ status: "connected", detail: "" }),
    getNangoSettings: () => ({ secretKey: "not-a-real-key" }),
    providerConfigKeys: { googleOAuth: "cinatra-google-oauth" },
    getNangoOAuthCallbackUrl: () => "https://api.nango.dev/oauth/callback",
    getNangoOAuth2IntegrationCredentials: async () =>
      options.integrationCredentials === "mirror"
        ? mirrored
        : (options.integrationCredentials ?? null),
    getPrimarySavedNangoConnection: (_key: string, scope?: { scope?: string }) =>
      scope?.scope === "app" ? (options.savedConnection ?? null) : null,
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
  });
  return { ensureCalls };
}

/** A healthy Nango: it stores what the save mirrors and reads it back. */
function installHealthyNango(options: NangoStubOptions = {}) {
  return installNangoStub({ integrationCredentials: "mirror", ...options });
}

function storedRow(): GoogleOAuthSettings {
  return (host.rows.get("google_oauth") ?? {}) as GoogleOAuthSettings;
}

/** The sync marker lives in its OWN row so the failure path never touches credentials. */
function syncMarker(): { status?: string; code?: string } | null {
  return (host.rows.get("google_oauth_nango_sync") ?? null) as { status?: string; code?: string } | null;
}

let host: ReturnType<typeof createHost>;
let client: GoogleOAuthClient;
let printed: () => string;

beforeEach(() => {
  host = createHost();
  client = createGoogleOAuthClient(host.ctx);
  printed = recordConsole();
});

afterEach(() => {
  vi.restoreAllMocks();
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

  it("names the secret key AND the recourse in the operator copy for a 401", () => {
    const copy = describeNangoSyncFailure("secret-key-rejected");
    expect(copy).toContain("NANGO_SECRET_KEY");
    expect(copy).toContain("UUID v4");
    // The reassurance is the point of the order: nothing was lost.
    expect(copy).toContain("saved on this instance");
  });

  // The common cause is a VALUE mismatch after a Nango reset, not
  // a malformed key: the reported key was itself a valid UUID v4. The copy must
  // LEAD with the mismatch and name the recourse, and keep the UUID-v4 format as
  // a parenthetical secondary branch. The previous ordering sent the operator to
  // check a shape that was already correct.
  it("leads the 401 copy with the value mismatch and its recourse", () => {
    const copy = describeNangoSyncFailure("secret-key-rejected");
    expect(copy).toContain("does not match your Nango environment's secret key");
    expect(copy).toContain("If you reset Nango, re-copy the environment's secret key into NANGO_SECRET_KEY");
  });

  it("demotes the UUID-v4 format to a parenthetical secondary branch", () => {
    const copy = describeNangoSyncFailure("secret-key-rejected");
    // The mismatch sentence comes FIRST; the format qualifier comes after it.
    expect(copy.indexOf("does not match")).toBeLessThan(copy.indexOf("UUID v4"));
    // …and the format branch is parenthesised and conditional, not an instruction.
    expect(copy).toContain("(The bundled local Nango also requires a UUID v4");
    expect(copy).toContain("only matters if the value is malformed");
  });
});

describe("saving stores the client before it copies it", () => {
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
    // The raw axios string must not be durable anywhere.
    expect(JSON.stringify([storedRow(), syncMarker()])).not.toContain("Request failed with status code");
    // The credential row itself is never touched by the failure path.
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
    // The nango gateway rewraps upstream rejections as a plain Error carrying
    // text lifted from the provider's HTTP response body. That text is
    // untrusted and must never reach the log.
    installNangoStub({ ensureRejectsWith: new Error("secret key sk-live-abc123 was rejected") });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    const logged = printed();
    expect(logged).toContain("code=unknown");
    expect(logged).not.toContain("sk-live-abc123");
    expect(logged).not.toContain("was rejected");
  });

  it("never resurrects older credentials when a concurrent save already won", async () => {
    // Double-submit: save A stalls in the mirror, save B lands completely, then
    // A fails. A's failure path must not put its own stale credentials back —
    // that would recreate the data-loss class. The marker living in its own row
    // is what makes this structurally impossible; this test guards that
    // property, so a future refactor cannot quietly fold it back in.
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

    releaseA();
    await saveA;

    expect(storedRow().clientId).toBe("id-B");
    expect(storedRow().clientSecret).toBe("secret-B");
  });
});

describe("overlapping saves cannot finalize each other's mirror outcome", () => {
  it("an older save's late SUCCESS does not clear a newer save's failure marker", async () => {
    // The inverse of the ordering above, and the nastier one: if save A's late
    // success cleared save B's marker, the instance would hold B's credentials,
    // Nango would hold A's, and NOTHING would record the divergence — so the
    // status would read connected and a later blank-secret save would quietly
    // restore A over B.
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

    // A no longer owns the credential row, so it must not speak for it.
    expect(syncMarker()?.code).toBe("secret-key-rejected");
    expect((await client.getStatus()).status).toBe("incomplete");
    // And the degraded read still shows B — Nango's stale copy of A must not win.
    expect((await client.getSettings()).clientId).toBe("id-B");
  });
});

describe("retrying after a failed mirror (the recourse copy says 'save again')", () => {
  it("keeps the rotation when the operator re-saves with the secret left blank", async () => {
    // The trap: the merge base and the re-rendered form
    // both read Nango-FIRST, and Nango still holds the PREVIOUS client after a
    // failed mirror. So following our own "save again" advice — with the
    // write-only secret field blank, exactly as the panel renders it — would
    // have re-merged the PREVIOUS secret and silently undone the rotation.
    installNangoStub({
      ensureRejectsWith: axiosError(401),
      integrationCredentials: { clientId: "previous-id", clientSecret: "previous-secret" },
    });
    await client.saveSettings({ clientId: "rotated-id", clientSecret: "rotated-secret" });
    expect(storedRow()).toMatchObject({ clientId: "rotated-id", clientSecret: "rotated-secret" });

    // The values the form would render on the degraded re-render.
    const shown = await client.getSettings();
    expect(shown.clientId).toBe("rotated-id");

    // The retry: client id as rendered, secret left blank ("leave blank to keep").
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
    // `ensureNangoIntegration` returns null WITHOUT calling Nango when the
    // instance has no connection service configured — the fresh-install case.
    installNangoStub({ ensureResolvesWith: null });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    expect(syncMarker()?.code).toBe("service-not-configured");
    expect((await client.getStatus()).detail).toContain("NANGO_SECRET_KEY");
  });

  it("flags `mirror-not-confirmed` when the gateway resolves but Nango holds nothing", async () => {
    // The gateway swallows "unique key already exists" / "invalid input" as
    // success, and skips its delete+recreate fallback when saved connections
    // exist. A resolved call is therefore not proof the mirror landed.
    installNangoStub({ integrationCredentials: null });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    expect(syncMarker()?.code).toBe("mirror-not-confirmed");
    expect((await client.getStatus()).status).toBe("incomplete");
  });
});

describe("the status after a failed copy", () => {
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

    // Same durable marker, but Nango now reports the integration.
    installNangoStub({
      integrationCredentials: { clientId: "typed-id", clientSecret: "typed-secret" },
    });

    const status = await client.getStatus();
    expect(status.status).toBe("connected");
    // A pure read: the stale marker is ignored, not rewritten.
    expect(syncMarker()).not.toBeNull();
  });

  it("keeps reporting degraded when a client ROTATION failed to mirror", async () => {
    // `settings.clientId` is Nango-FIRST, so
    // comparing it against the Nango credentials compares Nango to itself and
    // always agrees. Nango still holds the PREVIOUS client here, so the saved
    // client is genuinely not in effect and the status must say so.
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
    // An install that already has a connected Google account is the case most
    // likely to hit this path; the saved-connection arm must not short-circuit
    // the degraded report.
    installNangoStub({
      ensureRejectsWith: axiosError(401),
      integrationCredentials: { clientId: "previous-id", clientSecret: "previous-secret" },
      savedConnection: { email: "ops@example.com", displayName: "Ops" },
    });
    await client.saveSettings({ clientId: "rotated-id", clientSecret: "rotated-secret" });

    const status = await client.getStatus();
    expect(status.status).toBe("incomplete");
    // The connected account is still reported — it keeps working.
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

  it("still reports a connected account normally when nothing failed", async () => {
    installHealthyNango({ savedConnection: { email: "ops@example.com", displayName: "Ops" } });
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    const status = await client.getStatus();
    expect(status.status).toBe("connected");
    expect(status.accountEmail).toBe("ops@example.com");
  });
});

describe("without an active connection service", () => {
  // Breaks when a missing service throws instead of leaving the stored row.
  it("reads the stored client", async () => {
    const stored = { clientId: "db-id", clientSecret: "db-secret", redirectUri: "https://example.test/cb" };
    host.rows.set("google_oauth", stored);

    expect(await client.getSettings()).toEqual(stored);
  });

  it("has no client when nothing is stored", async () => {
    expect(await client.getSettings()).toEqual({});
  });

  it("still saves, and records that the copy is missing", async () => {
    await client.saveSettings({ clientId: "typed-id", clientSecret: "typed-secret" });

    expect(storedRow()).toMatchObject({ clientId: "typed-id", clientSecret: "typed-secret" });
    expect(syncMarker()?.code).toBe("service-not-configured");
  });
});

describe("the client of the connection service", () => {
  it("wins over the stored one, and its callback address fills a missing one", async () => {
    host.rows.set("google_oauth", { clientId: "db-id", clientSecret: "db-secret" });
    installNangoStub({ integrationCredentials: { clientId: "nango-id", clientSecret: "nango-secret" } });

    expect(await client.getSettings()).toEqual({
      clientId: "nango-id",
      clientSecret: "nango-secret",
      redirectUri: "https://api.nango.dev/oauth/callback",
    });
  });
});
