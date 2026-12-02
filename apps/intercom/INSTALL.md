# FormREC for Intercom

A Canvas Kit app. In the Inbox, a teammate picks a recording in the conversation details panel, sees a preview, and inserts it into the reply as a card. In the Messenger, that card shows the recording's picture with a Watch link and Play here, which opens the share's player in a sheet (an iframe inside the Messenger window).

There is nothing to upload to Intercom: the app is two URLs on your FormREC relay, which Intercom calls with signed requests.

## What you need

- A FormREC relay reachable over HTTPS (FormREC Settings, Sharing). Intercom's servers call it.
- An Intercom workspace where you can open the Developer Hub.

## Steps

1. In the Intercom Developer Hub create an app (or open the one you use for FormREC).
2. Under Basic information copy the Client secret. In FormREC open Settings, Apps, Intercom and save it. FormREC uses it only to check each request.
3. In the Developer Hub open Configure, Canvas Kit (the Canvas Kit settings) and set:
   - Initialize URL: `https://<your relay>/apps/intercom/initialize`
   - Submit URL: `https://<your relay>/apps/intercom/submit`
   - Leave the Configure URL empty. The Inbox picker runs inside the conversation details panel, so no separate configure flow is needed.
4. Turn on the locations: the Inbox conversation details (so teammates can pick a recording) and the Messenger (so the inserted card can play).
5. Add the app to the Inbox: in a conversation, open the conversation details panel, add the FormREC app. Pick a recording, check the preview, choose Insert into reply.

## How a request is checked

Intercom signs every Canvas Kit request. The `X-Body-Signature` header is the hexadecimal HMAC-SHA256 of the request body, keyed with the app's client secret. The relay recomputes it over the raw body and compares in constant time. A missing or wrong signature gets 401 and nothing else is read. With no client secret saved the app answers 503.

## Privacy

A share that hides previews (a protected share while the workspace hides previews) is shown as a plain Watch link: no title, no picture, no inline player. Pictures and sheets need https addresses (Canvas Kit rejects others), so over a plain-http relay the card shows only the title and links.

## Documentation relied on

- Canvas Kit (flows, signing, locations): https://developers.intercom.com/docs/canvas-kit
- Inbox apps: https://developers.intercom.com/docs/build-an-integration/getting-started/build-an-app-for-your-inbox
- Messenger apps and request flows: https://developers.intercom.com/docs/build-an-integration/getting-started/build-an-app-for-your-messenger and https://developers.intercom.com/docs/build-an-integration/getting-started/build-an-app-for-your-messenger/request-flows
- Canvas object: https://developers.intercom.com/docs/references/preview/canvas-kit/responseobjects/canvas
- Components (image, list, button), URL action, Sheets action: https://developers.intercom.com/docs/references/2.8/canvas-kit/interactivecomponents/button , https://developers.intercom.com/docs/references/1.2/canvas-kit/interactivecomponents/list , https://developers.intercom.com/docs/references/2.8/canvas-kit/presentationcomponents/image , https://developers.intercom.com/docs/references/2.8/canvas-kit/actioncomponents/url-action , https://developers.intercom.com/docs/references/preview/canvas-kit/actioncomponents/sheets-action
- Inserting into a reply (card_creation_options): https://community.intercom.com/apps-integrations-25/how-to-insert-content-from-conversation-details-app-2387 and https://developers.intercom.com/docs/references/1.1/canvas-kit/requestobjects/card-creation-options
