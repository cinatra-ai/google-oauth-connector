"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { requireExtensionAction } from "@cinatra-ai/sdk-extensions";
import type { GoogleOAuthStatus } from "./lib/google-oauth-client";
import { getGoogleOAuthDeps } from "./deps";

const googleOAuthConnectorSchema = z.object({
  clientId: z.string().optional(),
  clientSecret: z.string().optional(),
});

// This connector's own setup route — the SAME string `./index.ts` declares as
// `settingsHref`, pinned equal by `src/__tests__/setup-revalidate-action.test.ts`
// so the two literals cannot drift apart silently. Held as a literal HERE rather
// than in a shared module because a `"use server"` file may only export async
// functions, and a new sibling module would add a node to every route graph
// that reaches this connector for a single constant.
const SETUP_PATH = "/connectors/cinatra-ai/google-oauth-connector/setup";
// The connectors card grid renders the host connection badge for this connector
// from the same status this save changes, so it is refreshed with the setup
// route (the sibling tailscale-connector revalidates the same pair).
const CONNECTORS_INDEX_PATH = "/connectors";

/**
 * A CLOSED description of WHAT was thrown, for the server log.
 *
 * Deliberately neither `error.message` nor `error.name`: both are writable, so
 * a connection-service client that echoes a request back into the error it
 * raises could put the submitted client secret in either one. The return value
 * is always one of a fixed set of strings, so this connector's logs can never
 * become a place a credential lands. The classified CAUSE of a connection-
 * service failure is already logged by the provider itself (cinatra#2552).
 */
function describeThrownShape(error: unknown): string {
  return error instanceof Error ? "error" : typeof error;
}

export async function saveGoogleOAuthConnectionAction(formData: FormData) {
  await requireExtensionAction("@cinatra-ai/google-oauth-connector", "manage");
  const parsed = googleOAuthConnectorSchema.parse({
    clientId: formData.get("clientId") ?? undefined,
    clientSecret: formData.get("clientSecret") ?? undefined,
  });
  let refusal: "both-required" | "id-mismatch" | "failed" | undefined;
  try {
    refusal = (await getGoogleOAuthDeps().saveSettings(parsed)).refusal;
  } catch (error) {
    console.error("[connector-google-oauth] saveGoogleOAuthConnectionAction failed", {
      threw: describeThrownShape(error),
    });
    refusal = "failed";
  }

  let status: GoogleOAuthStatus["status"] | "unreadable";
  try {
    status = (await getGoogleOAuthDeps().getSetup()).status.status;
  } catch (error) {
    console.error("[connector-google-oauth] post-save setup read failed", {
      threw: describeThrownShape(error),
    });
    status = "unreadable";
  }

  // Keep the form and its message in place if the save or setup read failed.
  if (!refusal && status !== "unreadable") {
    // A refresh failure cannot undo the write. Refresh each route independently.
    for (const path of [SETUP_PATH, CONNECTORS_INDEX_PATH]) {
      try {
        revalidatePath(path);
      } catch (error) {
        console.error("[connector-google-oauth] post-save revalidate failed", {
          path,
          threw: describeThrownShape(error),
        });
      }
    }
  }
  return refusal ? { refusal, status } : { status };
}
