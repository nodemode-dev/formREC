# Integrations and SDKs

FormREC reaches outside itself in four ways: twelve integration apps that open and post recordings where people work, a browser extension that records a tab, SDKs that let other web pages record or embed, and one mail sender for invitations and notifications. Each integration has a server half in `src/apps/` and, where the vendor needs one, a product half in `apps/<id>/`. `docs/integrations.md`, `docs/recorder-sdk.md` and `docs/analytics.md` are the references.

## Layout

| Path | What lives there |
| --- | --- |
| `src/apps/types.ts` | the integration contract |
| `src/apps/context.ts` | the one AppContext every app is given |
| `src/apps/host.ts` | mounting the apps on the tunnel's origin |
| `src/apps/slack.ts`, `google.ts`, `salesforce.ts`, `hubspot.ts`, `zendesk.ts`, `intercom.ts`, `github.ts`, `gitlab.ts`, `jira.ts`, `linear.ts`, `formmd.ts`, `figma.ts` | one server half per app |
| `src/apps/crm-common.ts`, `src/apps/dev-common.ts`, `src/apps/support-http.ts`, `src/apps/token-check.ts` | shared code for CRM, developer and support apps |
| `apps/slack/`, `apps/google/`, `apps/salesforce/`, `apps/hubspot/`, `apps/zendesk/`, `apps/github/`, `apps/jira/`, `apps/figma/`, `apps/formmd/`, `apps/oembed/` | the vendor-side products: manifests, Apps Script, Lightning, Forge, the Figma plugin, install notes |
| `apps/android/`, `apps/ios/`, `apps/mobile-api.md` | the phone companions that send a phone's screen to FormREC on a computer |
| `src/features/integrations/` | settings, sending, meetings, the recorder SDK listener, the form.md workspace |
| `extension/` | the browser extension: `manifest.json`, background, offscreen recorder, popup, bubble, player, `extension/content/`, `extension/lib/` (bug report, clicks, keycast, links, record) |
| `web/src/formrec-sdk.ts`, `web/src/formrec-record-sdk.ts`, `web/src/formrec-embed.ts`, `web/sdk-record.html` | the LAN pairing SDK, the hosted recorder SDK, the embed SDK |
| `src/relay/recsdk/` | the hosted recorder SDK on the relay |
| `src/mail/` | SMTP, the Gmail API, Microsoft Graph; templates; OAuth |
| `src/features/analytics/` | analytics export |

## How it works

An integration app implements the contract in `src/apps/types.ts` and gets its context from `context.ts`. Apps that the vendor calls back are mounted on the tunnel's public origin by `host.ts`, so a vendor can reach them without exposing the app. The product halves in `apps/` are what an admin installs on the vendor's side (`INSTALL.md` in each).

The browser extension records a tab and its sound through an offscreen document, pairs with FormREC, and in Bug report mode keeps console messages and failed requests; nothing from a password field is kept.

Two recorder SDKs: the LAN pairing SDK (`http://127.0.0.1:8774/formrec-sdk.js`, a six-digit code approved once per origin, lands in the library at once) and the hosted recorder SDK on a relay (an app id, allowed origins, an optional signed token; lands on the relay, then in the library on sync).

## The contract

1. Every integration goes through the one AppContext; no app reaches the library or the store directly.
2. Mount vendor-facing routes through `src/apps/host.ts` on the tunnel's origin; the main server stays loopback only.
3. Mail goes through `src/mail/`, from the person's own account.
4. A new app needs its row in `docs/LOOM_PARITY.md` and, where it ships a file, a `NOTICE.md` row.

## Gotchas

- Several vendor apps need the vendor's approval or a paid account to install and have not been run against the live vendor (Confluence publishing, for one, is not run against a real Confluence). `docs/LOOM_PARITY.md` says which rows depend on that.
- The phone companions build in tests (`tests/phone-android-e2e.test.ts` with the Android SDK, `tests/phone-ios-e2e.test.ts` with Swift on Linux); formcompiler's release does not build them. The Android companion's id is `ai.nodemode.formrec.companion` so it installs beside FormREC for Android.
- Recorded replies, video requests and the SDKs take WebM only.

## Related

[[Architecture]] · [[Manual-Sharing-and-Teams]] · [[Sharing-and-Relay]]
