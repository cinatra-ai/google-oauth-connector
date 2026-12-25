// The Google OAuth connection of this instance: the stored OAuth client, its
// copy in the connection service (Nango), the connection status, and the
// access tokens for calls to the Google APIs.
//
// `register(ctx)` creates it once per activation. Creating it reads nothing;
// every member looks its host service up when it is called.
//
// Stored rows, in the host's connector configuration:
//   google_oauth             client id, client secret, redirect address
//   google_oauth_nango_sync  the last failed copy to the connection service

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

type AccessTokenOptions = { userId?: string; connectorKey?: string };

/**
 * The outcome of the last failed copy to the connection service. It has a row
 * of its own, so recording a failure never rewrites the credentials and can
 * never lose those of a save that ran at the same time. It holds a classified
 * code, never text of the provider, because such text can echo a credential.
 *
 * It is a hint: the status believes it only while the connection service really
 * does not hold the stored client, so a marker left behind is harmless.
 */
type SyncMarker = { status: "failed"; code: NangoSyncFailureCode; at: string };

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

/**
 * Does the connection service hold the client that is stored here? The
 * comparison takes the stored row, never the resolved settings: those prefer
 * the connection service, so it would be compared with itself.
 *
 * The secret counts only when the connection service returns one. Where it did
 * not, a failed change of the secret alone would read as confirmed; the
 * alternative is a failure message after every save.
 */
function serviceHoldsStoredClient(
  stored: GoogleOAuthSettings,
  held: { clientId?: string; clientSecret?: string } | null | undefined,
): boolean {
  if (!stored.clientId || !held?.clientId) return false;
  if (held.clientId !== stored.clientId) return false;
  return held.clientSecret === undefined ? true : held.clientSecret === stored.clientSecret;
}

/** Logs the code, the HTTP status and the error class. Never the message: it
 * can be text of the provider's response, with a credential in it. */
function logSyncFailure(error: unknown, code: NangoSyncFailureCode): void {
  const status = readHttpStatus(error);
  console.warn(
    "[google-oauth-connector] the Google OAuth client was saved locally, but the " +
      `connection-service (Nango) sync did not complete: code=${code}` +
      (status === null ? "" : ` httpStatus=${status}`) +
      ` errorClass=${error instanceof Error ? error.name : typeof error}`,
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

  const readStored = (): GoogleOAuthSettings => config().read<GoogleOAuthSettings>(SETTINGS_KEY, {});

  function readMarker(): SyncMarker | null {
    const marker = config().read<SyncMarker | null>(SYNC_MARKER_KEY, null);
    return marker?.status === "failed" ? marker : null;
  }

  /** The settings, and the inputs the status needs, in one read of the service. */
  async function resolveSettings() {
    // Without the connection service the stored row answers.
    const service = nangoOrNull();
    const held = service
      ? await service.getNangoOAuth2IntegrationCredentials(service.providerConfigKeys.googleOAuth)
      : null;
    const stored = readStored();
    const marker = readMarker();

    // A recorded failure that the live state does not contradict: the last save
    // never reached the service, which still holds the previous client.
    const serviceIsStale = Boolean(marker) && !serviceHoldsStoredClient(stored, held);

    const settings: GoogleOAuthSettings = {
      // The service is the source; the stored row stands in for it. While the
      // service is stale the stored row wins: otherwise the form would show the
      // previous client id, and saving again with a blank secret would put the
      // previous secret back.
      clientId: serviceIsStale ? stored.clientId : (held?.clientId ?? stored.clientId),
      clientSecret: serviceIsStale ? stored.clientSecret : (held?.clientSecret ?? stored.clientSecret),
      redirectUri: stored.redirectUri ?? service?.getNangoOAuthCallbackUrl(),
    };
    return { settings, marker, serviceIsStale };
  }

  async function getSettings(): Promise<GoogleOAuthSettings> {
    return (await resolveSettings()).settings;
  }

  async function getStatus(): Promise<GoogleOAuthStatus> {
    const { settings, marker, serviceIsStale } = await resolveSettings();
    // The connection of the instance only, never a person's own.
    const savedConnection = nango().getPrimarySavedNangoConnection(CONNECTION_KEY, { scope: "app" });

    // Before every "connected": an instance with a connected account whose new
    // client did not reach the service must say so. A stale marker is ignored
    // here, not removed; the next successful save removes it.
    if (marker && serviceIsStale) {
      return {
        status: "incomplete",
        accountEmail: savedConnection?.email,
        detail: describeNangoSyncFailure(marker.code, { hasConnectedAccount: Boolean(savedConnection) }),
      };
    }
    if (savedConnection) {
      return {
        status: "connected",
        accountEmail: savedConnection.email,
        detail: `Connected${savedConnection.displayName ? ` as ${savedConnection.displayName}` : ""}.`,
      };
    }
    if (settings.clientId && settings.clientSecret) {
      return { status: "connected", detail: "Google OAuth is configured for Cinatra." };
    }
    if (settings.clientId || settings.clientSecret || settings.redirectUri) {
      return {
        status: "incomplete",
        detail:
          "Save the Google OAuth client values and connect a Google account to enable Gmail and Calendar access.",
      };
    }
    return { status: "not_connected" };
  }

  /** Copies the client to the connection service. Returns the failure code, or
   * null when the service is confirmed to hold the client. */
  async function mirrorClient(settings: GoogleOAuthSettings): Promise<NangoSyncFailureCode | null> {
    if (!settings.clientId || !settings.clientSecret) return null;
    const service = nangoOrNull();
    if (!service) return "service-not-configured";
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
   * Records the outcome of a copy, but only while the stored row is still the
   * one this save wrote. The copy is asynchronous: an older save that ends late
   * must not remove the failure of a newer one, or a blank secret saved after
   * that would put the older client back.
   */
  function recordMirrorOutcome(attempt: GoogleOAuthSettings, failureCode: NangoSyncFailureCode | null): void {
    const current = readStored();
    if (
      current.clientId !== attempt.clientId ||
      current.clientSecret !== attempt.clientSecret ||
      current.redirectUri !== attempt.redirectUri
    ) {
      return;
    }
    if (failureCode) {
      config().write(SYNC_MARKER_KEY, {
        status: "failed",
        code: failureCode,
        at: new Date().toISOString(),
      } satisfies SyncMarker);
    } else {
      config().delete(SYNC_MARKER_KEY);
    }
  }

  /**
   * Saves the client. A blank value keeps the saved one. The values are stored
   * first and copied to the connection service after that, so a service that
   * fails never costs the person what they typed. A failed copy does not throw:
   * the save has landed, and the status says what is missing.
   */
  async function saveSettings(input: GoogleOAuthSettings): Promise<GoogleOAuthSettings> {
    const current = await getSettings();
    const next: GoogleOAuthSettings = {
      redirectUri: input.redirectUri?.trim() || current.redirectUri,
      clientId: input.clientId?.trim() || current.clientId,
      clientSecret: input.clientSecret?.trim() || current.clientSecret,
    };
    config().write(SETTINGS_KEY, next);
    recordMirrorOutcome(next, await mirrorClient(next));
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
    getOAuthCallbackUrl: () => nango().getNangoOAuthCallbackUrl(),
    refreshAccessTokenIfNeeded,
    apiFetch,
    readConfigurationPresence,
  };
}

export type GoogleOAuthClient = ReturnType<typeof createGoogleOAuthClient>;
