import type { ExtensionHostContext, NangoSystemSurface } from "@cinatra-ai/sdk-extensions";
import { configuration, SETTINGS_KEY } from "./stored-client";

export type GoogleOAuthStoredSettings = {
  redirectUri?: string;
  clientId?: string;
  clientSecret?: string;
};

type GoogleOAuthNangoSyncMarker = {
  status: "failed";
  code: NangoSyncFailureCode;
  at: string;
};

const NANGO_SYNC_MARKER_KEY = "google_oauth_nango_sync";

type GoogleOAuthSettings = {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
};

type NangoSyncFailureCode =
  | "secret-key-rejected"
  | "unreachable"
  | "service-unavailable"
  | "request-rejected"
  | "service-not-configured"
  | "mirror-not-confirmed"
  | "unknown";

const SAVED_LOCALLY_SUFFIX =
  "Your Google OAuth client ID and secret are saved on this instance — nothing was lost. " +
  "Google sign-in and Gmail/Calendar access stay unavailable until the connection service has " +
  "the client, so save again once the cause above is fixed.";

const SAVED_LOCALLY_SUFFIX_WITH_CONNECTION =
  "Your Google OAuth client ID and secret are saved on this instance — nothing was lost. The " +
  "already-connected Google account keeps working with the client it was connected with, so the " +
  "client you just saved is not in effect yet; save again once the cause above is fixed.";

export function describeNangoSyncFailure(
  code: NangoSyncFailureCode,
  options?: { hasConnectedAccount?: boolean },
): string {
  const cause = {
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

function nangoHoldsStoredClient(
  stored: GoogleOAuthStoredSettings,
  nangoCredentials: { clientId?: string; clientSecret?: string } | null | undefined,
): boolean {
  if (!stored.clientId || !nangoCredentials?.clientId) return false;
  if (nangoCredentials.clientId !== stored.clientId) return false;
  return nangoCredentials.clientSecret === undefined
    ? true
    : nangoCredentials.clientSecret === stored.clientSecret;
}

function isNangoSystemSurface(impl: unknown): impl is NangoSystemSurface {
  if (typeof impl !== "object" || impl === null) return false;
  const candidate = impl as Partial<NangoSystemSurface>;
  return (
    typeof candidate.isNangoConfigured === "function" &&
    typeof candidate.getNangoStatus === "function" &&
    typeof candidate.getNangoSettings === "function" &&
    typeof candidate.providerConfigKeys === "object"
  );
}

export function createGoogleOAuthClient(ctx: Pick<ExtensionHostContext, "capabilities">) {
  function getNangoSystem(): NangoSystemSurface | null {
    const provider = ctx.capabilities.resolveProviders("nango-system")[0];
    if (!provider || !isNangoSystemSurface(provider.impl)) return null;
    return provider.impl;
  }

  function requireNangoSystem(): NangoSystemSurface {
    const surface = getNangoSystem();
    if (!surface) {
      throw new Error(
        "The nango-system capability surface is not registered. nango is a " +
          "systemExtension whose generated REQUIRED loader activates `register(ctx)` " +
          "at boot — a miss here means this code ran BEFORE static-bundle activation " +
          "(module-eval-time nango access is banned; resolve at call time) or the " +
          "activation itself failed (see required-extension-activation).",
      );
    }
    return surface;
  }

  const getNangoOAuthCallbackUrl = () => requireNangoSystem().getNangoOAuthCallbackUrl();
  const getPrimarySavedNangoConnection: NangoSystemSurface["getPrimarySavedNangoConnection"] =
    (connectorKey, options) => requireNangoSystem().getPrimarySavedNangoConnection(connectorKey, options);

  function readStoredSettings(): GoogleOAuthStoredSettings {
    return configuration(ctx).read<GoogleOAuthStoredSettings>(SETTINGS_KEY, {});
  }

  function readNangoSyncMarker(): GoogleOAuthNangoSyncMarker | null {
    const marker = configuration(ctx).read<GoogleOAuthNangoSyncMarker | null>(
      NANGO_SYNC_MARKER_KEY,
      null,
    );
    return marker?.status === "failed" ? marker : null;
  }

  async function resolveGoogleOAuthSettings() {
    const nangoSystem = getNangoSystem();
    const nangoCredentials = nangoSystem
      ? await nangoSystem.getNangoOAuth2IntegrationCredentials(nangoSystem.providerConfigKeys.googleOAuth)
      : null;
    const stored = readStoredSettings();
    const marker = readNangoSyncMarker();

    const nangoIsStale = Boolean(marker) && !nangoHoldsStoredClient(stored, nangoCredentials);

    const settings: GoogleOAuthSettings = {
      clientId: nangoIsStale ? stored.clientId : (nangoCredentials?.clientId ?? stored.clientId),
      clientSecret: nangoIsStale
        ? stored.clientSecret
        : (nangoCredentials?.clientSecret ?? stored.clientSecret),
      redirectUri: stored.redirectUri ?? (nangoSystem ? nangoSystem.getNangoOAuthCallbackUrl() : undefined),
    };
    return { settings, stored, nangoCredentials, marker, nangoIsStale };
  }

  async function getGoogleOAuthSettings(): Promise<GoogleOAuthSettings> {
    return (await resolveGoogleOAuthSettings()).settings;
  }

  async function getGoogleOAuthStatus() {
    const { settings, marker, nangoIsStale } = await resolveGoogleOAuthSettings();
    const savedConnection = getPrimarySavedNangoConnection("googleOAuth", { scope: "app" });

    if (marker && nangoIsStale) {
      return {
        status: "incomplete" as const,
        accountEmail: savedConnection?.email,
        detail: describeNangoSyncFailure(marker.code, {
          hasConnectedAccount: Boolean(savedConnection),
        }),
      };
    }

    if (savedConnection) {
      return {
        status: "connected" as const,
        accountEmail: savedConnection.email,
        detail: `Connected${savedConnection.displayName ? ` as ${savedConnection.displayName}` : ""}.`,
      };
    }

    if (settings.clientId && settings.clientSecret) {
      return {
        status: "connected" as const,
        accountEmail: undefined,
        detail: "Google OAuth is configured for Cinatra.",
      };
    }

    if (settings.clientId || settings.clientSecret || settings.redirectUri) {
      return {
        status: "incomplete" as const,
        accountEmail: undefined,
        detail: "Save the Google OAuth client values and connect a Google account to enable Gmail and Calendar access.",
      };
    }

    return {
      status: "not_connected" as const,
      accountEmail: undefined,
      detail: undefined,
    };
  }

  return {
    getSettings: getGoogleOAuthSettings,
    getStatus: getGoogleOAuthStatus,
    getOAuthCallbackUrl: getNangoOAuthCallbackUrl,
  };
}
