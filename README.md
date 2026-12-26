# Google OAuth

Set up Google sign-in for your workspace and connect every Google-backed service through a single shared OAuth client.

**Setup.** In the [Google Cloud Console](https://console.cloud.google.com/apis/credentials) go to APIs & Services → Credentials → Create credentials → OAuth client ID and choose application type **Web application**. Copy the client ID and secret, then open the Google OAuth connector setup page in your Cinatra workspace, paste both values, and click **Save Google OAuth**. The page shows two redirect URIs that must be registered in Google Cloud before the OAuth flow will work.

**Configuration notes.** The client secret is write-only: the setup page never displays a saved secret. A new client ID needs its secret too. Saving copies the client to the connection service. The setup is connected once that service holds the saved client; no linked account is needed. It is incomplete while the service holds another client or cannot be read, and the setup page names the cause. Save with a blank secret to copy the saved client again. Without a saved client, a linked Google account counts as connected.

**API contract.** The package exports `googleOAuthConnectorPackage` (a `HostRequiredPackageDefinition` descriptor) from the default entry. The `./setup-page` export provides the React server component for the setup UI; `./actions` exports `saveGoogleOAuthConnectionAction`. The server entry `./register` reads the stored client and registers `sign-in-client` and `connection-configuration-presence`.

**Development.** Run `npm test` (Vitest) to execute the test suite and `npm run lint` to check style. No live Google credentials are needed to run tests.

**Troubleshooting.** If saving returns an error, confirm the OAuth client in Google Cloud is type **Web application**. If the OAuth redirect fails, verify both redirect URIs shown on the setup page are registered exactly in Google Cloud.

## Works with

- Gmail
- Google Calendar
- YouTube

## Capabilities

- Sign in to your Cinatra workspace with a Google account
- Connect Google-backed services without configuring a separate OAuth client for each
- Switch the workspace's Google identity provider in one place when credentials need to be rotated
