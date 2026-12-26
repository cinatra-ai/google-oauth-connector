import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";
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
  // On the old implementation these answers fail the result assertions.
  requireGoogleOAuthConnectionProvider: () => ({
    saveSettings: async () => {},
    getSettings: () => ({}),
    getStatus: () => ({ status: "host" }),
    getOAuthCallbackUrl: () => undefined,
  }),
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
const C = { clientId: "c", clientSecret: "third" };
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
let delay: boolean;
const outcomes = ["answered", "stored then rejected", "rejected", "silent"] as const;
type Outcome = typeof outcomes[number];
const requests: Array<(outcome?: Outcome) => void> = [];
const service = {
  providerConfigKeys: { googleOAuth: "google" },
  getNangoOAuthCallbackUrl: (): string | Promise<string> => "https://example.org/callback",
  getPrimarySavedNangoConnection: (): { email: string; displayName: string } | null | Promise<null> => null,
  getNangoOAuth2IntegrationCredentials: vi.fn(async () => held),
  ensureNangoIntegration: vi.fn(({ credentials }: { credentials: { client_id: string; client_secret: string } }) =>
    new Promise<object | null>((resolve, reject) => {
      const land = (outcome: Outcome = "answered") => {
        if (outcome === "silent") return;
        if (outcome !== "rejected") {
          held = { clientId: credentials.client_id, clientSecret: credentials.client_secret };
        }
        if (outcome === "answered") resolve({});
        else reject(Object.assign(new Error("private"), { status: 503 }));
      };
      if (delay) requests.push(land);
      else land();
    })),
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

const save = (fields: Record<string, string>) => saveGoogleOAuthConnectionAction(formDataOf(fields));
async function page() {
  const tree = await setupPage({ ctx, packageId: "", slug: "", searchParams: {} });
  return tree.props.children.props.children[1].props.children.props;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  rows.clear();
  requests.length = 0;
  active = true;
  delay = false;
  held = null;
  register(ctx);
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
  expect(revalidatePath).toHaveBeenCalledWith(SETUP_PATH);
  expect(revalidatePath).toHaveBeenCalledWith("/connectors");
});

it.each([" ", " a "])("retries %j without rewriting the client", async (clientId) => {
  rows.set(key, A);
  expect(await save({ clientId, clientSecret: " " })).toEqual({ status: "connected" });
  expect(rows.get(key)).toBe(A);
  expect(config.write).not.toHaveBeenCalledWith(key, expect.anything());
  expect(held).toEqual(A);
});

it.each([
  ["", "", null, "both-required"],
  ["a", " ", { clientId: "a" }, "both-required"],
  ["b", "", A, "id-mismatch"],
  ["b", "", { clientId: "a" }, "id-mismatch"],
  [" ", "secret", A, "both-required"],
])("refuses %j / %j against %j before writing", async (clientId, clientSecret, stored, refusal) => {
  rows.set(key, stored);
  expect(await save({ clientId, clientSecret })).toEqual({ refusal });
  expect(config.write).not.toHaveBeenCalled();
  expect(config.delete).not.toHaveBeenCalled();
  expect(service.ensureNangoIntegration).not.toHaveBeenCalled();
  expect(service.getNangoOAuth2IntegrationCredentials).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
});

it("checks manage before saving", async () => {
  requireExtensionAction.mockRejectedValueOnce(new Error("forbidden"));
  await expect(save(A)).rejects.toThrow("forbidden");
  expect(requireExtensionAction).toHaveBeenCalledWith("@cinatra-ai/google-oauth-connector", "manage");
  expect(config.write).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
});

it("masks a store error and skips refresh", async () => {
  config.write.mockImplementationOnce(() => { throw Object.assign(new Error("private"), { name: "private" }); });
  await expect(save(A)).rejects.toThrow("Unable to save the Google OAuth connection.");
  expect(console.error).toHaveBeenCalledWith(expect.any(String), { threw: "error" });
  expect(revalidatePath).not.toHaveBeenCalled();
});

it("allows the next save after a store write throws", async () => {
  config.write.mockImplementationOnce(() => { throw new Error("write failed"); });
  await expect(save(A)).rejects.toThrow("Unable to save the Google OAuth connection.");
  expect(await save(B)).toEqual({ status: "connected" });
  expect(rows.get(key)).toMatchObject(B);
  expect(held).toEqual(B);
});

it("keeps a landed save successful when one refresh fails", async () => {
  revalidatePath.mockImplementationOnce(() => { throw new Error("refresh"); });
  expect(await save(A)).toEqual({ status: "connected" });
  expect(revalidatePath).toHaveBeenCalledWith("/connectors");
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

it.each([
  [null, "service-not-configured"],
  [{}, "mirror-not-confirmed"],
] as const)("keeps the typed pair when the copy returns %j and the service still holds A", async (outcome, code) => {
  held = A;
  service.ensureNangoIntegration.mockResolvedValueOnce(outcome);
  expect(await save(B)).toEqual({ status: "incomplete" });
  expect(rows.get(key)).toMatchObject(B);
  expect(rows.get(sync)).toMatchObject({ status: "failed", code });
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

it("confirms an exact match despite a previous failure", async () => {
  rows.set(key, A);
  rows.set(sync, { status: "failed", code: "unknown", at: "before" });
  held = A;
  expect((await page()).status.status).toBe("connected");
});

it.each([B, null, { clientId: "a" }, { ...A, clientSecret: "wrong" }])("cannot confirm %j", async (copy) => {
  rows.set(key, A);
  held = copy;
  const props = await page();
  expect(props.administration).toEqual({ clientId: "a", clientSecretSet: true });
  expect(props.status.status).toBe("incomplete");
  expect(props.status.detail).toContain("cannot be confirmed");
});

it("shows incomplete while the service is inactive", async () => {
  active = false;
  rows.set(key, A);
  expect((await page()).status).toMatchObject({ status: "incomplete", detail: expect.stringContaining("not active") });
});

it("shows incomplete after another process overwrites the service, until retry", async () => {
  await save(A);
  held = B;
  expect((await page()).status.status).toBe("incomplete");
  await save({});
  expect(held).toEqual(A);
  expect((await page()).status.status).toBe("connected");
});

it("hides the reason a service read threw", async () => {
  rows.set(key, A);
  service.getNangoOAuth2IntegrationCredentials.mockRejectedValueOnce(new Error("private"));
  const props = await page();
  expect(props.status.status).toBe("incomplete");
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

it("propagates a failed stored client read", async () => {
  vi.spyOn(config, "read").mockImplementation(() => { throw new Error("store unavailable"); });
  await expect(page()).rejects.toThrow("store unavailable");
});

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const never = () => new Promise<never>(() => {});
it.each(["getPrimarySavedNangoConnection", "getNangoOAuthCallbackUrl"] as const)(
  "renders the setup page after ten seconds of silence from %s", async (read) => {
    vi.useFakeTimers();
    rows.set(key, A);
    vi.spyOn(service, read).mockImplementationOnce(never);
    const done = vi.fn();
    void page().then(done);
    await tick(9999);
    expect(done).not.toHaveBeenCalled();
    await tick(1);
    expect(done).toHaveBeenCalledTimes(1);
  },
);

it("continues saving after ten seconds without a callback URL", async () => {
  vi.useFakeTimers();
  vi.spyOn(service, "getNangoOAuthCallbackUrl").mockImplementationOnce(never);
  const done = vi.fn();
  void save(A).then(done);
  await tick(9999);
  expect(rows.has(key)).toBe(false);
  await tick(1);
  expect(rows.get(key)).toMatchObject(A);
  expect(held).toEqual(A);
  expect(done).toHaveBeenCalledWith({ status: "connected" });
});

it.each(["page", "save", "read-back"])("bounds a silent %s read at ten seconds", async (path) => {
  vi.useFakeTimers();
  rows.set(key, A);
  service.getNangoOAuth2IntegrationCredentials.mockImplementationOnce(never);
  const done = vi.fn();
  const result = path === "page" ? page().then(props => props.status) : save(path === "save" ? B : {});
  void result.then(done);
  await tick(9999);
  expect(done).not.toHaveBeenCalled();
  await tick(1);
  expect(done).toHaveBeenCalledWith(expect.objectContaining({ status: "incomplete" }));
  if (path !== "page") expect(rows.get(sync)).toMatchObject({ code: "unreachable" });
});

describe("uncancellable copies", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    delay = true;
  });

  async function release(index: number, outcome: Outcome = "answered") {
    expect(requests[index]).toBeTypeOf("function");
    requests[index](outcome);
    await tick(outcome === "silent" ? 30000 : 0);
  }

  async function timeoutA() {
    const done = vi.fn();
    void save(A).then(done);
    await tick(29999);
    expect(done).not.toHaveBeenCalled();
    await tick(1);
    expect(done).toHaveBeenCalledWith({ status: "incomplete" });
    expect(rows.get(sync)).toMatchObject({ code: "unreachable" });
  }

  const cases = outcomes.flatMap(a => outcomes.map(b => ({ a, b })));
  describe.each(["in time", "late"])("A ends %s", timing => {
    it.each(cases)("A $a, B $b", async ({ a, b }) => {
      const late = timing === "late" && a !== "silent";
      const first = save(A);
      await tick();
      if (late) await tick(30000);
      else await release(0, a);
      expect(await first).toEqual({ status: !late && a === "answered" ? "connected" : "incomplete" });

      const second = save(B);
      await tick();
      await release(1, b);
      expect(await second).toEqual({ status: b === "answered" ? "connected" : "incomplete" });

      delay = false; // Repairs succeed.
      if (late) await release(0, a);
      const stored = (result: Outcome) => result === "answered" || result === "stored then rejected";
      const hasB = stored(b) || late;
      expect(held).toEqual(hasB ? B : stored(a) ? A : null);
      expect(rows.get(key)).toMatchObject(B);
      expect((await page()).status.status).toBe(hasB ? "connected" : "incomplete");
      expect(service.ensureNangoIntegration).toHaveBeenCalledTimes(late ? 3 : 2);

      if (!late && a === "answered" && b === "rejected") {
        expect(await save({})).toEqual({ status: "connected" });
        expect(held).toEqual(B);
      }
    });
  });

  it("queues a repair when A rejects while B is being copied", async () => {
    await timeoutA();
    const b = save(B);
    await tick();
    const pending = rows.get(sync);
    await release(0, "stored then rejected");
    expect(rows.get(sync)).toBe(pending);
    expect(requests).toHaveLength(2);
    await release(1, "rejected");
    expect(await b).toEqual({ status: "incomplete" });
    await release(2);
    expect(held).toEqual(B);
  });

  it("logs a late rejection once and stops when the failed repair is still current", async () => {
    await startRepairOfB();
    await tick(30000);
    const marker = rows.get(sync);
    vi.mocked(console.warn).mockClear();
    await release(2, "rejected");
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("code=service-unavailable httpStatus=503"));
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).not.toContain("private");
    expect(rows.get(sync)).toBe(marker);
    expect(requests).toHaveLength(3);
    expect((await page()).status.status).toBe("incomplete");
  });

  it("makes B wait while A is being copied", async () => {
    const a = save(A);
    await tick();
    const b = save(B);
    await tick();
    expect(requests).toHaveLength(1);
    expect(rows.get(key)).toMatchObject(A);
    await release(0);
    await release(1);
    await Promise.all([a, b]);
    expect(held).toEqual(B);
  });

  it("lets B start after thirty seconds without an answer", async () => {
    await timeoutA();
    const b = save(B);
    await tick();
    await release(1);
    await b;
    expect(held).toEqual(B);
  });

  it("finishes two queued saves in order after the first copy times out", async () => {
    const a = save(A);
    await tick();
    const finished = vi.fn();
    void save(B).then(result => finished("b", result));
    void save(C).then(result => finished("c", result));
    await tick(29999);
    expect(requests).toHaveLength(1);
    await tick(1);
    expect(await a).toEqual({ status: "incomplete" });
    expect(requests).toHaveLength(2);
    expect(rows.get(key)).toMatchObject(B);
    await release(1);
    expect(finished.mock.calls).toEqual([["b", { status: "connected" }]]);
    expect(held).toEqual(B);
    expect(rows.get(key)).toMatchObject(C);
    await release(2);
    expect(finished).toHaveBeenNthCalledWith(2, "c", { status: "connected" });
    expect(held).toEqual(C);
  });

  it("includes the read-back in the thirty second copy limit", async () => {
    service.getNangoOAuth2IntegrationCredentials.mockImplementationOnce(never);
    const done = vi.fn();
    void save(A).then(done);
    await tick(25000);
    await release(0);
    await tick(4999);
    expect(done).not.toHaveBeenCalled();
    await tick(1);
    expect(done).toHaveBeenCalledWith({ status: "incomplete" });
    expect(rows.get(sync)).toMatchObject({ code: "unreachable" });
    await tick(5000);
    expect(requests).toHaveLength(1);
  });

  it("does not repeat A when it lands late and is still current", async () => {
    await timeoutA();
    await release(0);
    expect(requests).toHaveLength(1);
    expect(held).toEqual(A);
  });

  async function startRepairOfB() {
    await timeoutA();
    const b = save(B);
    await tick();
    await release(1);
    await b;
    await release(0);
    expect(held).toEqual(A);
    expect(requests).toHaveLength(3);
  }

  it("repairs late A with B", async () => {
    await startRepairOfB();
    await release(2);
    expect(held).toEqual(B);
    expect(requests).toHaveLength(3);
  });

  it.each(["answered", "stored then rejected"] as const)("restores C after a late repair of B (%s)", async outcome => {
    await startRepairOfB();
    await tick(30000);
    delay = false;
    expect(await save(C)).toEqual({ status: "connected" });
    expect(held).toEqual(C);
    await release(2, outcome);
    expect(held).toEqual(C);
  });
});
