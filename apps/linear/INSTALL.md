# FormRec for Linear

When an issue or a comment contains a FormRec link, the issue gets a FormRec card (an attachment with the recording's title, its length and the FormRec icon) that opens the recording. A share that hides previews gets a card called "FormRec recording" with no title.

You need FormRec reachable from the internet at an https address, `PUBLIC_HOST` below.

1. In Linear, Settings, API, OAuth applications, create an application. Callback URL: `https://PUBLIC_HOST/apps/linear/oauth/callback`. Note the client id and client secret.
2. In Settings, API, Webhooks, create a webhook: URL `https://PUBLIC_HOST/apps/linear/webhook`, data change events Issues and Issue comments. Note its signing secret.
3. In FormRec, Settings, Apps, Linear: set Client id, Client secret and Webhook signing secret.
4. Open `https://PUBLIC_HOST/apps/linear/oauth/start` in a browser and approve. The app is installed as itself (`actor=app`) with the scopes read, issues:create and comments:create.
5. Write an issue or comment containing a FormRec link: the card appears on the issue. Linear uses the link plus the issue as the card's identity, so repeating a link updates the card.

Every delivery's `Linear-Signature` (HMAC-SHA256 of the raw body) is checked, and deliveries whose `webhookTimestamp` is more than a minute old are refused.

Sources: Linear developer docs, "Webhooks", "Attachments", "OAuth 2.0 authentication".
