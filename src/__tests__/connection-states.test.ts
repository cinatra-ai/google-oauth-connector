// One test per state of the stored client and its copy in the connection service,
// and what the setup page, the save, the status and the sign-in do in it. The real
// connection, the real save action and the real log line are used; only the host,
// the connection service and the drawn components are stand-ins.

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
import { getGoogleOAuthDeps } from "../deps";
import type { GoogleOAuthClient } from "../lib/google-oauth-client";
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

const unreadable = {
  getNangoOAuth2IntegrationCredentials: async () => {
    throw new Error("connect ECONNREFUSED");
  },
};

const refusesTheCopy = {
  ensureNangoIntegration: async () => {
    throw Object.assign(new Error("refused"), { status: 401 });
  },
};

const stored = () => host.rows.get("google_oauth") as Client | undefined;
const marker = () => host.rows.get("google_oauth_nango_sync") as { status: string; code?: string } | undefined;
const failed = () => host.rows.set("google_oauth_nango_sync", { status: "failed", code: "unreachable", at: "" });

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
const token = () => (getGoogleOAuthDeps() as GoogleOAuthClient).refreshAccessTokenIfNeeded();

beforeEach(() => {
  host = createHost();
  held = null;
  printed = recordConsole();
  register(host.ctx);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("nothing is stored", () => {
  it("service not active: the page opens, and the first save lands as incomplete", async () => {
    expect(await page()).toMatchObject({ clientSecretSet: false, status: "not_connected", callback: undefined });
    await expect(token()).rejects.toThrow("not available");

    expect(await save(NEW)).toEqual({ status: "incomplete" });

    expect(stored()).toMatchObject(NEW);
    expect(await page()).toMatchObject({ clientId: "id-new", clientSecretSet: true, status: "incomplete" });
    expect((await page()).detail).toContain("Activate the Nango connector");
    expect(await signInClient()).toEqual(NEW);
  });

  it("service unreadable: the page opens and says so, and both new values are saved", async () => {
    serviceIsActive({ ...unreadable, ...refusesTheCopy });
    expect(await page()).toMatchObject({ clientSecretSet: false, status: "incomplete", callback: CALLBACK });
    expect((await page()).detail).toContain("could not be read");
    // "None" would be a guess.
    await expect(signInClient()).rejects.toThrow("could not be read");

    expect(await save(NEW)).toEqual({ status: "incomplete" });

    expect(stored()).toMatchObject(NEW);
    expect(marker()).toMatchObject({ status: "failed", code: "secret-key-rejected" });
  });

  it("service unreadable: half a client is refused, and nothing is stored", async () => {
    serviceIsActive(unreadable);

    await expect(save({ clientId: "id-new" })).rejects.toThrow("Unable to save");

    expect(stored()).toBeUndefined();
    expect(marker()).toBeUndefined();
  });
});

describe("the copy is confirmed", () => {
  beforeEach(() => host.rows.set("google_oauth", OLD));

  it("the service holds the stored client: connected", async () => {
    serviceIsActive();
    expect(await save(NEW)).toEqual({ status: "connected" });

    expect(marker()).toBeUndefined();
    expect(held).toEqual(NEW);
    expect(await page()).toMatchObject({ clientId: "id-new", status: "connected" });
  });

  it("the client was changed in the service: the service counts, also for a blank secret", async () => {
    held = NEW;
    serviceIsActive();
    expect(await page()).toMatchObject({ clientId: "id-new", status: "connected" });

    await save({ clientId: "id-new" });

    expect(stored()).toMatchObject(NEW);
  });

  it.each([
    ["not active", () => {}],
    ["unreadable", () => serviceIsActive(unreadable)],
  ])("service %s: the stored client stands in, and the status is incomplete", async (_name, arrange) => {
    arrange();
    expect(await page()).toMatchObject({ clientId: "id-old", clientSecretSet: true, status: "incomplete" });
    expect(await signInClient()).toEqual(OLD);
  });
});

describe("the copy failed", () => {
  it("the service holds the previous client: the stored one counts, also for a blank secret", async () => {
    held = OLD;
    serviceIsActive(refusesTheCopy);

    expect(await save(NEW)).toEqual({ status: "incomplete" });
    expect(await page()).toMatchObject({ clientId: "id-new", status: "incomplete" });
    expect(await signInClient()).toEqual(NEW);

    await save({ clientId: "id-new" });
    expect(stored()).toMatchObject(NEW);
  });

  it("only the secret changed, and the service names no secret: still failed", async () => {
    held = { clientId: "id-old" };
    serviceIsActive(refusesTheCopy);

    expect(await save({ clientId: "id-old", clientSecret: "secret-new" })).toEqual({ status: "incomplete" });

    expect(await signInClient()).toEqual({ clientId: "id-old", clientSecret: "secret-new" });
  });

  it("the call succeeds, but the service names no secret: not confirmed", async () => {
    serviceIsActive({
      ensureNangoIntegration: async () => "google-oauth",
      getNangoOAuth2IntegrationCredentials: async () => ({ clientId: "id-new" }),
    });

    expect(await save(NEW)).toEqual({ status: "incomplete" });
    expect(marker()).toMatchObject({ code: "mirror-not-confirmed" });
  });

  it("the service holds the stored client by now: connected", async () => {
    host.rows.set("google_oauth", NEW);
    failed();
    held = NEW;
    serviceIsActive();

    expect(await page()).toMatchObject({ clientId: "id-new", status: "connected" });
  });

  it("the service is unreadable: the stored client counts, and a blank secret keeps it", async () => {
    host.rows.set("google_oauth", NEW);
    failed();
    serviceIsActive(unreadable);
    expect(await page()).toMatchObject({ clientId: "id-new", status: "incomplete" });

    await save({ clientId: "id-newer" });

    expect(stored()).toMatchObject({ clientId: "id-newer", clientSecret: "secret-new" });
  });

  it("puts nothing of the provider's error into the log, the rows or the answer", async () => {
    const error = Object.assign(new Error("sent secret-new", { cause: "secret-new" }), {
      name: "AxiosError client_secret=secret-new",
      code: "secret-new",
      status: 400,
    });
    serviceIsActive({
      ensureNangoIntegration: async () => {
        throw error;
      },
    });

    const answer = await save(NEW);

    expect(answer).toEqual({ status: "incomplete" });
    expect(printed()).toContain("code=request-rejected httpStatus=400 errorClass=other");
    expect(printed()).not.toContain("secret-new");
    expect(JSON.stringify([marker(), await page()])).not.toContain("secret-new");
  });
});

describe("a newer save is under way", () => {
  /** Copies that arrive when the test says so. */
  function serviceWithSlowCopies() {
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
    return async (index: number) => {
      await vi.waitFor(() => expect(arrivals.length).toBeGreaterThan(index));
      return arrivals[index];
    };
  }

  it("the copy is on its way: the stored client counts, and the status says so", async () => {
    held = OLD;
    const copy = serviceWithSlowCopies();
    const saving = save(NEW);
    const arrive = await copy(0);

    expect(await page()).toMatchObject({ clientId: "id-new", status: "incomplete" });
    expect((await page()).detail).toContain("being stored");
    expect(await signInClient()).toEqual(NEW);

    arrive();
    expect(await saving).toEqual({ status: "connected" });
  });

  it("a save lands while the service is being read: the answer from before it does not count", async () => {
    host.rows.set("google_oauth", OLD);
    held = OLD;
    let reads = 0;
    let answer = () => {};
    serviceIsActive({
      getNangoOAuth2IntegrationCredentials: () => {
        reads += 1;
        if (reads > 1) return Promise.resolve(held);
        return new Promise((resolve) => {
          answer = () => resolve(OLD);
        });
      },
    });
    const reading = signInClient();
    await vi.waitFor(() => expect(reads).toBe(1));
    await save(NEW);

    answer();

    expect(await reading).toEqual(NEW);
  });

  it("two saves overlap: the newer client is copied last, and a blank secret keeps it", async () => {
    const copy = serviceWithSlowCopies();
    const first = save(OLD);
    const arriveFirst = await copy(0);
    const second = save(NEW);

    arriveFirst();
    (await copy(1))();
    await Promise.all([first, second]);

    expect(held).toEqual(NEW);
    expect(marker()).toBeUndefined();
    expect(await signInClient()).toEqual(NEW);
  });

  it("the older copy of another process arrives last: the newer client is copied again", async () => {
    const copy = serviceWithSlowCopies();
    const first = save(OLD);
    const arriveFirst = await copy(0);
    // Another process of the application, on the same rows and the same service.
    register(host.ctx);
    const second = save(NEW);
    (await copy(1))();
    await second;
    expect(held).toEqual(NEW);

    arriveFirst();
    const again = await copy(2);
    // Meanwhile the service holds the older client; it must not count.
    expect(held).toEqual(OLD);
    expect(await signInClient()).toEqual(NEW);
    again();
    await first;

    expect(held).toEqual(NEW);
    expect(marker()).toBeUndefined();
  });

  it("the older copy fails: the failure is not that of the newer client", async () => {
    let calls = 0;
    let fail = () => {};
    serviceIsActive({
      ensureNangoIntegration: (input: EnsureInput) => {
        calls += 1;
        if (calls > 1) return Promise.resolve(take(input)).then(() => "google-oauth");
        return new Promise((_resolve, reject) => {
          fail = () => reject(new Error("refused"));
        });
      },
    });
    const first = save(OLD);
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = save(NEW);
    fail();
    await Promise.all([first, second]);

    expect(stored()).toMatchObject(NEW);
    expect(held).toEqual(NEW);
    expect(marker()).toBeUndefined();
  });
});

describe("the stored rows cannot be written", () => {
  it("the save fails, and the previous client keeps its state", async () => {
    host.rows.set("google_oauth", OLD);
    held = OLD;
    serviceIsActive();
    host.provide("@cinatra-ai/host:connector-config", {
      read: (id: string, fallback: unknown) => host.rows.get(id) ?? fallback,
      write: (id: string, value: unknown) => {
        if (id === "google_oauth") throw new Error("store down");
        host.rows.set(id, value);
      },
      delete: (id: string) => void host.rows.delete(id),
    });

    await expect(save(NEW)).rejects.toThrow("Unable to save");

    expect(await page()).toMatchObject({ clientId: "id-old", status: "connected" });
  });
});
