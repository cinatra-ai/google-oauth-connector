// What the server entry registers, driven through `register(ctx)` with a host in
// memory.

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import type {
  ConnectorReadinessProvider,
  HostGoogleOAuthService,
  SignInClientProvider,
} from "@cinatra-ai/sdk-extensions";

import { getGoogleOAuthDeps } from "../deps";
import { register } from "../register";
import { createHost } from "./fixtures/host";

const PACKAGE_NAME = "@cinatra-ai/google-oauth-connector";
const CLIENT = { clientId: "id-1", clientSecret: "secret-1" };

let host: ReturnType<typeof createHost>;

function registered<T>(capability: string): T {
  const provider = host.providers.get(capability);
  expect(provider?.packageName).toBe(PACKAGE_NAME);
  return provider?.impl as T;
}

function connectionService(over: Record<string, unknown> = {}) {
  host.provide("nango-system", {
    providerConfigKeys: { googleOAuth: "google-oauth" },
    getNangoSettings: () => ({ secretKey: "SYNTHETIC_KEY" }),
    getNangoOAuthCallbackUrl: () => "https://service.example.test/oauth/callback",
    getNangoOAuth2IntegrationCredentials: async () => null,
    getPrimarySavedNangoConnection: () => null,
    ...over,
  });
}

beforeEach(() => {
  host = createHost();
  connectionService();
});

describe("the server entry", () => {
  // Breaks when activation reads a service that is registered later.
  it("looks nothing up while it registers", () => {
    register(host.ctx);

    expect(host.lookups).toEqual([]);
  });

  // Breaks when the page keeps the connection of a version that was replaced.
  it("gives the setup page and its action the connection of the last activation", async () => {
    host.rows.set("google_oauth", { clientId: "id-old" });
    register(host.ctx);
    host = createHost();
    connectionService();
    host.rows.set("google_oauth", { clientId: "id-new" });
    register(host.ctx);

    expect((await getGoogleOAuthDeps().getSettings()).clientId).toBe("id-new");
    expect(getGoogleOAuthDeps().getOAuthCallbackUrl()).toBe("https://service.example.test/oauth/callback");
  });

  it("is the one the manifest names, with the port it needs", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

    expect(manifest.exports[manifest.cinatra.serverEntry]).toBe("./src/register.ts");
    expect(manifest.cinatra.requestedHostPorts).toContain("capabilities");
  });
});

describe("the client of the sign-in", () => {
  // Breaks when the address of the connection service becomes the callback of
  // the sign-in, which Google would refuse.
  it("is the saved client without the redirect address", async () => {
    host.rows.set("google_oauth", { ...CLIENT, redirectUri: "https://service.example.test/oauth/callback" });
    register(host.ctx);

    const provider = registered<SignInClientProvider>("sign-in-client");

    expect(provider.signInId).toBe("google");
    expect(await provider.readClient()).toEqual(CLIENT);
  });

  it.each([
    ["nothing is saved", {}],
    ["the secret is missing", { clientId: "id-1" }],
    ["the id is missing", { clientSecret: "secret-1" }],
  ])("is null when %s", async (_name, row) => {
    host.rows.set("google_oauth", row);
    register(host.ctx);

    expect(await registered<SignInClientProvider>("sign-in-client").readClient()).toBeNull();
  });

  // Breaks when the client is kept after the first read.
  it("is read anew on every call", async () => {
    register(host.ctx);
    const provider = registered<SignInClientProvider>("sign-in-client");
    host.rows.set("google_oauth", CLIENT);
    expect(await provider.readClient()).toEqual(CLIENT);
    host.rows.set("google_oauth", { clientId: "id-2", clientSecret: "secret-2" });

    expect(await provider.readClient()).toEqual({ clientId: "id-2", clientSecret: "secret-2" });
  });
});

describe("the readiness", () => {
  it("says connected with a complete client, and not connected without one", async () => {
    register(host.ctx);
    const readiness = registered<ConnectorReadinessProvider>("connector-readiness");

    expect(await readiness.read({ userId: null })).toEqual({ connected: false });
    host.rows.set("google_oauth", CLIENT);
    expect(await readiness.read({ userId: "ada" })).toEqual({ connected: true });
  });
});

describe("the service for the other Google connectors", () => {
  it("answers with the status of the instance", async () => {
    connectionService({
      getPrimarySavedNangoConnection: (_key: string, options?: { scope?: string }) =>
        options?.scope === "app" ? { email: "ops@example.test", displayName: "Ops" } : null,
    });
    register(host.ctx);

    expect(await registered<HostGoogleOAuthService>("@cinatra-ai/host:google-oauth").getStatus()).toEqual({
      status: "connected",
      accountEmail: "ops@example.test",
      detail: "Connected as Ops.",
    });
  });
});

describe("whether a client is configured", () => {
  const COMPLETE = { clientId: "ID_SENTINEL", clientSecret: "SECRET_SENTINEL" };

  // Breaks when an answer that is not known reads as absent, or a value rides out.
  it.each([
    ["the service holds one", "present", undefined, "present"],
    ["the service has none, one is stored", "absent", COMPLETE, "present"],
    ["the service cannot say, one is stored", "unknown", COMPLETE, "present"],
    ["both have none", "absent", undefined, "absent"],
    ["the service cannot say, none is stored", "unknown", undefined, "unknown"],
    ["the stored id is blank", "absent", { clientId: " ", clientSecret: "SECRET_SENTINEL" }, "absent"],
  ])("when %s", async (_name, remote, row, expected) => {
    connectionService({ readNangoOAuthClientConfigurationPresence: async () => ({ state: remote }) });
    if (row) host.rows.set("google_oauth", row);
    register(host.ctx);

    const reader = registered<{ readPresence(): Promise<unknown> }>("connection-configuration-presence");
    const service = registered<HostGoogleOAuthService>("@cinatra-ai/host:google-oauth");

    expect(await reader.readPresence()).toEqual({ state: expected });
    expect(await service.readConfigurationPresence?.()).toEqual({ state: expected });
  });

  it("is unknown when the stored row cannot be read, or the service fails", async () => {
    connectionService({ readNangoOAuthClientConfigurationPresence: async () => ({ state: "absent" }) });
    host.provide("@cinatra-ai/host:connector-config", {
      read: () => {
        throw new Error("SECRET_SENTINEL");
      },
    });
    register(host.ctx);
    const reader = registered<{ readPresence(): Promise<unknown> }>("connection-configuration-presence");
    expect(await reader.readPresence()).toEqual({ state: "unknown" });

    connectionService({
      readNangoOAuthClientConfigurationPresence: async () => {
        throw new Error("SECRET_SENTINEL");
      },
    });
    host.provide("@cinatra-ai/host:connector-config", { read: (_id: string, fallback: unknown) => fallback });
    expect(await reader.readPresence()).toEqual({ state: "unknown" });
  });
});
