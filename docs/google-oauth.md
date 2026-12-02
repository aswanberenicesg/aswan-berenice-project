# Google OAuth 2.0 setup

The system reads **one** Google account with two **read-only** permissions:

| Scope | Why |
|---|---|
| `https://www.googleapis.com/auth/gmail.readonly` | Read new messages (headers, body for the AI summary, attachment names). Cannot send, delete or modify mail. `gmail.metadata` would not be enough, because it excludes message bodies. |
| `https://www.googleapis.com/auth/drive.metadata.readonly` | Read file metadata and the change feed. Cannot read file contents, download, edit or delete. |

You never share your Google password. You sign in on Google's own page, and n8n stores the resulting OAuth tokens encrypted with `N8N_ENCRYPTION_KEY`.

## 1. Create a Google Cloud project

1. Open <https://console.cloud.google.com/> with the Google account you want to monitor (or an admin account).
2. Create a new project, for example "Aswan Berenice".

## 2. Enable the APIs

APIs & Services → Library, then enable:
* **Gmail API**
* **Google Drive API**

## 3. Configure the OAuth consent screen

APIs & Services → OAuth consent screen (Google Auth Platform → Branding / Audience / Data access):
1. User type: **External** for a personal Gmail account, or **Internal** for a Google Workspace domain.
2. App name: `Aswan Berenice Project`. Support email: your address.
3. Data access → Add scopes: `.../auth/gmail.readonly` and `.../auth/drive.metadata.readonly`.
4. Audience → Test users: add the Gmail address that will be monitored.

See [Testing vs Production](#testing-vs-production) below before you finish this step. For a system that should run unattended, the app must be **In production** (External) or **Internal**.

## 4. Create the OAuth client

APIs & Services → Credentials → Create credentials → **OAuth client ID**
* Application type: **Web application**
* Authorized redirect URI: `https://<N8N_DOMAIN>/rest/oauth2-credential/callback`

Copy the **Client ID** and **Client secret** into `.env`:

```
GOOGLE_OAUTH_CLIENT_ID=....apps.googleusercontent.com
GOOGLE_OAUTH_CLIENT_SECRET=GOCSPX-...
```

Then run `docker compose up -d` (or re-run it if the stack is already up). `n8n-bootstrap` creates the credential **Aswan Google OAuth2** with exactly the two scopes above.

## 5. Connect the account (one time)

1. Open `https://<N8N_DOMAIN>/`, pass the basic-auth prompt, and log in to n8n. The first visit creates the n8n owner account.
2. Go to **Overview → Credentials → Aswan Google OAuth2**.
3. Click **Sign in with Google**, choose the monitored account, and approve both permissions.
4. The credential shows "Account connected".

Within a minute, workflow 01/02 detects that nothing is initialized yet and runs the initial sync (08). This stores the current Gmail position and a silent snapshot of your Drive. No historical notifications are sent.

## Testing vs Production

The publishing status of the consent screen decides how long the Google sign-in lasts.

| Consent screen | Who can sign in | Refresh token lifetime | Suitable for this system |
|---|---|---|---|
| **External, Testing** | Only the listed test users (max 100) | **Expires after 7 days.** Google applies this to every app in Testing that requests scopes beyond name, email and profile. Gmail and Drive scopes are included. | **No**, except for a first trial. Monitoring stops every 7 days until you sign in again. |
| **External, In production** | Any Google account (you only use your own) | No fixed expiry. Valid until one of the events listed below. | **Yes** |
| **Internal** (Google Workspace only) | Only users of your Workspace domain | No fixed expiry. No verification needed. | **Yes**, if the monitored account is a Workspace account in the same organization |

**What happens when the token expires.** The next Gmail or Drive call fails, n8n cannot refresh the token, workflow 06 sends a critical Arabic alert ("انتهت صلاحية تفويض Google…"), and monitoring of Gmail and Drive pauses. Telegram commands keep working. Nothing is lost: once you sign in again, Gmail resumes from its stored position (or backfills by date if more than about a week passed) and Drive resumes from its change token. Note that this token-refresh failure path could not be exercised in the automated tests, because they cannot reach Google ([test report](../reports/test-report.md#4-not-tested)).

**Moving from Testing to Production.**
1. Google Auth Platform → Audience → **Publish app** → confirm.
2. In n8n, open **Aswan Google OAuth2** and click **Sign in with Google** again. A token issued while the app was in Testing may keep its 7-day limit, so sign in again after publishing.

**Unverified app warning.** Both `gmail.readonly` and `drive.metadata.readonly` are *restricted* scopes in Google's classification. A published but unverified app shows "Google hasn't verified this app" on the sign-in page. As the owner signing in to your own account, you can continue via *Advanced → Go to Aswan Berenice Project (unsafe)*. Unverified apps are limited to 100 users in total, which does not matter for a single account. Google's verification (and, for restricted scopes, a security assessment) is needed only if you want to remove the warning or let other people sign in. Check Google's current policy in the Cloud Console, because these rules can change.

**Other events that invalidate the refresh token, even In production:**
* You remove the app's access at <https://myaccount.google.com/permissions>.
* You change the Google account password (Google revokes tokens with Gmail scopes on password change).
* The token is unused for 6 months (does not happen while the system runs).
* More than 100 refresh tokens are issued for the same account and OAuth client (the oldest is invalidated). This only happens if you click *Sign in with Google* many times.
* A Workspace administrator restricts the app or sets a session-length policy for third-party apps.
* The OAuth client is deleted or its secret is rotated in Google Cloud. Update `.env`, run `docker compose up -d`, then sign in again.

In every case the fix is the same: n8n → Credentials → **Aswan Google OAuth2** → **Sign in with Google**.

## Revoking or changing the account

* Revoke access any time at <https://myaccount.google.com/permissions>. The system then sends a critical Telegram alert ("انتهت صلاحية تفويض Google…") and keeps queued work until you sign in again.
* To switch accounts, set `GOOGLE_CREDENTIAL_RESET=true` once, run `docker compose up -d`, set it back to `false`, sign in again in n8n, and run `scripts/aswan-ctl.sh resync-gmail` and `scripts/aswan-ctl.sh resync-drive`.
