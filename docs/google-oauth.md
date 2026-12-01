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

> **Important (External apps):** while the app is in *Testing* status, Google expires refresh tokens after **7 days**, and you would have to sign in again every week. For continuous operation, either use an **Internal** app (Workspace) or click **Publish app** (In production). `gmail.readonly` is a *restricted* scope: an unverified app in production shows an "unverified app" warning that you, as the owner, can accept for your own account. Google may require verification only if the app is used by other people.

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

## Revoking or changing the account

* Revoke access any time at <https://myaccount.google.com/permissions>. The system then sends a critical Telegram alert ("انتهت صلاحية تفويض Google…") and keeps queued work until you sign in again.
* To switch accounts, set `GOOGLE_CREDENTIAL_RESET=true` once, run `docker compose up -d`, set it back to `false`, sign in again in n8n, and run `scripts/aswan-ctl.sh resync-gmail` and `scripts/aswan-ctl.sh resync-drive`.
