# FormRec for GitHub

A FormRec link in an issue, a pull request or a comment gets one comment from the app: the animated preview linked to the recording, its title and length, the summary and the chapters as links that open the recording at that moment. GitHub cannot play a video inside a comment, so the animated preview and the chapter links are the inline play. A recording whose share hides previews gets only its link.

You need FormRec reachable from the internet (the relay, or the share listener while it is public) at an https address, called `PUBLIC_HOST` below.

## 1. Register the app (manifest flow)

1. Serve this folder or open `register.html` from your computer. Enter your public host and, if the app should belong to an organization, its name.
2. GitHub shows the app's name and settings; confirm with Create GitHub App. The manifest (`app-manifest.json`) asks for these permissions and events only:
   - Issues: read and write, Pull requests: read and write, Metadata: read.
   - Events: issues, issue_comment, pull_request.
   - Webhook: `https://PUBLIC_HOST/apps/github/webhook`.
3. GitHub redirects to the manifest's `redirect_url` with a temporary `code`. Within one hour, exchange it: `curl -X POST https://api.github.com/app-manifests/<code>/conversions`. The answer holds `id`, `pem` (the private key) and `webhook_secret`.

(You can also create the app by hand in Settings, Developer settings, GitHub Apps, with the same permissions, events and webhook address.)

## 2. Give FormRec the app's details

In FormRec, Settings, Apps, GitHub: set App ID (`id`), Private key (`pem`) and Webhook secret (`webhook_secret`). For GitHub Enterprise Server, set API address to `https://<host>/api/v3`.

## 3. Install the app

On the app's page choose Install App and pick the repositories. Paste a FormRec share link into an issue; the comment appears in a few seconds. Editing the issue or adding another link updates the same comment.

How it authenticates: FormRec signs an RS256 JWT with the private key (`iss` the App ID, `iat` a minute in the past, `exp` under ten minutes), exchanges it at `POST /app/installations/{id}/access_tokens` for an installation token that lasts an hour, and calls the REST API with it. Every delivery's `X-Hub-Signature-256` is checked against the webhook secret before anything is read.

Sources: GitHub docs, "Registering a GitHub App from a manifest", "Generating a JSON Web Token (JWT) for a GitHub App", "Validating webhook deliveries", REST "Create an installation access token for an app".
