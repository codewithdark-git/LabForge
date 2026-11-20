# Google sign-in: one-time maintainer setup

The LabForge maintainer does this once. The OAuth client gets built into every LabForge binary, so users only click **Sign in with Google** and never touch Google Cloud. A user who wants their own client can still choose **Use my own OAuth client** in Settings → Google.

## 1. Create the OAuth client (about 10 minutes)

1. Open <https://console.cloud.google.com/> and create a project, for example `labforge`.
2. Enable the Drive API in **APIs & Services → Library → Google Drive API → Enable**.
3. Set up the consent screen in **APIs & Services → OAuth consent screen** (called *Google Auth Platform → Branding / Audience* in the newer console):
   - Choose **External** as the user type.
   - Fill in the app name, support email and developer contact email. For example, name it `LabForge`.
   - Under **Data access / Scopes**, add `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile` and `.../auth/drive.file`.
4. Create the client in **APIs & Services → Credentials → Create credentials → OAuth client ID**, with application type **Desktop app**. Then click **Download JSON**.

## 2. Build it into LabForge

Save the downloaded file as `src-tauri/google-oauth.json`. The file is git-ignored. Google's format (`{"installed": {...}}`) works as-is, as does the shape in [`google-oauth.example.json`](../src-tauri/google-oauth.example.json).

For CI, set two environment variables instead:

```
LABFORGE_GOOGLE_CLIENT_ID=…apps.googleusercontent.com
LABFORGE_GOOGLE_CLIENT_SECRET=GOCSPX-…
```

Rebuild with `npm run tauri dev` or `npm run tauri build`. `build.rs` embeds the client, and Settings → Google then shows only **Sign in with Google**.

Embedding the secret is safe and expected. Google treats a *Desktop app* client secret as non-confidential because it ships inside the app. LabForge also uses PKCE, so a stolen authorization code is useless without the verifier.

## 3. Publish the app, so anyone can sign in

In **OAuth consent screen → Audience**, click **Publish app** to switch from *Testing* to *In production*.

The two modes behave differently:

| | Testing | In production |
|---|---|---|
| Who can sign in | Only the up to 100 test users you list | Any Google account |
| Refresh tokens | Expire after 7 days, so users must sign in again weekly | Long-lived |
| "Google hasn't verified this app" warning | Shown | Shown until verified (users can click **Advanced → Continue**) |

LabForge requests only non-sensitive scopes (`openid`, `email`, `profile`, `drive.file`). `drive.file` reaches only the files LabForge itself creates. Publishing therefore needs **no security assessment**.

To remove the "unverified app" warning, submit **brand verification** in the console: app logo, home page and privacy policy URL on a domain you own. This step is optional, and it usually takes a few days.

## What users see

1. Click **Settings → Google → Sign in with Google**. The browser opens Google's account chooser.
2. Approve access to their name, email and LabForge's own Drive files.
3. The browser shows "Signed in to LabForge" and the app updates. The refresh token is stored in Windows Credential Manager on their PC.
