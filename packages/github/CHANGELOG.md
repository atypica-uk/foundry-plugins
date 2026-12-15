# Changelog

## [0.1.1](https://github.com/atypica-uk/foundry-plugins/compare/github-v0.1.0...github-v0.1.1) (2026-12-15)


### Features

* add per-agent broker policies and audit attribution ([#21](https://github.com/atypica-uk/foundry-plugins/issues/21)) ([510d0dc](https://github.com/atypica-uk/foundry-plugins/commit/510d0dcd54bd6580262a6191d48a8f3e6a0c2f36))

## 0.1.0 (2026-12-13)


### ⚠ BREAKING CHANGES

* first release of the GitHub REST brokered tool.

### Features

* add a host-side `github_api` brokered tool with a static or refreshing token source, a fixed `api.github.com` path allowlist, bounded reads for repositories, pull requests, issues, comments, reviews, checks, commits, contents, trees, labels, branches, actions runs, users and search.
* writes are opt-in through `writes.allow` for issue create/update, comments, pull-request reviews and label changes, with an optional authorization callback and structured audit entries.
