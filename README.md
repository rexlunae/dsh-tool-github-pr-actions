# dsh-tool-github-pr-actions

GitHub **pull-request action** tools for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh).

The shipped [`dsh-tool-github`](https://www.npmjs.com/package/dsh-tool-github) suite can search, read, and *create* issues and PRs. What it cannot do is the review loop: approving, requesting changes, leaving an inline comment, merging, closing, reopening, or updating a stale branch. This package adds exactly those as model-facing tools.

## Tools

| Tool | What it does | GitHub call |
|---|---|---|
| `github_pr_review` | Approve / request changes / review-comment a PR | `POST /pulls/{n}/reviews` |
| `github_pr_review_comment` | Inline comment on a file+line of the diff | `POST /pulls/{n}/comments` |
| `github_pr_merge` | Merge with `merge` / `squash` / `rebase` | `PUT /pulls/{n}/merge` |
| `github_pr_close` | Close a PR | `PATCH /pulls/{n}` |
| `github_pr_reopen` | Reopen a closed PR | `PATCH /pulls/{n}` |
| `github_pr_update_branch` | Update the PR branch from base (`merge` / `rebase`) | `PUT /pulls/{n}/update-branch` |

Read the PR and its whole thread first with `github_pr_read` / `github_issue_read` (from `dsh-tool-github`), then act with these.

Every write is **approval-gated**: the tool asks the user through `tools/pre-execute`, and a denial comes back as a normal refusal the model can continue from — never an exception.

## Install

```sh
dsh plugin --profile web add github:rexlunae/dsh-tool-github-pr-actions
```

(or `pnpm add` it inside the profile; see the dsh plugin docs). It composes the row:

```yaml
- insert:
    - id: tool-github-pr-actions
      name: dsh-tool-github-pr-actions
```

## Authentication

The tools resolve a token **per call** from the dsh credentials seam, then fall back to the process environment:

- If you connected GitHub through [`dsh-github-connect`](https://github.com/kaziii/dsh-github-connector) (Device Flow), its token is stored under the `GITHUB_TOKEN` reference and is reused as is.
- Otherwise set `GITHUB_TOKEN` (a personal access token with `repo` scope) in the environment.

Token scope: everything here needs `repo` (private repos) or `public_repo`.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `write` | `true` | Register the action tools at all. `false` composes the package but adds no tools and no approval gate. |
| `credentialRef` | `GITHUB_TOKEN` | Credential reference resolved through the credentials seam, then the environment. Never a token value. |
| `apiBaseURL` | `https://api.github.com` | Set to `https://<host>/api/v3` for GitHub Enterprise Server. |
| `timeoutMs` | `30000` | Per-request timeout; an aborted call reports a readable timeout. |

## Configuration example

```yaml
- id: tool-github-pr-actions
  name: dsh-tool-github-pr-actions
  config:
    credentialRef: GITHUB_TOKEN
    timeoutMs: 30000
```

## Notes

- The tools set `Accept: application/vnd.github+json` and `X-GitHub-Api-Version: 2022-11-28`.
- A merge GitHub refuses (conflicts, required checks, protected branch) surfaces as a readable error, not a silent success.
- `github_pr_update_branch` obeys the repository's allowed update methods; GitHub returns its own message when the method is not permitted.

## License

MITNC — see [LICENSE](LICENSE)