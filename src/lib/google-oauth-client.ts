import type { ExtensionHostContext, NangoSystemSurface } from "@cinatra-ai/sdk-extensions";
import { configuration, readSettings, readStoredClient, SETTINGS_KEY, type StoredClient } from "./stored-client";

const SYNC_MARKER_KEY = "google_oauth_nango_sync";
const CONNECTION_KEY = "googleOAuth";
export type GoogleOAuthStatus = {
  status: "connected" | "incomplete" | "not_connected";
  accountEmail?: string;
  detail?: string;
};

/**
 * The last copy to the connection service. It only gives the cause: whether the
 * service holds the stored client is decided by comparing the two, so a row left
 * behind is harmless. It holds a classified code, never text of the provider,
 * because such text can echo a credential.
 */
type SyncMarker =
  | { status: "pending"; at: string }
  | { status: "failed"; code: NangoSyncFailureCode; at: string };

const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.settings.basic",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/userinfo.email",
].join(",");

/** The classified cause of a failed copy. Stable: it is stored. */
export type NangoSyncFailureCode =
  | "secret-key-rejected"
  | "unreachable"
  | "service-unavailable"
  | "request-rejected"
  | "service-not-configured"
  | "service-not-active"
  | "mirror-not-confirmed"
  | "unknown";

/** Socket, DNS and undici codes that mean the server was never reached. */
const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** The HTTP status an axios-shaped or fetch-shaped error carries, or null. */
function readHttpStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as {
    response?: { status?: unknown };
    status?: unknown;
    statusCode?: unknown;
  };
  for (const value of [candidate.response?.status, candidate.status, candidate.statusCode]) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function isTransportFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  // axios puts the socket code on `.code`; Node fetch puts it on `.cause.code`.
  const direct = (error as Error & { code?: unknown }).code;
  const causal = (error as Error & { cause?: { code?: unknown } }).cause?.code;
  if (typeof direct === "string" && UNREACHABLE_CODES.has(direct)) return true;
  if (typeof causal === "string" && UNREACHABLE_CODES.has(causal)) return true;
  return error instanceof TypeError && /fetch failed/i.test(error.message);
}

/**
 * The cause of a failed copy. A 401 or 403 means that the connection service
 * does not accept the secret key of this instance: it is not the key of the
 * environment, or (bundled local Nango) it is not a UUID v4.
 */
export function classifyNangoSyncFailure(error: unknown): NangoSyncFailureCode {
  const status = readHttpStatus(error);
  if (status === 401 || status === 403) return "secret-key-rejected";
  if (status !== null && status >= 500) return "service-unavailable";
  if (status !== null && status >= 400) return "request-rejected";
  if (isTransportFailure(error)) return "unreachable";
  return "unknown";
}

const SAVED_LOCALLY_SUFFIX =
  "Your Google OAuth client ID and secret are saved on this instance — nothing was lost. " +
  "Google sign-in and Gmail/Calendar access stay unavailable until the connection service has " +
  "the client, so save again once the cause above is fixed.";

/** The same for an instance that already has a connected Google account. */
const SAVED_LOCALLY_SUFFIX_WITH_CONNECTION =
  "Your Google OAuth client ID and secret are saved on this instance — nothing was lost. The " +
  "already-connected Google account keeps working with the client it was connected with, so the " +
  "client you just saved is not in effect yet; save again once the cause above is fixed.";

/** What the setup page says about a failed copy. Fixed text per code. */
export function describeNangoSyncFailure(
  code: NangoSyncFailureCode,
  options?: { hasConnectedAccount?: boolean },
): string {
  const cause = {
    // The mismatch comes first. The usual cause is a valid key that belongs to
    // another environment, for example after a reset of the connection service.
    "secret-key-rejected":
      "The connection service (Nango) rejected this instance's API secret key, so the Google OAuth " +
      "client could not be stored there. This secret key does not match your Nango environment's " +
      "secret key. If you reset Nango, re-copy the environment's secret key into NANGO_SECRET_KEY. " +
      "(The bundled local Nango also requires a UUID v4, which only matters if the value is malformed.)",
    unreachable:
      "The connection service (Nango) could not be reached, so the Google OAuth client could not be " +
      "stored there. Check that the Nango server is running and that NANGO_SERVER_URL points at it.",
    "service-unavailable":
      "The connection service (Nango) returned a server error, so the Google OAuth client could not " +
      "be stored there. Check the Nango server logs.",
    "request-rejected":
      "The connection service (Nango) rejected the integration request, so the Google OAuth client " +
      "could not be stored there. Check the Nango server logs for the rejected request.",
    "service-not-configured":
      "This instance has no connection service (Nango) configured, so there was nowhere to store the " +
      "Google OAuth client. Set NANGO_SECRET_KEY to the secret key of your Nango environment (and " +
      "NANGO_SERVER_URL if you run your own Nango server).",
    "service-not-active":
      "The connection service (Nango) is not active on this instance, so the Google OAuth client " +
      "could not be stored there. Activate the Nango connector.",
    "mirror-not-confirmed":
      "The connection service (Nango) accepted the request but does not report the saved Google OAuth " +
      "client, so the client cannot be confirmed as stored. Check the Nango server logs and the " +
      "integration registered for this instance.",
    unknown:
      "The Google OAuth client could not be stored in the connection service (Nango). Check the " +
      "Nango server logs.",
  }[code];
  return `${cause} ${
    options?.hasConnectedAccount ? SAVED_LOCALLY_SUFFIX_WITH_CONNECTION : SAVED_LOCALLY_SUFFIX
  }`;
}

type HeldClient = Partial<StoredClient>;

const COPY_PENDING_DETAIL =
  "Your Google OAuth client ID and secret are saved on this instance and are being stored in the " +
  "connection service (Nango). If this message stays, save again.";

const SERVICE_UNREADABLE_DETAIL =
  "The connection service (Nango) could not be read, so its Google OAuth client cannot be checked. " +
  "Check that the Nango server is running and that this instance uses its secret key.";

/** The error classes a log line may name. */
const LOGGED_ERROR_CLASSES = new Set(["AbortError", "AxiosError", "Error", "TimeoutError", "TypeError"]);

/** Logs the code, the HTTP status and the error class. Never the message, and
 * never a class that is not listed: both are writable, so both can be text of
 * the provider's response, with a credential in it. */
function logSyncFailure(error: unknown, code: NangoSyncFailureCode): void {
  const status = readHttpStatus(error);
  const name = error instanceof Error ? error.name : typeof error;
  const errorClass = !(error instanceof Error) || LOGGED_ERROR_CLASSES.has(name) ? name : "other";
  console.warn(
    "[google-oauth-connector] the Google OAuth client was saved locally, but the " +
      `connection-service (Nango) sync did not complete: code=${code}` +
      (status === null ? "" : ` httpStatus=${status}`) +
      ` errorClass=${errorClass}`,
  );
}

function matches(pair: StoredClient, held: HeldClient | null | undefined) {
  return held?.clientId === pair.clientId && held.clientSecret === pair.clientSecret;
}

async function timed<T>(operation: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(Object.assign(new Error(), { name: "TimeoutError" }));
    }, ms);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Use the same deadline for the page and for verification inside a copy.
function readService<T>(read: () => T | Promise<T>) {
  return timed(Promise.resolve().then(read), 10_000);
}

function readCredentials(service: NangoSystemSurface) {
  return readService(() => service.getNangoOAuth2IntegrationCredentials(service.providerConfigKeys.googleOAuth));
}

function callbackUri(service: NangoSystemSurface | undefined) {
  return readService(() => service?.getNangoOAuthCallbackUrl()).catch(() => undefined);
}

// The server entry owns one queue across registrations. A rejected store write
// belongs to its caller, and must not prevent the next save.
let tail = Promise.resolve();
function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const result = tail.then(work);
  tail = result.then(() => {}, () => {});
  return result;
}

export type SaveResult =
  | { refusal: "both-required" | "id-mismatch"; status?: never }
  | { status: "connected" | "incomplete"; refusal?: never };

export function createGoogleOAuthClient(ctx: Pick<ExtensionHostContext, "capabilities">) {
  function service() {
    return ctx.capabilities.resolveProviders("nango-system")[0]?.impl as NangoSystemSurface | undefined;
  }

  function record(marker: SyncMarker | null) {
    try {
      if (marker) configuration(ctx).write(SYNC_MARKER_KEY, marker);
      else configuration(ctx).delete(SYNC_MARKER_KEY);
    } catch (error) {
      // The client is already stored. Losing diagnostics must not undo the copy.
      logSyncFailure(error, "unknown");
    }
  }

  function readMarker() {
    try {
      return configuration(ctx).read<SyncMarker | null>(SYNC_MARKER_KEY, null);
    } catch (error) {
      logSyncFailure(error, "unknown");
      return null;
    }
  }

  async function getSetup() {
    const settings = readSettings(ctx);
    const pair = readStoredClient(ctx, settings);
    const nango = service();
    const [savedConnection, nangoCallbackUri, verification] = await Promise.all([
      readService(() => nango?.getPrimarySavedNangoConnection(CONNECTION_KEY, { scope: "app" }))
        .catch(() => undefined),
      callbackUri(nango),
      pair && nango
        ? readCredentials(nango).then(
            held => matches(pair, held) ? "match" : "mismatch",
            () => "unreadable",
          )
        : undefined,
    ]);
    const incomplete = (detail: string): GoogleOAuthStatus => ({
      status: "incomplete",
      accountEmail: savedConnection?.email,
      detail,
    });

    function status(): GoogleOAuthStatus {
      if (pair && !nango) return incomplete(describeNangoSyncFailure("service-not-active"));
      if (verification && verification !== "match") {
        const last = readMarker();
        if (last?.status === "pending") return incomplete(COPY_PENDING_DETAIL);
        if (!last && verification === "unreadable") return incomplete(SERVICE_UNREADABLE_DETAIL);
        return incomplete(describeNangoSyncFailure(last?.code ?? "mirror-not-confirmed", {
          hasConnectedAccount: Boolean(savedConnection),
        }));
      }
      if (savedConnection) {
        return {
          status: "connected",
          accountEmail: savedConnection.email,
          detail: `Connected${savedConnection.displayName ? ` as ${savedConnection.displayName}` : ""}.`,
        };
      }
      if (pair) return { status: "connected", detail: "Google OAuth is configured for Cinatra." };
      if (settings.clientId || settings.clientSecret || settings.redirectUri) {
        return incomplete(
          "Save the Google OAuth client values and connect a Google account to enable Gmail and Calendar access.",
        );
      }
      return { status: "not_connected" };
    }

    return {
      administration: { clientId: settings.clientId, clientSecretSet: Boolean(settings.clientSecret) },
      status: status(),
      nangoCallbackUri,
    };
  }

  // Re-read inside the queue so that an intervening save also wins over a repair.
  function landedLate(sent: StoredClient) {
    void enqueue(async () => {
      const current = readStoredClient(ctx);
      if (current && !matches(current, sent)) await copy(current);
    }).catch(error => logSyncFailure(error, "unknown"));
  }

  async function mirror(pair: StoredClient): Promise<NangoSyncFailureCode | null> {
    const nango = service();
    if (!nango) return "service-not-active";
    let expired = false;
    const request = nango.ensureNangoIntegration({
      provider: "google",
      providerConfigKey: nango.providerConfigKeys.googleOAuth,
      displayName: "Cinatra Google OAuth",
      credentials: {
        type: "OAUTH2",
        client_id: pair.clientId,
        client_secret: pair.clientSecret,
        scopes: GOOGLE_SCOPES,
      },
    });
    // The service may have stored the client even if the response failed.
    const verified = request.then(
      async (outcome): Promise<NangoSyncFailureCode | null> => {
        if (expired) {
          landedLate(pair);
          return null;
        }
        if (outcome === null) return "service-not-configured";
        return matches(pair, await readCredentials(nango)) ? null : "mirror-not-confirmed";
      },
      error => {
        if (!expired) throw error;
        landedLate(pair);
        logSyncFailure(error, classifyNangoSyncFailure(error));
        return null;
      },
    );
    return timed(verified, 30_000, () => { expired = true; });
  }

  async function copy(pair: StoredClient): Promise<SaveResult> {
    record({ status: "pending", at: new Date().toISOString() });
    let code: NangoSyncFailureCode | null;
    try {
      code = await mirror(pair);
    } catch (error) {
      code = classifyNangoSyncFailure(error);
      logSyncFailure(error, code);
    }
    record(code ? { status: "failed", code, at: new Date().toISOString() } : null);
    return { status: code ? "incomplete" : "connected" };
  }

  function saveSettings(input: HeldClient) {
    const clientId = input.clientId?.trim();
    const clientSecret = input.clientSecret?.trim();
    return enqueue<SaveResult>(async () => {
      const settings = readSettings(ctx);
      if (clientId && clientSecret) {
        const pair = { clientId, clientSecret };
        const redirectUri = settings.redirectUri ?? await callbackUri(service());
        configuration(ctx).write(SETTINGS_KEY, { ...pair, redirectUri });
        return copy(pair);
      }
      if (clientSecret) return { refusal: "both-required" };
      if (clientId && clientId !== settings.clientId) return { refusal: "id-mismatch" };
      const stored = readStoredClient(ctx, settings);
      if (!stored) return { refusal: "both-required" };
      return copy(stored);
    });
  }

  return { getSetup, saveSettings };
}
