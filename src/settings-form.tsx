"use client";

import { useState } from "react";
import { useNotify } from "@cinatra-ai/sdk-ui";
import { saveGoogleOAuthConnectionAction } from "./actions";
import {
  GoogleOAuthSettingsPanel,
  type GoogleOAuthRejectedInput,
} from "./settings-panel";

type GoogleOAuthSettingsFormProps = {
  administration: {
    clientId?: string;
    // Write-only: the client SECRET value is never sent to the browser. The connector
    // only tells the form whether a secret is already stored, so it can show a
    // "saved" affordance. A retry copies the saved pair.
    clientSecretSet?: boolean;
  };
  status: {
    status: "connected" | "incomplete" | "not_connected";
    accountEmail?: string;
    detail?: string;
  };
  showConnectionActions?: boolean;
  nangoCallbackUri?: string;
  betterAuthCallbackUri?: string;
};

export function GoogleOAuthSettingsForm({
  administration,
  status,
  showConnectionActions,
  nangoCallbackUri,
  betterAuthCallbackUri,
}: GoogleOAuthSettingsFormProps) {
  const { addNotification } = useNotify();
  // What the operator had typed when a save was REJECTED. React 19 resets a
  // `<form action={…}>` once the action function settles, and this handler
  // settles normally on failure too (it catches, to toast) — so without this the
  // rejected save wipes the fields exactly like the bug this change fixes, only
  // on the path where nothing was stored and retyping is the whole cost.
  // cinatra#2552 removed the common cause (a failed connection-service mirror
  // now degrades instead of throwing), so what remains here is the class where
  // NOTHING persisted: restoring both values is therefore always correct.
  // Cleared the moment a save lands, so it can never shadow stored state.
  //
  // `attempt` counts rejections monotonically. The panel keys the credential
  // fields on it, so two CONSECUTIVE rejections carrying identical values still
  // mount fresh nodes — without it the panel would be back to depending on
  // React's reset ordering in exactly the case this exists to make deterministic.
  const [rejectedInput, setRejectedInput] = useState<GoogleOAuthRejectedInput | null>(null);

  async function handleSubmit(formData: FormData) {
    function reject(body: string) {
      setRejectedInput((previous) => ({
        attempt: (previous?.attempt ?? 0) + 1,
        clientId: String(formData.get("clientId") ?? ""),
        clientSecret: String(formData.get("clientSecret") ?? ""),
      }));
      addNotification({ title: "Google OAuth save failed", body, kind: "error" });
    }

    try {
      const result = await saveGoogleOAuthConnectionAction(formData);
      if (result.refusal) {
        reject(result.refusal === "id-mismatch"
          ? "This client ID is not the saved one. Type its client secret too, or reload the page to see the saved client ID."
          : "Type both the client ID and the client secret.");
        return;
      }
      setRejectedInput(null);
      if (result.status === "incomplete") {
        addNotification({
          title: "Google OAuth saved — setup incomplete",
          body: "The client values are stored. The setup panel explains what is still missing.",
          kind: "warning",
        });
        return;
      }
      addNotification({
        title: "Google OAuth connection saved",
        body: "Google OAuth settings have been updated.",
        kind: "success",
      });
    } catch {
      reject("Unable to save the Google OAuth connection.");
    }
  }

  return (
    <GoogleOAuthSettingsPanel
      settings={administration}
      status={status}
      action={handleSubmit}
      rejectedInput={rejectedInput}
      showConnectionActions={showConnectionActions}
      nangoCallbackUri={nangoCallbackUri}
      betterAuthCallbackUri={betterAuthCallbackUri}
    />
  );
}
