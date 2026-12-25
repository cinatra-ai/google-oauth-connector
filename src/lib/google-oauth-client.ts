// The Google OAuth connection of this instance: the stored OAuth client, its
// copy in the connection service (Nango), the connection status, and the
// access tokens for calls to the Google APIs.
//
// `register(ctx)` creates it once per activation. Creating it reads nothing;
// every member looks its host service up when it is called.
//
// Stored rows, in the host's connector configuration:
//   google_oauth             client id, client secret, redirect address, and the
//                            revision of the save that wrote them
//   google_oauth_nango_sync  the copy to the connection service, while it is
//                            pending or after it failed; no row once confirmed
//
// Which client counts:
//   no copy row     the service's client; the stored one while the service is
//                   not active, cannot be read or holds none
//   pending/failed  the stored client, until the service is seen to hold it
// The status is "incomplete" with the cause in every state in which the service
// is not known to hold the client. Access tokens come from the saved connection
// in the service and do not depend on these rows.

import type {
  ExtensionHostContext,
  HostConnectorConfigService,
  NangoSystemSurface,
} from "@cinatra-ai/sdk-extensions";

const PACKAGE_NAME = "@cinatra-ai/google-oauth-connector";
const SETTINGS_KEY = "google_oauth";
const SYNC_MARKER_KEY = "google_oauth_nango_sync";
const CONNECTION_KEY = "googleOAuth";

export type GoogleOAuthSettings = {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
};

export type GoogleOAuthStatus = {
  status: "connected" | "incomplete" | "not_connected";
  accountEmail?: string;
  detail?: string;
};

/** The stored row. Every save writes a revision of its own. */
type StoredClient = GoogleOAuthSettings & { revision?: string };

type AccessTokenOptions = { userId?: string; connectorKey?: string };

/**
 * The stored client is not confirmed in the connection service. The marker has a
 * row of its own, so recording a failure never rewrites the credentials. It
 * holds a classified code, never text of the provider, because such text can
 * echo a credential.
 *
 * It counts only until the service is seen to hold the stored client, so a
 * marker left behind is harmless.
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

type HeldClient = { clientId?: string; clientSecret?: string };

type CompleteClient = { clientId: string; clientSecret: string };

function isComplete<T extends HeldClient>(client: T): client is T & CompleteClient {
  return Boolean(client.clientId && client.clientSecret);
}

const COPY_PENDING_DETAIL =
  "Your Google OAuth client ID and secret are saved on this instance and are being stored in the " +
  "connection service (Nango). If this message stays, save again.";

const SERVICE_UNREADABLE_DETAIL =
  "The connection service (Nango) could not be read, so its Google OAuth client cannot be checked. " +
  "Check that the Nango server is running and that this instance uses its secret key.";

/**
 * Does the connection service hold the client that is stored here? The
 * comparison takes the stored row, never the resolved settings: those prefer
 * the connection service, so it would be compared with itself.
 *
 * A service that names no secret confirms nothing: a failed change of the
 * secret alone would read as confirmed.
 */
function serviceHoldsStoredClient(
  stored: GoogleOAuthSettings,
  held: HeldClient | null | undefined,
): boolean {
  return isComplete(stored) && held?.clientId === stored.clientId && held?.clientSecret === stored.clientSecret;
}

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

export function createGoogleOAuthClient(ctx: Pick<ExtensionHostContext, "capabilities">) {
  function config(): HostConnectorConfigService {
    const provider = ctx.capabilities.resolveProviders("@cinatra-ai/host:connector-config")[0];
    if (!provider) {
      throw new Error(`${PACKAGE_NAME}: the host service for the connector configuration is not registered.`);
    }
    return provider.impl as HostConnectorConfigService;
  }

  /** The connection service, or null while its connector is not active. */
  function nangoOrNull(): NangoSystemSurface | null {
    const provider = ctx.capabilities.resolveProviders("nango-system")[0];
    return (provider?.impl as NangoSystemSurface | undefined) ?? null;
  }

  function nango(): NangoSystemSurface {
    const surface = nangoOrNull();
    if (!surface) throw new Error(`${PACKAGE_NAME}: the connection service is not available.`);
    return surface;
  }

  const readStored = (): StoredClient => config().read<StoredClient>(SETTINGS_KEY, {});
  const readMarker = () => config().read<SyncMarker | null>(SYNC_MARKER_KEY, null);
  const now = () => new Date().toISOString();

  function writeMarker(marker: SyncMarker | null): void {
    if (marker) config().write(SYNC_MARKER_KEY, marker);
    else config().delete(SYNC_MARKER_KEY);
  }

  const redirectUriOf = (stored: StoredClient) =>
    stored.redirectUri ?? nangoOrNull()?.getNangoOAuthCallbackUrl();

  /** What the connection service holds. It never throws. */
  async function readService(): Promise<{ state: "read" | "inactive" | "unreadable"; held: HeldClient | null }> {
    const service = nangoOrNull();
    if (!service) return { state: "inactive", held: null };
    try {
      const held = await service.getNangoOAuth2IntegrationCredentials(service.providerConfigKeys.googleOAuth);
      return { state: "read", held };
    } catch {
      return { state: "unreadable", held: null };
    }
  }

  /** The client that counts, and why. See the table at the top. */
  async function resolveClient() {
    let service: Awaited<ReturnType<typeof readService>>;
    let stored = readStored();
    let revision: string | undefined;
    do {
      // Again when a save landed meanwhile: the answer is then the one before it.
      revision = stored.revision;
      service = await readService();
      stored = readStored();
    } while (stored.revision !== revision);

    const marker = readMarker();
    const unconfirmed = marker && !serviceHoldsStoredClient(stored, service.held) ? marker : null;
    const { clientId, clientSecret } =
      !unconfirmed && service.held && isComplete(service.held) ? service.held : stored;
    const settings: GoogleOAuthSettings = { clientId, clientSecret, redirectUri: redirectUriOf(stored) };
    return { settings, unconfirmed, serviceState: service.state };
  }

  /** Rejects when neither the service nor the stored row can tell the client:
   * "none" would be a guess. */
  async function getSettings(): Promise<GoogleOAuthSettings> {
    const { settings, serviceState } = await resolveClient();
    if (serviceState === "unreadable" && !isComplete(settings)) {
      throw new Error(`${PACKAGE_NAME}: the connection service could not be read.`);
    }
    return settings;
  }

  async function getStatus(): Promise<GoogleOAuthStatus> {
    const { settings, unconfirmed, serviceState } = await resolveClient();
    // The connection of the instance only, never a person's own.
    const savedConnection = nangoOrNull()?.getPrimarySavedNangoConnection(CONNECTION_KEY, { scope: "app" });
    const hasConnectedAccount = Boolean(savedConnection);
    const incomplete = (detail: string): GoogleOAuthStatus => ({
      status: "incomplete",
      accountEmail: savedConnection?.email,
      detail,
    });

    // Before every "connected": an instance with a connected account whose new
    // client did not reach the service must say so. A stale marker is ignored
    // here, not removed; the next successful save removes it.
    if (unconfirmed) {
      return incomplete(
        unconfirmed.status === "pending"
          ? COPY_PENDING_DETAIL
          : describeNangoSyncFailure(unconfirmed.code, { hasConnectedAccount }),
      );
    }
    if (serviceState === "unreadable") return incomplete(SERVICE_UNREADABLE_DETAIL);
    if (serviceState === "inactive" && isComplete(settings)) {
      return incomplete(describeNangoSyncFailure("service-not-active"));
    }
    if (savedConnection) {
      return {
        status: "connected",
        accountEmail: savedConnection.email,
        detail: `Connected${savedConnection.displayName ? ` as ${savedConnection.displayName}` : ""}.`,
      };
    }
    if (isComplete(settings)) {
      return { status: "connected", detail: "Google OAuth is configured for Cinatra." };
    }
    if (settings.clientId || settings.clientSecret || settings.redirectUri) {
      return incomplete(
        "Save the Google OAuth client values and connect a Google account to enable Gmail and Calendar access.",
      );
    }
    return { status: "not_connected" };
  }

  /** Copies the client to the connection service. Returns the failure code, or
   * null when the service is confirmed to hold the client. */
  async function mirrorClient(settings: CompleteClient): Promise<NangoSyncFailureCode | null> {
    const service = nangoOrNull();
    if (!service) return "service-not-active";
    try {
      const outcome = await service.ensureNangoIntegration({
        provider: "google",
        providerConfigKey: service.providerConfigKeys.googleOAuth,
        displayName: "Cinatra Google OAuth",
        credentials: {
          type: "OAUTH2",
          client_id: settings.clientId,
          client_secret: settings.clientSecret,
          scopes: GOOGLE_SCOPES,
        },
      });
      // null without any call: this instance has no connection service set up.
      if (outcome === null) return "service-not-configured";
      // A resolved call is no proof: the gateway takes some rejections for a
      // success. So the client is read back.
      const held = await service.getNangoOAuth2IntegrationCredentials(service.providerConfigKeys.googleOAuth);
      return serviceHoldsStoredClient(settings, held) ? null : "mirror-not-confirmed";
    } catch (error) {
      const code = classifyNangoSyncFailure(error);
      logSyncFailure(error, code);
      return code;
    }
  }

  /**
   * Copies the stored client until the newest one is in the service, and records
   * the outcome for that one only. An older copy can arrive after a newer one,
   * from another process of the application; the newest is then copied again, or
   * a blank secret saved later would put the older client back.
   */
  async function copyNewestClient(): Promise<void> {
    // Not pending: the copy of another save took this client along.
    while (readMarker()?.status === "pending") {
      const attempt = readStored();
      if (!isComplete(attempt)) return writeMarker(null);
      const code = await mirrorClient(attempt);
      if (readStored().revision === attempt.revision) {
        writeMarker(code ? { status: "failed", code, at: now() } : null);
        return;
      }
      writeMarker({ status: "pending", at: now() });
    }
  }

  /** One copy at a time, so that the copies of this process keep their order. */
  let copies: Promise<void> = Promise.resolve();
  function queueCopy(): Promise<void> {
    copies = copies.then(copyNewestClient).catch((error) => {
      // The marker stays pending, so the stored client keeps counting.
      logSyncFailure(error, "unknown");
    });
    return copies;
  }

  /**
   * Saves the client. A blank value keeps the one the page shows. The values are
   * stored first and copied to the connection service after that, so a service
   * that fails never costs the person what they typed. A failed copy does not
   * throw: the save has landed, and the status says what is missing.
   */
  async function saveSettings(input: GoogleOAuthSettings): Promise<GoogleOAuthSettings> {
    const clientId = input.clientId?.trim();
    const clientSecret = input.clientSecret?.trim();
    // Both values given: nothing has to be read from the service first.
    const kept = clientId && clientSecret ? null : await getSettings();
    const next: GoogleOAuthSettings = {
      redirectUri: input.redirectUri?.trim() || redirectUriOf(readStored()),
      clientId: clientId || kept?.clientId,
      clientSecret: clientSecret || kept?.clientSecret,
    };
    // The marker goes first: a new client without one would count as confirmed.
    const previous = readMarker();
    writeMarker(isComplete(next) ? { status: "pending", at: now() } : null);
    try {
      config().write(SETTINGS_KEY, { ...next, revision: crypto.randomUUID() } satisfies StoredClient);
    } catch (error) {
      writeMarker(previous);
      throw error;
    }
    await queueCopy();
    return next;
  }

  /** A fresh access token: of the person when one is named, else of the instance. */
  async function refreshAccessTokenIfNeeded(input?: AccessTokenOptions) {
    const service = nango();
    const connectorKey = input?.connectorKey ?? CONNECTION_KEY;
    const scope = input?.userId
      ? ({ scope: "user", userId: input.userId } as const)
      : ({ scope: "app" } as const);
    const savedConnection =
      service.getPrimarySavedNangoConnection(connectorKey, scope) ??
      service.getPrimarySavedNangoConnection(CONNECTION_KEY, scope);
    if (!savedConnection) {
      throw new Error("Google OAuth is not connected.");
    }
    const connection = await service.getNangoConnection(
      savedConnection.providerConfigKey ?? service.providerConfigKeys.googleOAuth,
      savedConnection.connectionId,
      { forceRefresh: true, refreshToken: true },
    );
    const credentials = connection?.credentials as
      | { type?: string; access_token?: string; refresh_token?: string; expires_at?: string | Date }
      | undefined;
    if (credentials?.type !== "OAUTH2" || !credentials.access_token) {
      throw new Error("Unable to load the Google OAuth access token from Nango.");
    }
    const expiresAt = credentials.expires_at;
    return {
      accessToken: credentials.access_token,
      refreshToken: credentials.refresh_token,
      tokenExpiresAt: expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt,
      accountEmail: connection?.end_user?.email ?? savedConnection.email,
    };
  }

  /**
   * One request to a Google API. `signal` rides on the request, so a caller that
   * limits its own work in time can cancel it. An already aborted signal starts
   * neither the token refresh nor the request.
   */
  async function apiFetch<T>(
    input: { url: string; method?: string; body?: unknown },
    options?: AccessTokenOptions & { signal?: AbortSignal },
  ): Promise<T> {
    options?.signal?.throwIfAborted();
    const { accessToken } = await refreshAccessTokenIfNeeded(options);
    const response = await fetch(input.url, {
      method: input.method ?? "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(input.body ? { "Content-Type": "application/json" } : {}),
      },
      body: input.body ? JSON.stringify(input.body) : undefined,
      cache: "no-store",
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const payload = (await response.json().catch(() => null)) as T & { error?: { message?: string } };
    // An abort while the body was being read must not look like an empty answer.
    options?.signal?.throwIfAborted();
    if (!response.ok) {
      throw new Error(payload?.error?.message ?? "Google API request failed.");
    }
    return payload;
  }

  /**
   * Is an OAuth client configured? Answers with a state only, never with a
   * value. A source that cannot be read is "unknown", never "absent".
   */
  async function readConfigurationPresence(): Promise<{ state: "present" | "absent" | "unknown" }> {
    let remote: "present" | "absent" | "unknown" = "unknown";
    try {
      const service = nangoOrNull();
      const answer = await service?.readNangoOAuthClientConfigurationPresence?.(
        service.providerConfigKeys.googleOAuth,
        async () => service.getNangoSettings(),
      );
      if (answer?.state === "present" || answer?.state === "absent") remote = answer.state;
    } catch {
      // Stays unknown.
    }
    if (remote === "present") return { state: "present" };
    try {
      const { clientId, clientSecret } = readStored();
      return { state: clientId?.trim() && clientSecret?.trim() ? "present" : remote };
    } catch {
      return { state: "unknown" };
    }
  }

  return {
    getSettings,
    getStatus,
    saveSettings,
    /** Undefined while the connection service is not active. */
    getOAuthCallbackUrl: () => nangoOrNull()?.getNangoOAuthCallbackUrl(),
    refreshAccessTokenIfNeeded,
    apiFetch,
    readConfigurationPresence,
  };
}

export type GoogleOAuthClient = ReturnType<typeof createGoogleOAuthClient>;
