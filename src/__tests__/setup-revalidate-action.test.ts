import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";
import { getGoogleOAuthDeps } from "../deps";
import { register } from "../register";
import setupPage from "../setup-page";

const revalidatePath = vi.fn((_path: string) => {});
const requireExtensionAction = vi.fn(async (_packageId: string, _action: string) => {});

vi.mock("next/cache", () => ({
  revalidatePath: (path: string) => revalidatePath(path),
}));

vi.mock("@cinatra-ai/sdk-extensions", () => ({
  requireExtensionAction: (packageId: string, action: string) =>
    requireExtensionAction(packageId, action),
}));

import { saveGoogleOAuthConnectionAction } from "../actions";

vi.mock("@cinatra-ai/sdk-ui/connector-setup-page", () => ({ ConnectorSetupPage: "main" }));
vi.mock("@cinatra-ai/sdk-ui/tabs", () => ({
  Tabs: "div", TabsListRow: "div", TabsTrigger: "button", TabsContent: "section",
}));
vi.mock("../settings-form", () => ({ GoogleOAuthSettingsForm: "form" }));

const SETUP_PATH = "/connectors/cinatra-ai/google-oauth-connector/setup";

function formDataOf(fields: Record<string, string>): FormData {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.set(key, value);
  return formData;
}

describe("saveGoogleOAuthConnectionAction — revalidated path matches the published route", () => {
  const actionsSrc = readFileSync(fileURLToPath(new URL("../actions.ts", import.meta.url)), "utf8");
  const indexSrc = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");

  it("revalidates exactly the settingsHref this package publishes", () => {
    // A text pin, because the constant cannot be imported: a `"use server"`
    // module may export only async functions. Tolerant of quote style so a
    // formatter change fails nothing.
    const settingsHref = /settingsHref:\s*["']([^"']+)["']/.exec(indexSrc)?.[1];
    expect(settingsHref).toBe(SETUP_PATH);
    const declared = /const SETUP_PATH\s*=\s*["']([^"']+)["']/.exec(actionsSrc)?.[1];
    expect(
      declared,
      "SETUP_PATH in actions.ts must equal settingsHref in index.ts — a route rename left a revalidate pointing at a path that no longer exists",
    ).toBe(settingsHref);
  });
});

const A = { clientId: "a", clientSecret: "first" };
const B = { clientId: "b", clientSecret: "second" };
const storeError = new Error("store unavailable");
const key = "google_oauth";
const sync = "google_oauth_nango_sync";
const rows = new Map<string, unknown>();
const config = {
  read: (id: string, fallback: unknown) => rows.has(id) ? rows.get(id) : fallback,
  write: vi.fn((id: string, value: unknown) => { rows.set(id, value); }),
  delete: vi.fn((id: string) => rows.delete(id)),
};
let held: Partial<typeof A> | null;
let active: boolean;
const service = {
  providerConfigKeys: { googleOAuth: "google" },
  getNangoOAuthCallbackUrl: (): string | Promise<string> => "https://example.org/callback",
  getPrimarySavedNangoConnection: (): { email: string; displayName: string } | null | Promise<null> => null,
  getNangoOAuth2IntegrationCredentials: vi.fn(async () => held),
  ensureNangoIntegration: vi.fn(async ({ credentials }: {
    credentials: { client_id: string; client_secret: string };
  }): Promise<object | null> => {
    held = { clientId: credentials.client_id, clientSecret: credentials.client_secret };
    return {};
  }),
};
const ctx = {
  runtime: { publicBaseUrl: () => undefined },
  capabilities: {
    registerProvider: () => {},
    resolveProviders: (id: string) => {
      if (id === "@cinatra-ai/host:connector-config") return [{ impl: config }];
      return active && id === "nango-system" ? [{ impl: service }] : [];
    },
  },
} as unknown as ExtensionHostContext;

async function save(fields: Record<string, string>) {
  const setup = vi.mocked(getGoogleOAuthDeps().getSetup);
  setup.mockClear();
  const result = await saveGoogleOAuthConnectionAction(formDataOf(fields));
  expect(setup).toHaveBeenCalledTimes(1);
  const refresh = !result.refusal && result.status !== "unreadable";
  expect(revalidatePath.mock.calls).toEqual(refresh ? [[SETUP_PATH], ["/connectors"]] : []);
  if (refresh) expect(setup).toHaveBeenCalledBefore(revalidatePath);

  // Render the refreshed page, or check what a separate load would see.
  if (result.status === "unreadable") {
    await expect(page()).rejects.toBe(storeError);
  } else {
    expect((await page()).status.status).toBe(result.status);
  }
  setup.mockClear();
  revalidatePath.mockClear();
  return result;
}

async function page() {
  const tree = await setupPage({ ctx, packageId: "", slug: "", searchParams: {} });
  return tree.props.children.props.children[1].props.children.props;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  rows.clear();
  active = true;
  held = null;
  service.getNangoOAuth2IntegrationCredentials.mockImplementation(async () => held);
  register(ctx);
  vi.spyOn(getGoogleOAuthDeps(), "getSetup");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("stores the trimmed pair before copying and refreshes both routes", async () => {
  rows.set(key, A);
  service.ensureNangoIntegration.mockImplementationOnce(async ({ credentials }) => {
    expect(rows.get(key)).toMatchObject(B);
    held = { clientId: credentials.client_id, clientSecret: credentials.client_secret };
    return {};
  });
  expect(await save({ clientId: " b ", clientSecret: " second " })).toEqual({ status: "connected" });
  expect(held).toEqual(B);
  expect(rows.has(sync)).toBe(false);
  expect(service.getNangoOAuth2IntegrationCredentials).toHaveBeenCalledTimes(2);
});

it.each([" ", " a "])("retries %j without rewriting the client", async (clientId) => {
  rows.set(key, A);
  expect(await save({ clientId, clientSecret: " " })).toEqual({ status: "connected" });
  expect(rows.get(key)).toBe(A);
  expect(config.write).not.toHaveBeenCalledWith(key, expect.anything());
  expect(held).toEqual(A);
});

it("retries the ID shown on the page without trimming the stored pair", async () => {
  const stored = { clientId: " a ", clientSecret: " first " };
  rows.set(key, stored);
  const { clientId } = (await page()).administration;
  expect(clientId).toBe(stored.clientId);
  expect(await save({ clientId, clientSecret: "" })).toEqual({ status: "connected" });
  expect(held).toEqual(stored);
  expect(rows.get(key)).toBe(stored);
  expect(config.write).not.toHaveBeenCalledWith(key, expect.anything());
});

it.each([
  ["", "", null, "both-required", "not_connected"],
  ["a", " ", { clientId: "a" }, "both-required", "incomplete"],
  ["b", "", A, "id-mismatch", "connected"],
  ["b", "", { clientId: "a" }, "id-mismatch", "incomplete"],
  [" ", "secret", A, "both-required", "connected"],
] as const)("refuses %j / %j against %j before writing", async (clientId, clientSecret, stored, refusal, status) => {
  rows.set(key, stored);
  held = A;
  expect(await save({ clientId, clientSecret })).toEqual({ refusal, status });
  expect(config.write).not.toHaveBeenCalled();
  expect(config.delete).not.toHaveBeenCalled();
  expect(service.ensureNangoIntegration).not.toHaveBeenCalled();
});

it("checks manage before saving", async () => {
  requireExtensionAction.mockRejectedValueOnce(new Error("forbidden"));
  await expect(save(A)).rejects.toThrow("forbidden");
  expect(requireExtensionAction).toHaveBeenCalledWith("@cinatra-ai/google-oauth-connector", "manage");
  expect(config.write).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
});

it("reports the previous client after a write fails and allows another save", async () => {
  rows.set(key, A);
  held = A;
  config.write.mockImplementationOnce(() => { throw Object.assign(new Error("private"), { name: "private" }); });
  expect(await save(B)).toEqual({ refusal: "failed", status: "connected" });
  expect(console.error).toHaveBeenCalledWith(expect.any(String), { threw: "error" });
  expect(rows.get(key)).toBe(A);
  expect(await save(B)).toEqual({ status: "connected" });
  expect(held).toEqual(B);
});

it("skips refresh after a failed post-write read and refreshes on the next save", async () => {
  const read = config.read;
  const failedRead = vi.spyOn(config, "read").mockImplementation((id, fallback) => {
    if (rows.has(key)) throw storeError;
    return read(id, fallback);
  });
  expect(await save(A)).toEqual({ status: "unreadable" });
  expect(held).toEqual(A);
  expect(console.error).toHaveBeenCalledWith(expect.any(String), { threw: "error" });
  failedRead.mockRestore();
  expect(await save(B)).toEqual({ status: "connected" });
});

it("reports both failures if even the initial read fails", async () => {
  vi.spyOn(config, "read").mockImplementation(() => { throw storeError; });
  expect(await save(A)).toEqual({ refusal: "failed", status: "unreadable" });
  expect(config.write).not.toHaveBeenCalled();
});

it("keeps a landed save successful when one refresh fails", async () => {
  revalidatePath.mockImplementationOnce(() => { throw new Error("refresh"); });
  expect(await save(A)).toEqual({ status: "connected" });
});

it("stores the typed pair while the service is inactive", async () => {
  active = false;
  expect(await save(A)).toEqual({ status: "incomplete" });
  expect(rows.get(key)).toMatchObject(A);
  expect(rows.get(sync)).toMatchObject({ status: "failed", code: "service-not-active" });
});

it("preserves both pairs when a blank retry fails", async () => {
  rows.set(key, A);
  held = B;
  service.ensureNangoIntegration.mockRejectedValueOnce(new Error("copy failed"));
  expect(await save({ clientId: "", clientSecret: "" })).toEqual({ status: "incomplete" });
  expect(rows.get(key)).toBe(A);
  expect(held).toEqual(B);
});

it("records a null answer as an unconfigured service", async () => {
  service.ensureNangoIntegration.mockResolvedValueOnce(null);
  expect(await save(B)).toEqual({ status: "incomplete" });
  expect(rows.get(sync)).toMatchObject({ status: "failed", code: "service-not-configured" });
  expect((await page()).status.detail).toContain("no connection service");
});

it("clears the marker on acknowledgement even if the pair differs", async () => {
  held = A;
  service.ensureNangoIntegration.mockResolvedValueOnce({});
  expect(await save(B)).toEqual({ status: "incomplete" });
  expect(rows.has(sync)).toBe(false);
});

it("is connected when the service stored the pair but lost the answer", async () => {
  service.ensureNangoIntegration.mockImplementationOnce(async () => {
    held = A;
    throw Object.assign(new Error(), { status: 503 });
  });
  expect(await save(A)).toEqual({ status: "connected" });
  expect(rows.get(sync)).toMatchObject({ code: "service-unavailable" });
});

it("reports only a classified cause when the copy fails", async () => {
  held = A;
  service.ensureNangoIntegration.mockRejectedValueOnce(Object.assign(new Error("private"), {
    name: "private", response: { status: 401 },
  }));
  expect(await save(B)).toEqual({ status: "incomplete" });
  expect(rows.get(key)).toMatchObject(B);
  expect(held).toEqual(A);
  expect(rows.get(sync)).toEqual({ status: "failed", code: "secret-key-rejected", at: expect.any(String) });
  expect(console.warn).toHaveBeenCalledWith("[google-oauth-connector] the Google OAuth client was saved locally, but the connection-service (Nango) sync did not complete: code=secret-key-rejected httpStatus=401 errorClass=other");
  const props = await page();
  expect(props.status.detail).toContain("rejected this instance's API secret key");
  expect(JSON.stringify(props)).not.toContain("private");
});

it.each([
  [null, "not_connected"],
  [{ clientId: "a" }, "incomplete"],
  [{ clientSecret: "first" }, "incomplete"],
  [{ ...A, clientSecret: " " }, "incomplete"],
])("uses only the store for incomplete input %j", async (stored, status) => {
  rows.set(key, stored);
  held = B;
  expect((await page()).status.status).toBe(status);
  expect(service.getNangoOAuth2IntegrationCredentials).not.toHaveBeenCalled();
});

it.each([
  [A, "connected", "Connected as Sam."],
  [{ clientId: A.clientId }, "connected", "Connected as Sam."],
  [B, "incomplete", "already-connected Google account keeps working"],
] as const)("shows the saved account with local client %j", async (stored, status, detail) => {
  const accountEmail = "sam@example.org";
  vi.spyOn(service, "getPrimarySavedNangoConnection").mockReturnValueOnce({ email: accountEmail, displayName: "Sam" });
  rows.set(key, stored);
  held = A;
  expect((await page()).status).toEqual({ status, accountEmail, detail: expect.stringContaining(detail) });
});

it.each([B, null, { clientId: "a" }, { ...A, clientSecret: "wrong" }])("cannot confirm %j", async (copy) => {
  rows.set(key, A);
  held = copy;
  const props = await page();
  expect(props.administration).toEqual({ clientId: "a", clientSecretSet: true });
  expect(props.status.status).toBe("incomplete");
  expect(props.status.detail).toContain("cannot be confirmed");
});

it("reports incomplete when service credentials cannot be read", async () => {
  service.getNangoOAuth2IntegrationCredentials.mockRejectedValue(new Error("private"));
  expect(await save(A)).toEqual({ status: "incomplete" });
  const props = await page();
  expect(props.status.detail).toContain("could not be read");
  expect(JSON.stringify(props)).not.toContain("private");
});

it.each(["mismatch", "unreadable"])("treats a failed marker read as absent on %s", async (state) => {
  rows.set(key, A);
  held = B;
  if (state === "unreadable") {
    service.getNangoOAuth2IntegrationCredentials.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error());
  }
  const absent = await page();
  expect(absent.status.status).toBe("incomplete");
  const read = config.read;
  vi.spyOn(config, "read").mockImplementation((id, fallback) => {
    if (id === sync) throw Object.assign(new Error("private"), { name: "private" });
    return read(id, fallback);
  });
  await expect(page()).resolves.toEqual(absent);
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("code=unknown errorClass=other"));
  expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).not.toContain("private");
  expect(console.error).not.toHaveBeenCalled();
});

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const never = () => new Promise<never>(() => {});
it.each([
  ["getPrimarySavedNangoConnection", "connected"],
  ["getNangoOAuthCallbackUrl", "connected"],
  ["getNangoOAuth2IntegrationCredentials", "incomplete"],
] as const)(
  "renders the setup page after ten seconds of silence from %s", async (read, status) => {
    vi.useFakeTimers();
    rows.set(key, A);
    held = A;
    if (read === "getNangoOAuth2IntegrationCredentials") service[read].mockImplementationOnce(never);
    else vi.spyOn(service, read).mockImplementationOnce(never);
    const done = vi.fn();
    void page().then(props => done(props.status.status));
    await tick(9999);
    expect(done).not.toHaveBeenCalled();
    await tick(1);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(status);
  },
);

it("continues saving after ten seconds without a callback URL", async () => {
  vi.useFakeTimers();
  vi.spyOn(service, "getNangoOAuthCallbackUrl").mockImplementationOnce(never);
  const result = save(A);
  await tick(9999);
  expect(rows.has(key)).toBe(false);
  await tick(1);
  expect(rows.get(key)).toMatchObject(A);
  expect(held).toEqual(A);
  expect(await result).toEqual({ status: "connected" });
});

it("is connected after 30 seconds if the service stored the pair without answering", async () => {
  vi.useFakeTimers();
  service.ensureNangoIntegration.mockImplementationOnce(() => {
    held = A;
    return never();
  });
  const result = save(A);
  await tick(29999);
  expect(rows.get(sync)).toMatchObject({ status: "pending" });
  expect(getGoogleOAuthDeps().getSetup).not.toHaveBeenCalled();
  await tick(1);
  expect(await result).toEqual({ status: "connected" });
  expect(rows.get(sync)).toMatchObject({ code: "unreachable" });
  expect(service.ensureNangoIntegration).toHaveBeenCalledTimes(1);
});

function delayCopy() {
  let answer!: (result: object | null) => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<object | null>((resolve, fail) => {
    answer = resolve;
    reject = fail;
  });
  service.ensureNangoIntegration.mockReturnValueOnce(pending);
  return { answer, reject };
}

it("queues B until A finishes", async () => {
  vi.useFakeTimers();
  const a = delayCopy();
  const b = delayCopy();
  const first = save(A);
  await tick();
  const second = save(B);
  await tick();
  expect(service.ensureNangoIntegration).toHaveBeenCalledTimes(1);
  expect(rows.get(key)).toMatchObject(A);
  a.answer(null);
  await tick();
  expect(await first).toEqual({ status: "incomplete" });
  held = B;
  b.answer({});
  expect(await second).toEqual({ status: "connected" });
  expect(service.ensureNangoIntegration).toHaveBeenCalledTimes(2);
  expect(rows.get(key)).toMatchObject(B);
});

it("needs one explicit retry after an older copy lands late", async () => {
  vi.useFakeTimers();
  const old = delayCopy();
  const first = save(A);
  await tick(30000);
  expect(await first).toEqual({ status: "incomplete" });
  expect(await save(B)).toEqual({ status: "connected" });
  held = A;
  old.answer({});
  await tick();
  expect(service.ensureNangoIntegration).toHaveBeenCalledTimes(2);
  expect((await page()).status.status).toBe("incomplete");
  expect(await save({})).toEqual({ status: "connected" });
  expect(held).toEqual(B);
  expect(service.ensureNangoIntegration).toHaveBeenCalledTimes(3);
});

it("handles rejection after timeout without another copy", async () => {
  vi.useFakeTimers();
  const old = delayCopy();
  const result = save(A);
  await tick(30000);
  expect(await result).toEqual({ status: "incomplete" });
  old.reject(new Error("late"));
  await tick();
  expect(service.ensureNangoIntegration).toHaveBeenCalledTimes(1);
  expect(rows.get(sync)).toMatchObject({ code: "unreachable" });
});
