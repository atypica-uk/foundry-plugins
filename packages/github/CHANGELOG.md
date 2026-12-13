# Changelog

## 0.1.0 (2026-12-13)


### ⚠ BREAKING CHANGES

* first release of the GitHub REST brokered tool.

### Features

* add a host-side `github_api` brokered tool with a static or refreshing token source, a fixed `api.github.com` path allowlist, bounded reads for repositories, pull requests, issues, comments, reviews, checks, commits, contents, trees, labels, branches, actions runs, users and search.
* writes are opt-in through `writes.allow` for issue create/update, comments, pull-request reviews and label changes, with an optional authorization callback and structured audit entries.
