// What the server entry registers, driven through `register(ctx)` with a host in
// memory.

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionHostContext, SignInClientProvider } from "@cinatra-ai/sdk-extensions";
import { getGoogleOAuthDeps } from "../deps";

const PACKAGE_NAME = "@cinatra-ai/google-oauth-connector";
const CLIENT = { clientId: "ID_SENTINEL", clientSecret: "SECRET_SENTINEL" };

let row: unknown;
let readFails: boolean;
let failingCapability: string | undefined;
let lookups: string[];
let providers: Map<string, { packageName: string; impl: unknown }>;
let ctx: ExtensionHostContext;

beforeEach(() => {
  row = undefined;
  readFails = false;
  failingCapability = undefined;
  lookups = [];
  const config = {
    read: (id: string, fallback: unknown) => {
      if (readFails) throw new Error("SECRET_SENTINEL");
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
    expect((await getGoogleOAuthDeps().getSetup()).administration).toEqual({
      clientId: CLIENT.clientId, clientSecretSet: true,
    });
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

describe("the stored client", () => {
  // Breaks when the address of the connection service becomes the callback of
  // the sign-in, which Google would refuse, or when a value is in the state.
  it("is supplied to the sign-in without the redirect address, and reads as present", async () => {
    row = { ...CLIENT, redirectUri: "https://service.example.test/oauth/callback" };
    const { signIn, presence } = await activate();

    expect(signIn.signInId).toBe("google");
    expect(await signIn.readClient()).toEqual(CLIENT);
    expect(await presence.readPresence()).toEqual({ state: "present" });
  });

  // Breaks when the sign-in and the setup state judge the same row differently.
  it.each([
    ["nothing is stored", undefined],
    ["the row is empty", {}],
    ["the row is null", null],
    ["the secret is missing", { clientId: "ID_SENTINEL" }],
    ["the id is missing", { clientSecret: "SECRET_SENTINEL" }],
    ["the id is empty", { ...CLIENT, clientId: "" }],
    ["the id is blank", { ...CLIENT, clientId: " \t" }],
    ["the secret is blank", { ...CLIENT, clientSecret: "  " }],
    ["the id is not text", { ...CLIENT, clientId: 7 }],
    ["the secret is not text", { ...CLIENT, clientSecret: { value: "x" } }],
  ])("is null for the sign-in and absent when %s", async (_name, stored) => {
    row = stored;
    const { signIn, presence } = await activate();

    expect(await signIn.readClient()).toBeNull();
    expect(await presence.readPresence()).toEqual({ state: "absent" });
  });

  // Breaks when the client is kept after the first read.
  it("is read anew on every call", async () => {
    const { signIn, presence } = await activate();
    expect(await signIn.readClient()).toBeNull();
    row = CLIENT;
    expect(await signIn.readClient()).toEqual(CLIENT);
    expect(await presence.readPresence()).toEqual({ state: "present" });
    row = { clientId: "id-2", clientSecret: "secret-2" };
    expect(await signIn.readClient()).toEqual({ clientId: "id-2", clientSecret: "secret-2" });
    row = undefined;
    expect(await presence.readPresence()).toEqual({ state: "absent" });
    expect(await signIn.readClient()).toBeNull();
  });

  it("uses a replacement configuration provider on both paths", async () => {
    row = CLIENT;
    const { signIn, presence } = await activate();
    expect(await signIn.readClient()).toEqual(CLIENT);
    expect(await presence.readPresence()).toEqual({ state: "present" });
    const replacement = { clientId: "other", clientSecret: "new" };
    let reads = 0;
    providers.set("@cinatra-ai/host:connector-config", {
      packageName: "@cinatra-ai/host",
      impl: { read: () => { reads++; return replacement; } },
    });
    expect(await presence.readPresence()).toEqual({ state: "present" });
    expect(reads).toBe(1);
    expect(await signIn.readClient()).toEqual(replacement);
  });

  // Breaks when an answer that is not known reads as "no client".
  it.each([
    ["the row cannot be read", () => void (readFails = true)],
    ["the host service is missing", () => void providers.delete("@cinatra-ai/host:connector-config")],
  ])("is an error for the sign-in and unknown when %s", async (_name, breakIt) => {
    row = CLIENT;
    const { signIn, presence } = await activate();
    breakIt();

    await expect(signIn.readClient()).rejects.toThrow();
    expect(await presence.readPresence()).toEqual({ state: "unknown" });
  });
});
