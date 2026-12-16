---
description: Fetch CodeQL alerts from GitHub and verify them against the scanned source
argument-hint: "[alert-number-or-url ...]"
---
Review CodeQL alerts: $ARGUMENTS

An alert URL supplies the repository and alert number. For bare alert numbers, use the current checkout's GitHub repository unless the user names another one. Use the requested ref or the repository's default branch. With no alert numbers, review the open CodeQL alerts on that ref. `gh repo view --json nameWithOwner,defaultBranchRef` identifies the repository and its default branch.

## Fetch the alert and its instance

Set `repo` to `OWNER/REPO`, `ref` to the full ref, and `number` to the alert number when fetching one alert. Branch refs use `refs/heads/<branch>` and GitHub PR merge refs use `refs/pull/<number>/merge`.

```sh
gh api --method GET --paginate --slurp "repos/$repo/code-scanning/alerts" \
  -f state=open -f tool_name=CodeQL -f "ref=$ref" -F per_page=100 |
  jq '[.[][] | {number, html_url, state, rule: .rule.id, instance: .most_recent_instance}]'

gh api "repos/$repo/code-scanning/alerts/$number" \
  --jq '{number, html_url, state, fixed_at, dismissed_reason, tool: .tool.name, rule, most_recent_instance}'

gh api --method GET --paginate --slurp "repos/$repo/code-scanning/alerts/$number/instances" \
  -f "ref=$ref" -F per_page=100 | jq '[.[][]]'
```

Use the instance for the requested ref. Record its `commit_sha`, `analysis_key`, `category`, location, classifications, and `message.text`. Keep the rule's `security_severity_level` separate from its `severity` field. If the branch has advanced or the alert is marked fixed, check the newer source to distinguish the original finding from current exposure. Confirm that `gh` succeeded before interpreting piped output. Report the repository or alert affected by any API error.

If the finding depends on a data flow, look for the analysis matching the instance's commit, analysis key, and category. Use the matching analysis `id` to retrieve the SARIF result for that alert when GitHub provides it.

```sh
gh api --method GET --paginate --slurp "repos/$repo/code-scanning/analyses" \
  -f tool_name=CodeQL -f "ref=$ref" -F per_page=100 |
  jq '[.[][] | {id, commit_sha, analysis_key, category, created_at, error}]'

gh api -H 'Accept: application/sarif+json' "repos/$repo/code-scanning/analyses/$analysis_id" |
  jq --arg number "$number" '[.runs[].results[]? |
    select((.properties["github/alertNumber"] | tostring) == $number) | {locations, codeFlows}]'
```

If there is no `codeFlows` entry, trace the relevant calls from the reported location in source. [GitHub Code Scanning REST API](https://docs.github.com/en/rest/code-scanning/code-scanning)

## Verify against the source

Read the complete relevant files at the instance's `commit_sha`. Set `sha` to that commit and `path` to the repository-relative file path. Use `git show` if the commit is available locally. Otherwise use the GitHub Contents API with the commit SHA as `ref`, encoding reserved URL characters in path segments.

```sh
git show "${sha}:${path}"

gh api --method GET -H 'Accept: application/vnd.github.raw+json' \
  "repos/$repo/contents/$path" -f "ref=$sha"
```

For each finding, trace the value from its source through validation, escaping, type checks, or size limits to the flagged operation. Check real callers to determine who controls the input and whether the path runs in production, a local tool, or a test. Inspect existing tests for the behavior they actually assert. For a regex performance alert, reason about how matches and failures advance through the input and whether that input can reach the expression in normal use.

Use one verdict per alert:

- **Confirmed** when the source supports the reported behavior. State the observable effect and any preconditions. If the behavior is a test gap, explain what regression the assertion could miss.
- **False positive** when a specific guard, trusted value, or use context makes the reported effect inapplicable. Cite the code that establishes this.
- **Unverified** when a missing scan, source revision, call path, or runtime fact prevents a verdict. Say what evidence is missing.

## Report

Give the scanned ref and commit. For each alert, include its GitHub link, rule, location, verdict, and a short source-based explanation of the impact. Distinguish confirmed behavior from GitHub's severity label. State whether the conclusion comes from source review or existing tests, and identify any unverified runtime impact. Use read-only GitHub calls for the review.
