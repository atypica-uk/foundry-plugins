# Changelog

## [0.2.0](https://github.com/atypica-uk/foundry-plugins/compare/http-get-v0.1.2...http-get-v0.2.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* requires @atypica/foundry ^0.2.17 for sidecar descriptor support; authorize and audit callbacks now omit the sidecar descriptor fail-closed and require runtime.broker.mode "host".

### Features

* add sidecar handler bundle to http-get plugin ([#23](https://github.com/atypica-uk/foundry-plugins/issues/23)) ([59029a1](https://github.com/atypica-uk/foundry-plugins/commit/59029a19c64930bd699c4735b8e67692361a7770))

## [0.1.2](https://github.com/atypica-uk/foundry-plugins/compare/http-get-v0.1.1...http-get-v0.1.2) (2026-12-15)


### Features

* add per-agent broker policies and audit attribution ([#21](https://github.com/atypica-uk/foundry-plugins/issues/21)) ([510d0dc](https://github.com/atypica-uk/foundry-plugins/commit/510d0dcd54bd6580262a6191d48a8f3e6a0c2f36))

## [0.1.1](https://github.com/atypica-uk/foundry-plugins/compare/http-get-v0.1.0...http-get-v0.1.1) (2026-12-12)


### Bug Fixes

* refuse IPv6 transition ranges in http_get ([#3](https://github.com/atypica-uk/foundry-plugins/issues/3)) ([e742178](https://github.com/atypica-uk/foundry-plugins/commit/e7421786f9cec1ade9a920301ebacb622ec46240))
