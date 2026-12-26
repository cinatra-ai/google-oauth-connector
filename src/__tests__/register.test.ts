// What the server entry registers, driven through `register(ctx)` with a host in
// memory.

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionHostContext, SignInClientProvider } from "@cinatra-ai/sdk-extensions";
import { getGoogleOAuthDeps } from "../deps";

const PACKAGE_NAME = "@cinatra-ai/google-oauth-connector";
const CLIENT = { clientId: "ID_SENTINEL", clientSecret: "SECRET_SENTINEL" };

const SERVICE_CLIENT = { clientId: "service-id", clientSecret: "service-secret" };
const GOOGLE_OAUTH = "@cinatra-ai/host:google-oauth";

let row: unknown;
let syncMarker: unknown;
let readFails: boolean;
let failingCapability: string | undefined;
let lookups: string[];
let providers: Map<string, { packageName: string; impl: unknown }>;
let ctx: ExtensionHostContext;

beforeEach(() => {
  row = undefined;
  syncMarker = undefined;
  readFails = false;
  failingCapability = undefined;
  lookups = [];
  const config = {
    read: (id: string, fallback: unknown) => {
      if (readFails) throw new Error("SECRET_SENTINEL");
      if (id === "google_oauth_nango_sync") return syncMarker ?? fallback;
      return id === "google_oauth" && row !== undefined ? row : fallback;
    },
  };
  providers = new Map([["@cinatra-ai/host:connector-config", { packageName: "@cinatra-ai/host", impl: config }]]);
  ctx = {
    capabilities: {
      resolveProviders: (id: string) => {
        lookups.push(id);
        return [providers.get(id)].filter(Boolean);
      },
      registerProvider: (id: string, provider: { packageName: string; impl: unknown }) => {
        if (id === failingCapability) throw new Error("registration failed");
        providers.set(id, provider);
      },
    },
  } as unknown as ExtensionHostContext;
});

/** Loaded here, so that each test fails by an assertion while the entry is missing. */
async function activate() {
  const entry = await import("../register").catch((error: unknown) => String(error));
  expect(entry, "the server entry loads").toBeTypeOf("object");
  (entry as typeof import("../register")).register(ctx);
  const registered = (id: string) => {
    expect(providers.get(id)?.packageName).toBe(PACKAGE_NAME);
    return providers.get(id)?.impl;
  };
  return {
    signIn: registered("sign-in-client") as SignInClientProvider,
    presence: registered("connection-configuration-presence") as { readPresence(): Promise<unknown> },
  };
}

describe("the server entry", () => {
  it.each(["sign-in-client", "connection-configuration-presence"])(
    "stays inactive when registering %s fails", async (capability) => {
      vi.stubGlobal(Symbol.for("@cinatra-ai/google-oauth-connector:deps/v1"), undefined);
      try {
        failingCapability = capability;
        await expect(activate()).rejects.toThrow("registration failed");
        expect(getGoogleOAuthDeps).toThrow("not active");
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  // The setup page must keep serving the settings from the last successful activation.
  it("keeps the first client when a second registration fails", async () => {
    row = CLIENT;
    await activate();
    const first = getGoogleOAuthDeps();
    failingCapability = "connection-configuration-presence";
    await expect(activate()).rejects.toThrow("registration failed");
    expect(getGoogleOAuthDeps()).toBe(first);
    expect(await getGoogleOAuthDeps().getSettings()).toMatchObject(CLIENT);
  });

  // Breaks when activation reads a service that is registered later.
  it("looks nothing up while it registers", async () => {
    await activate();
    expect(lookups).toEqual([]);
  });

  it("is the one the manifest names, with the port it needs", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(manifest.exports[manifest.cinatra.serverEntry]).toBe("./src/register.ts");
    expect(manifest.cinatra.requestedHostPorts).toEqual(["capabilities"]);
  });
});

function installNango(readCredentials: () => Promise<Partial<typeof CLIENT> | null>) {
  providers.set("nango-system", {
    packageName: "nango",
    impl: {
      isNangoConfigured: () => true,
      getNangoStatus: () => ({ status: "connected", detail: "" }),
      getNangoSettings: () => ({ secretKey: "fake-key" }),
      providerConfigKeys: { googleOAuth: "cinatra-google-oauth" },
      getNangoOAuthCallbackUrl: () => "https://service.example.test/oauth/callback",
      getNangoOAuth2IntegrationCredentials: readCredentials,
    },
  });
}

describe("the sign-in client", () => {
  it("reads the connection service on every call and falls back when it has no client", async () => {
    row = { ...CLIENT, redirectUri: "https://service.example.test/oauth/callback" };
    let credentials: typeof CLIENT | null = SERVICE_CLIENT;
    installNango(async () => credentials);
    const { signIn } = await activate();

    expect(signIn.signInId).toBe("google");
    expect(await signIn.readClient()).toStrictEqual(SERVICE_CLIENT);
    credentials = null;
    expect(await signIn.readClient()).toStrictEqual(CLIENT);
  });

  // The four places a client can stand. The connection service is read first.
  it.each([
    ["only in the connection service", undefined, SERVICE_CLIENT, SERVICE_CLIENT],
    ["only stored", CLIENT, null, CLIENT],
    ["different in both", CLIENT, SERVICE_CLIENT, SERVICE_CLIENT],
    ["nowhere", undefined, null, null],
  ])("supplies the right client when it stands %s", async (_name, stored, service, expected) => {
    row = stored;
    let reads = 0;
    installNango(async () => {
      reads += 1;
      return service;
    });
    const { signIn } = await activate();

    expect(await signIn.readClient()).toStrictEqual(expected);
    expect(reads).toBe(1);
  });

  it.each([
    ["nothing stored", undefined],
    ["a null row", null],
    ["an empty row", {}],
    ["a missing secret", { clientId: CLIENT.clientId }],
    ["a missing ID", { clientSecret: CLIENT.clientSecret }],
    ["an empty ID", { ...CLIENT, clientId: "" }],
    ["a blank ID", { ...CLIENT, clientId: " \t" }],
    ["a blank secret", { ...CLIENT, clientSecret: " \n" }],
    ["a non-text ID", { ...CLIENT, clientId: 42 }],
    ["a non-text secret", { ...CLIENT, clientSecret: true }],
  ])("returns null with no service client and %s", async (_name, stored) => {
    row = stored;
    installNango(async () => null);
    const { signIn } = await activate();
    expect(await signIn.readClient()).toBeNull();
  });

  it("returns the service client when the stored row is null", async () => {
    row = null;
    installNango(async () => SERVICE_CLIENT);
    const { signIn } = await activate();
    expect(await signIn.readClient()).toStrictEqual(SERVICE_CLIENT);
  });

  const serviceId = { clientId: SERVICE_CLIENT.clientId };
  const serviceSecret = { clientSecret: SERVICE_CLIENT.clientSecret };
  const padded = { clientId: " stored-id ", clientSecret: " stored-secret " };

  // The application's reader takes each value by itself, so its sign-in can get
  // one value from the connection service and the other from the stored row.
  it.each([
    ["the service's ID and the stored secret", serviceId, { ...padded, ...serviceId }],
    ["the stored ID and the service's secret", serviceSecret, { ...padded, ...serviceSecret }],
  ])(
    "same answer as the reader in core, also for a pair from two sources: %s",
    async (_name, service, expected) => {
      row = padded;
      installNango(async () => service);
      const { signIn } = await activate();
      expect(await signIn.readClient()).toStrictEqual(expected);
    },
  );

  it.each([
    ["prefers the service over blank values", SERVICE_CLIENT, { clientId: " ", clientSecret: " " }, SERVICE_CLIENT],
    ["prefers the service over non-text values", SERVICE_CLIENT, { clientId: 42, clientSecret: true }, SERVICE_CLIENT],
    ["returns null for a blank fallback ID", serviceSecret, { ...CLIENT, clientId: " " }, null],
    ["returns null for a blank fallback secret", serviceId, { ...CLIENT, clientSecret: " " }, null],
    ["returns null for a non-text fallback ID", serviceSecret, { ...CLIENT, clientId: 42 }, null],
    ["returns null for a non-text fallback secret", serviceId, { ...CLIENT, clientSecret: true }, null],
  ])("%s", async (_name, service, stored, expected) => {
    row = stored;
    installNango(async () => service);
    const { signIn } = await activate();
    expect(await signIn.readClient()).toStrictEqual(expected);
  });

  it("uses the stored client until nango-system registers", async () => {
    row = CLIENT;
    const { signIn } = await activate();
    expect(await signIn.readClient()).toEqual(CLIENT);

    installNango(async () => SERVICE_CLIENT);
    expect(await signIn.readClient()).toEqual(SERVICE_CLIENT);
  });

  it("uses the stored client after a failed sync leaves a different client in the service", async () => {
    row = CLIENT;
    installNango(async () => SERVICE_CLIENT);
    const { signIn } = await activate();
    expect(await signIn.readClient()).toEqual(SERVICE_CLIENT);

    syncMarker = { status: "failed", code: "unreachable", at: "2026-01-01T00:00:00Z" };
    expect(await signIn.readClient()).toEqual(CLIENT);
  });

  it.each([{ clientId: "id" }, { clientSecret: "secret" }])(
    "returns null when the service pair becomes incomplete (%o)", async (partial) => {
      let credentials: Partial<typeof CLIENT> = SERVICE_CLIENT;
      installNango(async () => credentials);
      const { signIn } = await activate();
      expect(await signIn.readClient()).toEqual(SERVICE_CLIENT);

      credentials = partial;
      expect(await signIn.readClient()).toBeNull();
    },
  );

  it("propagates a failed service read even with a stored client", async () => {
    row = CLIENT;
    installNango(async () => { throw new Error("service read failed"); });
    const { signIn } = await activate();
    await expect(signIn.readClient()).rejects.toThrow("service read failed");
  });

  it("propagates a failed storage read even with a service client", async () => {
    installNango(async () => SERVICE_CLIENT);
    const { signIn } = await activate();
    expect(await signIn.readClient()).toEqual(SERVICE_CLIENT);
    readFails = true;
    await expect(signIn.readClient()).rejects.toThrow("SECRET_SENTINEL");
  });
});

describe("configuration presence", () => {
  it.each(["present", "absent", "unknown"])("reports only the host state %s", async (state) => {
    row = state === "present" ? undefined : CLIENT;
    providers.set(GOOGLE_OAUTH, {
      packageName: "@cinatra-ai/host",
      impl: { readConfigurationPresence: async () => ({ state, ...CLIENT }) },
    });
    const { presence } = await activate();

    expect(await presence.readPresence()).toStrictEqual({ state });
    expect(lookups).toEqual([GOOGLE_OAUTH]);
  });

  it.each([
    ["the provider is missing", undefined],
    ["the member is missing", {}],
    ["the member throws", { readConfigurationPresence: async () => { throw new Error("SECRET_SENTINEL"); } }],
  ])("returns only unknown when %s", async (_name, impl) => {
    row = CLIENT;
    const { presence } = await activate();
    if (impl) providers.set(GOOGLE_OAUTH, { packageName: "@cinatra-ai/host", impl });
    expect(await presence.readPresence()).toStrictEqual({ state: "unknown" });

    providers.set(GOOGLE_OAUTH, {
      packageName: "@cinatra-ai/host",
      impl: { readConfigurationPresence: async () => ({ state: "absent" }) },
    });
    expect(await presence.readPresence()).toStrictEqual({ state: "absent" });
  });
});
