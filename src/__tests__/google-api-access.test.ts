// Calls to the Google APIs: whose connection they use, and the abort signal of
// a caller that limits its own work in time.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createGoogleOAuthClient, type GoogleOAuthClient } from "../lib/google-oauth-client";
import { createHost } from "./fixtures/host";

type Saved = { providerConfigKey: string; connectionId: string; email: string };
type Scope = { scope?: "app" | "user"; userId?: string };

const connection = (connectionId: string): Saved => ({
  providerConfigKey: "google-oauth",
  connectionId,
  email: `${connectionId}@example.test`,
});

const originalFetch = globalThis.fetch;
const getNangoConnection = vi.fn();
let saved: Record<string, Saved>;
let client: GoogleOAuthClient;

beforeEach(() => {
  saved = { "app:googleOAuth": connection("instance") };
  getNangoConnection.mockReset();
  getNangoConnection.mockResolvedValue({
    credentials: { type: "OAUTH2", access_token: "SYNTHETIC_TOKEN" },
  });
  const host = createHost();
  host.provide("nango-system", {
    providerConfigKeys: { googleOAuth: "google-oauth" },
    getNangoConnection,
    getPrimarySavedNangoConnection: (key: string, scope?: Scope) =>
      saved[`${scope?.scope === "user" ? scope.userId : (scope?.scope ?? "ANY")}:${key}`] ?? null,
  });
  client = createGoogleOAuthClient(host.ctx);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("whose connection answers", () => {
  const usedConnection = () => getNangoConnection.mock.calls[0]?.[1];

  it("is the person's own for the connector that asks", async () => {
    saved["ada:gmail"] = connection("ada-gmail");
    saved["ada:googleOAuth"] = connection("ada-google");

    const token = await client.refreshAccessTokenIfNeeded({ userId: "ada", connectorKey: "gmail" });

    expect(usedConnection()).toBe("ada-gmail");
    expect(token).toMatchObject({ accessToken: "SYNTHETIC_TOKEN", accountEmail: "ada-gmail@example.test" });
  });

  it("is the person's general Google connection when that connector has none", async () => {
    saved["ada:googleOAuth"] = connection("ada-google");

    await client.refreshAccessTokenIfNeeded({ userId: "ada", connectorKey: "gmail" });

    expect(usedConnection()).toBe("ada-google");
  });

  // Breaks when a person without a connection falls through to another one.
  it("is never the instance's for a person who has none", async () => {
    await expect(client.refreshAccessTokenIfNeeded({ userId: "ada" })).rejects.toThrow(
      "Google OAuth is not connected.",
    );
    expect(getNangoConnection).not.toHaveBeenCalled();
  });

  // Breaks when a call without a person takes any saved connection.
  it("is never a person's own when no person is named", async () => {
    saved = { "ANY:googleOAuth": connection("some-person") };

    await expect(client.refreshAccessTokenIfNeeded()).rejects.toThrow("Google OAuth is not connected.");
  });

  it("asks the connection service for a refreshed token", async () => {
    await client.refreshAccessTokenIfNeeded();

    expect(getNangoConnection).toHaveBeenCalledWith("google-oauth", "instance", {
      forceRefresh: true,
      refreshToken: true,
    });
  });
});

describe("a request to a Google API", () => {
  it("apiFetch without a signal sends the same request as before", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: 1 })));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await client.apiFetch({ url: "https://example.test/x" });
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeUndefined();
    expect(init.method).toBe("GET");
    expect(init.cache).toBe("no-store");
  });

  it("apiFetch hands the caller's signal to the underlying request", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: 1 })));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const controller = new AbortController();
    await client.apiFetch(
      { url: "https://example.test/x" },
      { signal: controller.signal },
    );
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBe(controller.signal);
  });

  it("apiFetch rejects when the signal aborts while the request is in flight", async () => {
    globalThis.fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof fetch;
    const controller = new AbortController();
    const pending = client.apiFetch(
      { url: "https://example.test/x" },
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    controller.abort(new Error("caller gave up"));
    await expect(pending).rejects.toThrow("caller gave up");
  });

  it("apiFetch rejects when the signal aborts while the response body is being read", async () => {
    const controller = new AbortController();
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => {
        controller.abort(new Error("gave up reading"));
        throw controller.signal.reason;
      },
    })) as unknown as typeof fetch;
    await expect(
      client.apiFetch({ url: "https://example.test/x" }, { signal: controller.signal }),
    ).rejects.toThrow("gave up reading");
  });

  it("apiFetch with an already aborted signal starts no token refresh and no request", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const controller = new AbortController();
    controller.abort(new Error("already gone"));
    await expect(
      client.apiFetch({ url: "https://example.test/x" }, { signal: controller.signal }),
    ).rejects.toThrow("already gone");
    expect(getNangoConnection).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
