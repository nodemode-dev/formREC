# FormREC for Google Workspace: install

The add-on is an Apps Script project (this folder) that calls your FormREC relay at `https://<relay>/apps/google/...`
with the Google-signed ID token of the person using it. The relay verifies the token (signature, issuer, audience,
expiry, verified email, optional domain) before it answers.

## 1. Settings in FormREC

Settings, Apps, Google Workspace:

- Add-on client id: the OAuth client id of the Google Cloud project your script uses (step 3). The ID token's audience must equal it.
- Allowed domain (optional): your Workspace domain, so only its accounts may call the relay.

## 2. Create the script

1. Create a standalone Apps Script project and copy `Code.gs` into it. Show the manifest (Project Settings, "Show appsscript.json manifest file") and replace it with `appsscript.json`.
2. In `appsscript.json` replace every `RELAY_HOST` with your relay's host name (no scheme), for example `rec.example.com`. `urlFetchWhitelist`, `openLinkUrlPrefixes` and the link preview `hostPattern` all need it.
3. Replace `https://LOGO_HOST/formrec-mark.png` (four places) with the address of any HTTPS PNG icon, such as `web/brand/mark-light-128.png` from this repository hosted anywhere your people can reach (Google fetches it).
4. Project Settings, Script properties: add `RELAY_URL` = `https://rec.example.com`.

With the command line tool instead: `cp .clasp.json.template .clasp.json`, put the script id in it, then `clasp push` (`.claspignore` sends only the two files).

## 3. Google Cloud project

Project Settings, Google Cloud Platform project: switch to a standard Cloud project you own, then configure the OAuth consent screen (Internal for a Workspace domain). Use that project's OAuth client id as the Add-on client id in step 1. Enable the Google Workspace Marketplace SDK and the Gmail, Calendar APIs as prompted.

## 4. Test deployment

Deploy, Test deployments, Install; choose the Google Workspace add-on type. The add-on appears in Gmail, Calendar, Docs, Sheets and Slides for your account. Open a Gmail draft and the add-on icon: recent recordings and Record new. Open a Calendar event: Record for this meeting. Paste a `https://<relay>/v/<id>` link in a Doc: it becomes a smart chip once you allow it.

## 5. Private publishing to your domain

Google Cloud console, Google Workspace Marketplace SDK, App Configuration: visibility Private, installation settings, then the Store Listing (name, icons, screenshots) and Publish. A Workspace admin installs it for the domain in the Admin console (Apps, Google Workspace Marketplace apps).

## Notes

- Deep links (`formrec://...`) cannot be opened directly from an add-on card, which allows https links only, so the buttons open `https://<relay>/apps/google/open?link=...`, a small page that hands the link to the FormREC app on that person's computer.
- A share that hides previews shows as "FormREC recording" with no picture in chips, the picker and emails.
- Not verified without a Google account: the OAuth consent screen and the Marketplace review.

## Google documentation for each manifest field

- Manifest fields (`addOns.common`, `gmail.composeTrigger`, `calendar.eventOpenTrigger`, `linkPreviewTriggers`): https://developers.google.com/workspace/add-ons/concepts/workspace-manifests
- Gmail compose and draft updates: https://developers.google.com/workspace/add-ons/gmail/extending-compose-ui
- Calendar event objects (`calendar.id`, `calendar.calendarId`): https://developers.google.com/workspace/add-ons/concepts/event-objects
- Calendar interfaces: https://developers.google.com/workspace/add-ons/calendar/building-calendar-interfaces
- Link previews and smart chips: https://developers.google.com/workspace/add-ons/guides/preview-links-smart-chips
- Scopes: https://developers.google.com/workspace/add-ons/concepts/workspace-scopes
- `ScriptApp.getIdentityToken`: https://developers.google.com/apps-script/reference/script/script-app
- Apps Script manifest (`oauthScopes`, `urlFetchWhitelist`): https://developers.google.com/apps-script/manifest
- Validating an ID token: https://developers.google.com/identity/openid-connect/openid-connect
