# FormRec for Jira

A FormRec panel on Jira issues finds the FormRec links in the description and the comments and plays each recording inline, in an iframe of its share page. The panel is an Atlassian Forge app (Custom UI). Recordings with a password or a people list ask for access inside the player, as on the share page; a share that hides previews shows only the player, no title.

You need FormRec reachable from the internet at an https address, `PUBLIC_HOST` below, and the Forge CLI (`npm install -g @forge/cli`, then `forge login`).

1. In `manifest.yml`, replace `https://formrec.example.com` (twice: `permissions.external.frames` for the player iframe and `permissions.external.fetch.backend` for the title lookup) with `https://PUBLIC_HOST`.
2. `forge register` (fills `app.id`), then in this folder `npm install`, and `npm run build` (installs and builds the panel in `static/panel`).
3. Choose a secret and set it in both places: FormRec, Settings, Apps, Jira, Shared secret; and the Forge variables:
   - `forge variables set --encrypt FORMREC_SECRET <secret>`
   - `forge variables set FORMREC_RELAY https://PUBLIC_HOST`
4. `forge deploy`, then `forge install` and choose Jira and your site.
5. Open an issue whose description or a comment holds a FormRec share link: the FormRec panel plays it. The panel needs the new issue view.

The panel reads the issue with `requestJira` as the person viewing it (scope `read:jira-work`), so it shows only what that person may already see. The backend function reaches `https://PUBLIC_HOST/apps/jira/lookup` with the secret as a Bearer token; the secret stays in Forge and never reaches the browser.

Sources: Atlassian Forge docs, "jira:issuePanel", "Permissions" (external.frames, external.fetch.backend), "requestJira" (@forge/bridge), "Manifest reference".
