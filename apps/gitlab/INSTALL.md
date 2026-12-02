# FormREC for GitLab

GitLab shows a link to a video file as a player inside Markdown. When an issue, a merge request or a comment contains a FormREC link, the app posts one note: the recording playing inline when the share plays without a gate, otherwise the animated preview, then the chapters as links. A share that hides previews gets only its link.

You need FormREC reachable from the internet at an https address, `PUBLIC_HOST` below.

1. Choose a secret token (a long random string).
2. In the project, Settings, Webhooks, Add new webhook:
   - URL: `https://PUBLIC_HOST/apps/gitlab/webhook`
   - Secret token: the string from step 1 (GitLab sends it in `X-Gitlab-Token`).
   - Triggers: Comments, Issues events, Merge request events.
3. Create a project access token (or a personal access token) with the `api` scope and the Developer role or higher, so the app can create and update notes.
4. In FormREC, Settings, Apps, GitLab: set Webhook secret token and Access token. For a self-managed GitLab set API address to `https://<host>/api/v4`.
5. Paste a FormREC link in an issue. The note appears in a few seconds; later links in the same issue update the same note.

Sources: GitLab docs, "Webhooks" and "Webhook events" (X-Gitlab-Token, X-Gitlab-Event: Note Hook, Issue Hook, Merge Request Hook), "Notes API" (POST and PUT on issues and merge requests, PRIVATE-TOKEN).
