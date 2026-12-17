# Changelog

## [0.2.0](https://github.com/atypica-uk/foundry-plugins/compare/github-v0.1.1...github-v0.2.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* requires @atypica/foundry ^0.2.17 for sidecar descriptor support; policy, writes.authorize and audit callbacks now omit the sidecar descriptor fail-closed and require runtime.broker.mode "host".

### Features

* add sidecar handler bundle to GitHub plugin ([#25](https://github.com/atypica-uk/foundry-plugins/issues/25)) ([b6fb111](https://github.com/atypica-uk/foundry-plugins/commit/b6fb111d050bd3f90986eccec61d170b1f98e5d7))

## [0.1.1](https://github.com/atypica-uk/foundry-plugins/compare/github-v0.1.0...github-v0.1.1) (2026-12-15)


### Features

* add per-agent broker policies and audit attribution ([#21](https://github.com/atypica-uk/foundry-plugins/issues/21)) ([510d0dc](https://github.com/atypica-uk/foundry-plugins/commit/510d0dcd54bd6580262a6191d48a8f3e6a0c2f36))

## 0.1.0 (2026-12-13)


### ⚠ BREAKING CHANGES

* first release of the GitHub REST brokered tool.

### Features

* add a host-side `github_api` brokered tool with a static or refreshing token source, a fixed `api.github.com` path allowlist, bounded reads for repositories, pull requests, issues, comments, reviews, checks, commits, contents, trees, labels, branches, actions runs, users and search.
* writes are opt-in through `writes.allow` for issue create/update, comments, pull-request reviews and label changes, with an optional authorization callback and structured audit entries.
