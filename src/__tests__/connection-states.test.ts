// What the setup page, the save, the status and the sign-in do in each state of
// the stored client and its copy in the connection service. The stored client is
// the only one that counts; the service is written, and read for the status only.
//
// The real connection, the real save action and the real log line are used. The
// host keeps a row for 10 seconds per process, and the connection service answers
// "nothing" when a read fails, both as in the application.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignInClientProvider } from "@cinatra-ai/sdk-extensions";

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@cinatra-ai/sdk-extensions", () => ({ requireExtensionAction: async () => {} }));
vi.mock("@cinatra-ai/sdk-ui/connector-setup-page", () => ({ ConnectorSetupPage: "main" }));
vi.mock("@cinatra-ai/sdk-ui/tabs", () => ({
  Tabs: "div",
  TabsContent: "div",
  TabsListRow: "div",
  TabsTrigger: "div",
}));
vi.mock("../settings-form", () => ({ GoogleOAuthSettingsForm: "form" }));

import { saveGoogleOAuthConnectionAction } from "../actions";
import { createGoogleOAuthClient } from "../lib/google-oauth-client";
import { register } from "../register";
import GoogleOAuthConnectorSetupPage from "../setup-page";
import { createHost } from "./fixtures/host";
import { recordConsole } from "./fixtures/printed";

type Client = { clientId?: string; clientSecret?: string };
type EnsureInput = { credentials: { client_id: string; client_secret: string } };

const OLD = { clientId: "id-old", clientSecret: "secret-old" };
const NEW = { clientId: "id-new", clientSecret: "secret-new" };
const CALLBACK = "https://service.example.test/oauth/callback";

let host: ReturnType<typeof createHost>;
let printed: () => string;
/** What the connection service holds. */
let held: Client | null;

/** A connection service that stores what it is given. */
function serviceIsActive(over: Record<string, unknown> = {}) {
  host.provide("nango-system", {
    providerConfigKeys: { googleOAuth: "google-oauth" },
    getNangoOAuthCallbackUrl: () => CALLBACK,
    getPrimarySavedNangoConnection: () => null,
    getNangoOAuth2IntegrationCredentials: async () => held,
    ensureNangoIntegration: async (input: EnsureInput) => {
      take(input);
      return "google-oauth";
    },
    ...over,
  });
}

function take({ credentials }: EnsureInput) {
  held = { clientId: credentials.client_id, clientSecret: credentials.client_secret };
}

/** As the service behaves when it is down: a read answers "nothing", a copy throws. */
const isDown = {
  getNangoOAuth2IntegrationCredentials: async () => null,
  ensureNangoIntegration: async () => {
    throw Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
  },
};

const refusesTheCopy = {
  ensureNangoIntegration: async () => {
    throw Object.assign(new Error("refused"), { status: 401 });
  },
};

const stored = () => host.rows.get("google_oauth") as Client | undefined;
const marker = () => host.rows.get("google_oauth_nango_sync") as { status: string; code?: string } | undefined;

/** What the setup page hands to its form. */
async function page() {
  const drawn = await GoogleOAuthConnectorSetupPage({
    packageId: "",
    slug: "",
    searchParams: {},
    ctx: { ...host.ctx, runtime: { publicBaseUrl: () => "https://app.example.test" } } as never,
  });
  type Node = { type?: unknown; props?: { children?: unknown } & Record<string, unknown> };
  const find = (node: unknown): Node["props"] | undefined => {
    if (Array.isArray(node)) return node.map(find).find(Boolean);
    const element = node as Node | null;
    return element?.type === "form" ? element.props : element?.props && find(element.props.children);
  };
  const form = find(drawn);
  return {
    ...(form?.administration as { clientId?: string; clientSecretSet: boolean }),
    status: (form?.status as { status: string }).status,
    detail: (form?.status as { detail?: string }).detail,
    callback: form?.nangoCallbackUri,
  };
}

function save(client: Client) {
  const form = new FormData();
  form.set("clientId", client.clientId ?? "");
  form.set("clientSecret", client.clientSecret ?? "");
  return saveGoogleOAuthConnectionAction(form);
}

const signInClient = () =>
  (host.providers.get("sign-in-client")?.impl as SignInClientProvider).readClient();

beforeEach(() => {
  host = createHost();
  held = null;
  printed = recordConsole();
  register(host.ctx);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("nothing is stored", () => {
  it("service not active: the page opens empty, and the first save lands as incomplete", async () => {
    expect(await page()).toMatchObject({ clientSecretSet: false, status: "not_connected", callback: undefined });
    expect(await signInClient()).toBeNull();

    expect(await save(NEW)).toEqual({ status: "incomplete" });

    expect(stored()).toMatchObject(NEW);
    expect(marker()).toMatchObject({ status: "failed", code: "service-not-active" });
    expect(await signInClient()).toEqual(NEW);
  });

  it("service down: the page opens empty, and the first save lands as incomplete, with the cause", async () => {
    serviceIsActive(isDown);
    expect(await page()).toMatchObject({ clientSecretSet: false, status: "incomplete", callback: CALLBACK });

    expect(await save(NEW)).toEqual({ status: "incomplete" });

    expect(stored()).toMatchObject(NEW);
    expect((await page()).detail).toContain("could not be reached");
    expect(await signInClient()).toEqual(NEW);
  });

  it("the service holds a client: it does not count, and it is not stored", async () => {
    held = OLD;
    serviceIsActive();
    expect(await page()).toMatchObject({ clientId: undefined, clientSecretSet: false, status: "incomplete" });
    expect(await signInClient()).toBeNull();

    await save({ clientId: "id-new" });

    expect(stored()?.clientId).toBe("id-new");
    expect(stored()?.clientSecret).toBeUndefined();
    expect(held).toEqual(OLD);
  });
});

describe("a client is stored", () => {
  beforeEach(() => host.rows.set("google_oauth", NEW));

  it("the service holds exactly that client: connected, also after a failed copy", async () => {
    host.rows.set("google_oauth_nango_sync", { status: "failed", code: "unreachable", at: "" });
    held = NEW;
    serviceIsActive();

    expect(await page()).toMatchObject({ clientId: "id-new", clientSecretSet: true, status: "connected" });
    expect(await signInClient()).toEqual(NEW);
  });

  it.each([
    ["is not active", () => {}, "is not active"],
    ["is down", () => serviceIsActive(isDown), "does not report the saved"],
    ["holds nothing", () => serviceIsActive(), "does not report the saved"],
    ["holds another id", () => ((held = { ...NEW, clientId: "id-old" }), serviceIsActive()), "does not report the saved"],
    ["holds another secret", () => ((held = { ...NEW, clientSecret: "secret-old" }), serviceIsActive()), "does not report the saved"],
    ["names no secret", () => ((held = { clientId: "id-new" }), serviceIsActive()), "does not report the saved"],
    [
      "throws",
      () =>
        serviceIsActive({
          getNangoOAuth2IntegrationCredentials: async () => {
            throw new Error("connect ECONNREFUSED");
          },
        }),
      "could not be read",
    ],
  ])("the service %s: the stored client counts, and the status is incomplete", async (_name, arrange, detail) => {
    arrange();

    const shown = await page();
    expect(shown).toMatchObject({ clientId: "id-new", clientSecretSet: true, status: "incomplete" });
    expect(shown.detail).toContain(detail);
    expect(await signInClient()).toEqual(NEW);
  });

  it("the service holds an older client: a blank secret keeps the stored one and copies it", async () => {
    held = OLD;
    serviceIsActive();

    expect(await save({ clientId: "id-new" })).toEqual({ status: "connected" });

    expect(stored()).toMatchObject(NEW);
    expect(held).toEqual(NEW);
  });

  it("the copy is refused: the new client counts, and saving again copies it", async () => {
    held = NEW;
    serviceIsActive(refusesTheCopy);
    const NEWER = { clientId: "id-new", clientSecret: "secret-newer" };

    expect(await save(NEWER)).toEqual({ status: "incomplete" });
    expect((await page()).detail).toContain("rejected this instance's API secret key");
    expect(await signInClient()).toEqual(NEWER);

    serviceIsActive();
    expect(await save({ clientId: "id-new" })).toEqual({ status: "connected" });
    expect(held).toEqual(NEWER);
    expect(marker()).toBeUndefined();
  });

  it("the copy is accepted, but the service names no secret: not confirmed", async () => {
    serviceIsActive({
      ensureNangoIntegration: async () => "google-oauth",
      getNangoOAuth2IntegrationCredentials: async () => ({ clientId: "id-new" }),
    });

    expect(await save(NEW)).toEqual({ status: "incomplete" });
    expect(marker()).toMatchObject({ code: "mirror-not-confirmed" });
  });

  it("the rows cannot be written: the save fails, and the previous client keeps its state", async () => {
    held = NEW;
    serviceIsActive();
    host.provide("@cinatra-ai/host:connector-config", {
      read: (id: string, fallback: unknown) => host.rows.get(id) ?? fallback,
      write: () => {
        throw new Error("store down");
      },
      delete: () => {},
    });

    await expect(save(OLD)).rejects.toThrow("Unable to save");

    expect(await page()).toMatchObject({ clientId: "id-new", status: "connected" });
  });

  it.each([
    [{ clientId: "id-newer" }, { clientId: "id-newer", clientSecret: "secret-new" }],
    [{ clientSecret: "secret-newer" }, { clientId: "id-new", clientSecret: "secret-newer" }],
    [{}, NEW],
  ])("a blank value keeps the stored one: %o", async (typed, expected) => {
    serviceIsActive();

    await save(typed);

    expect(stored()).toMatchObject(expected);
    expect(held).toEqual(expected);
  });
});

/** Copies that arrive when the test says so. */
function serviceWithSlowCopies(processes: ReturnType<typeof createHost>[]) {
  const arrivals: (() => void)[] = [];
  serviceIsActive({
    ensureNangoIntegration: (input: EnsureInput) =>
      new Promise((resolve) => {
        arrivals.push(() => {
          take(input);
          resolve("google-oauth");
        });
      }),
  });
  const service = host.providers.get("nango-system")?.impl;
  for (const process of processes) process.provide("nango-system", service);
  const copy = async (index: number) => {
    await vi.waitFor(() => expect(arrivals.length).toBeGreaterThan(index));
    return arrivals[index];
  };
  return Object.assign(copy, { started: () => arrivals.length });
}

describe("a copy is under way", () => {
  it("the stored client counts, and the status says that it is being stored", async () => {
    held = OLD;
    const copy = serviceWithSlowCopies([host]);
    const saving = save(NEW);
    const arrive = await copy(0);

    expect(await page()).toMatchObject({ clientId: "id-new", status: "incomplete" });
    expect((await page()).detail).toContain("being stored");
    expect(await signInClient()).toEqual(NEW);

    arrive();
    expect(await saving).toEqual({ status: "connected" });
  });

  it("two saves overlap: the newer client is copied last, and a blank secret keeps it", async () => {
    const copy = serviceWithSlowCopies([host]);
    const first = save(OLD);
    const arriveFirst = await copy(0);
    const second = save(NEW);
    // The secret is left blank while the older copy is still under way.
    const third = save({ clientId: "id-new" });
    await vi.waitFor(() => expect(stored()).toMatchObject(NEW));
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The next copy waits, or the older one could arrive after it.
    expect(copy.started()).toBe(1);

    arriveFirst();
    (await copy(1))();
    (await copy(2))();
    await Promise.all([first, second, third]);

    expect(stored()).toMatchObject(NEW);
    expect(held).toEqual(NEW);
    expect(marker()).toBeUndefined();
  });

  it("a read that began before a save does not bring the older client back", async () => {
    held = OLD;
    host.rows.set("google_oauth", OLD);
    let answer = () => {};
    let reads = 0;
    serviceIsActive({
      getNangoOAuth2IntegrationCredentials: () => {
        reads += 1;
        if (reads > 1) return Promise.resolve(held);
        return new Promise((resolve) => {
          answer = () => resolve(OLD);
        });
      },
    });
    const opening = page();
    await vi.waitFor(() => expect(reads).toBe(1));
    await save(NEW);
    answer();
    await opening;

    await save({ clientId: "id-new" });

    expect(stored()).toMatchObject(NEW);
    expect(held).toEqual(NEW);
  });

  it("a service that never answers stops neither this save nor the next one", async () => {
    vi.useFakeTimers();
    serviceIsActive({ ensureNangoIntegration: () => new Promise(() => {}) });
    const saving = save(OLD);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await saving).toEqual({ status: "incomplete" });
    expect(marker()).toMatchObject({ status: "failed", code: "unreachable" });

    serviceIsActive();
    expect(await save(NEW)).toEqual({ status: "connected" });
  });
});

describe("two processes of the application", () => {
  const status = async (client: ReturnType<typeof createGoogleOAuthClient>) => (await client.getStatus()).status;

  /** Both know the older client; each keeps its own reading of the rows. */
  async function twoProcesses() {
    vi.useFakeTimers({ toFake: ["Date"] });
    host.rows.set("google_oauth", OLD);
    held = OLD;
    const other = createHost(host.rows);
    const copy = serviceWithSlowCopies([host, other]);
    const [one, two] = [createGoogleOAuthClient(host.ctx), createGoogleOAuthClient(other.ctx)];
    await Promise.all([one.getSettings(), two.getSettings()]);
    return { one, two, copy, tenSecondsLater: () => vi.setSystemTime(Date.now() + 10_001) };
  }

  it.each(["the older copy arrives last", "the newer copy arrives last"])(
    "%s: the newer client stays stored, a different copy reads as incomplete, and saving again cures it",
    async (order) => {
      const { one, two, copy, tenSecondsLater } = await twoProcesses();
      const older = one.saveSettings({ clientId: "id-1", clientSecret: "secret-1" });
      const arriveOlder = await copy(0);
      const newer = two.saveSettings(NEW);
      const arriveNewer = await copy(1);
      if (order.startsWith("the older")) {
        arriveNewer();
        await newer;
        arriveOlder();
      } else {
        arriveOlder();
        await older;
        arriveNewer();
      }
      await Promise.all([older, newer]);

      expect(stored()).toMatchObject(NEW);
      const agrees = held?.clientId === "id-new";
      expect(agrees).toBe(!order.startsWith("the older"));
      expect(await status(two)).toBe(agrees ? "connected" : "incomplete");
      tenSecondsLater();
      expect(await status(one)).toBe(agrees ? "connected" : "incomplete");
      expect(await one.getSettings()).toMatchObject(NEW);

      const again = one.saveSettings({ clientId: "id-new" });
      (await copy(2))();
      await again;

      expect(stored()).toMatchObject(NEW);
      expect(held).toEqual(NEW);
      expect(await status(one)).toBe("connected");
      expect(await status(two)).toBe("connected");
    },
  );

  it("a blank secret, saved by a process that has not seen the newer client, does not bring the older one back", async () => {
    const { one, two, copy, tenSecondsLater } = await twoProcesses();
    const newer = two.saveSettings(NEW);
    (await copy(0))();
    await newer;

    // This process still shows the older client.
    const blank = one.saveSettings({ clientId: "id-old" });
    (await copy(1))();
    await blank;

    expect(stored()).toMatchObject(NEW);
    // It copied the client it knows, and the status shows it.
    expect(held).toEqual(OLD);
    expect(await status(two)).toBe("incomplete");
    tenSecondsLater();
    expect(await status(one)).toBe("incomplete");
  });

  it("a client typed in full is stored, also when this process believes that it is stored already", async () => {
    const { one, two, copy } = await twoProcesses();
    const newer = two.saveSettings(NEW);
    (await copy(0))();
    await newer;

    const typed = one.saveSettings(OLD);
    (await copy(1))();
    await typed;

    expect(stored()).toMatchObject(OLD);
    expect(held).toEqual(OLD);
  });

  it("the failure of one process does not hide that the copy of the other is in place", async () => {
    const { one, two, copy } = await twoProcesses();
    const newer = two.saveSettings(NEW);
    (await copy(0))();
    await newer;
    host.provide("nango-system", { ...(host.providers.get("nango-system")?.impl as object), ...refusesTheCopy });
    await one.saveSettings({ clientId: "id-old" });
    expect(marker()).toMatchObject({ status: "failed" });

    expect(await status(two)).toBe("connected");
  });
});
