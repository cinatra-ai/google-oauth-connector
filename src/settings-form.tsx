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

const refusalMessages = {
  "both-required": "Type both the client ID and the client secret.",
  "id-mismatch": "This client ID is not the saved one. Type its client secret too, or reload the page to see the saved client ID.",
  failed: "Unable to save the Google OAuth connection.",
};
const unreadable = "The setup status could not be read. Reload the page to check it.";

export function GoogleOAuthSettingsForm({
  administration,
  status,
  showConnectionActions,
  nangoCallbackUri,
  betterAuthCallbackUri,
}: GoogleOAuthSettingsFormProps) {
  const { addNotification } = useNotify();
  // The panel remounts both fields on each rejection to survive React's form reset.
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
      const { refusal, status } = await saveGoogleOAuthConnectionAction(formData);
      if (refusal) {
        return reject(refusalMessages[refusal] + (status === "unreadable" ? ` ${unreadable}` : ""));
      }
      if (status === "not_connected") return reject(refusalMessages.failed);

      setRejectedInput(null);
      if (status === "unreadable") {
        addNotification({ title: "Google OAuth saved", body: unreadable, kind: "warning" });
        return;
      }
      if (status === "incomplete") {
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
      reject(refusalMessages.failed);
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
