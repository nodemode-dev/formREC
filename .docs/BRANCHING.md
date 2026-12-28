# Branching and release model

FormREC has one owner, a co-owner and contributors, people and agents alike, so the model is light: one protected release branch, short-lived work branches, every change through a pull request.

```
main ─────●──────────●──────────●───── always releasable, tagged v*.*.* by formcompiler
           \        /  \        /
            feat/<topic>  fix/<topic>     short-lived, deleted after merge
```

| Branch | Role | Rules |
| --- | --- | --- |
| `main` | the release branch, releasable at any commit | `ci.yml` and `agents.yml` must pass before anything lands. No force-push |
| `feat/<topic>` | new capability | from main, pull request back to main |
| `fix/<topic>` | a bug fix | from main, pull request back to main |
| `docs/<topic>` | README, docs, wiki, logs only | from main, pull request back to main |
| `chore/<topic>` | tooling, scripts, dependencies, CI | from main, pull request back to main |
| `compile_vX.Y.Z` | the release build trigger | created or moved only by the owner's `formai-build`; never pushed by hand |

## Workflow

1. `git switch main && git pull`, then `git switch -c feat/<topic>`.
2. Commit in small steps, Conventional Commits with the version where there is one, for example `fix(linux): ... (0.15.1)`. No emoji and no attribution trailers. nodemode-ai's own work is committed as `nodemode-ai <mackin@nodemode.ai>`; a contributor, and any chat or agent working for one, commits under the contributor's own name and GitHub email, and nobody else's commits are re-authored, re-signed, squashed or rebased.
3. Each change that needs a reason adds its entry to the `HASHOUT_LOG.md` beside the code.
4. The owner signs and pushes with `fpush` (or `formpr`), which opens the pull request into main. Contributors fork and open a pull request into main.
5. **Merge with a merge commit.** Never squash and never rebase-merge.

## Versions and tags

- Versions are `X.YY.Z` with dots, written `v0.15.1` in prose.
- The release commit, `chore(release): X.Y.Z`, is last in its pull request and moves every version site together (the wiki's Releasing page lists them; `tests/version-sites.test.ts` checks them).
- Tags read `v` and three numbers with dots (`v0.15.1`) and belong to main only. formcompiler sets them for the gated commit.

## Releases

After the release commit lands on main, the owner runs `formai-build`, which creates or moves `compile_vX.Y.Z` to main's head. formcompiler waits for CI on that commit, runs `setup/build_release` on each platform plus the experimental Android extra, and drafts the release `formrec-vX.Y.Z` for the owner to publish.

## Wiki

Edit pages in `.docs/wiki/`, never in the GitHub wiki UI. `.github/workflows/wiki.yml` publishes the folder when it changes on main. The GitHub wiki must have one page created by hand once before the first publish.
