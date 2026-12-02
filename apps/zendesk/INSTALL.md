# FormREC for Zendesk

A ticket sidebar app (Zendesk Apps Framework v2). An agent sees their recent FormREC recordings, inserts one into the reply with a linked animated preview, starts a new recording, and plays recordings already linked in the ticket without leaving Zendesk.

## What you need

- A FormREC relay reachable over HTTPS (FormREC Settings, Sharing). Zendesk's servers call it, so a link only on your local network does not work.
- The Zendesk Command Line Interface: `npm install @zendesk/zcli -g`, then `zcli login -i` (an admin or a user allowed to upload private apps).
- A shared secret: any long random string, for example `openssl rand -hex 32`.

## Steps

1. In FormREC open Settings, Apps, Zendesk and save the shared secret.
2. From this repository run:

   ```
   zcli apps:validate apps/zendesk
   zcli apps:package apps/zendesk
   ```

   `apps:validate` checks `manifest.json`, the translations and the files; `apps:package` validates again and writes a ZIP to `apps/zendesk/tmp/`.
3. In Zendesk open Admin Center, Apps and integrations, Apps and integrations, Zendesk Support apps, Upload private app. Choose the ZIP.
4. When asked, enter:
   - Relay address: the relay's host name, for example `formrec.example.com`, with no `https://`.
   - Shared secret: the value from step 1. It is a secure setting: Zendesk keeps it out of the agent's browser and adds it as the `X-FormRec-Secret` header when it forwards the request.
5. Open a ticket. The FormREC app appears in the ticket sidebar.

`zcli apps:create apps/zendesk` validates, packages and uploads in one step instead of steps 2 and 3, and `zcli apps:update` pushes a later change.

## What each button does

- Insert: asks the relay for the comment HTML and appends it to the reply with `ticket.comment` `comment.appendHtml`. A shared recording appears as its animated preview linked to the share page, with the title and length. A share that hides previews (a protected share while the workspace hides previews) is inserted as a plain link.
- Record: opens `formrec://record?mode=screen`, FormREC's deep link, in the FormREC app on the agent's computer.
- Play: shows the share's player (`/e/<id>` on the relay) inside the sidebar.

## Notes

- The sidebar is 320 px wide; Zendesk fixes that width for the ticket sidebar.
- The app is private (`"private": true`). Zendesk requires `false` only to submit to the Marketplace.
- Rotating the secret: save the new value in FormREC Settings, then update the app's settings in Zendesk.

## Documentation relied on

- Manifest: https://developer.zendesk.com/documentation/apps/app-developer-guide/manifest/
- Installation settings, secure settings and scopes: https://developer.zendesk.com/documentation/apps/app-developer-guide/setup
- Secure requests (`secure: true`, `{{setting.NAME}}`): https://developer.zendesk.com/documentation/apps/app-developer-guide/making-api-requests-from-a-zendesk-app/
- Framework SDK and `client.invoke`: https://developer.zendesk.com/documentation/apps/app-developer-guide/using-the-apps-framework/
- `comment.appendHtml`, `ticket.comments`: https://developer.zendesk.com/api-reference/apps/apps-support-api/ticket_sidebar/
- ZCLI: https://developer.zendesk.com/documentation/apps/getting-started/using-zcli/
