# Packages

Plugin packages live here. Each package is independently versioned and
published under the `@atypica` npm scope. A package declares
`@atypica/foundry` as a peer dependency, builds ESM to `dist/`, and exports a
named factory that returns a `FoundryPlugin` or a plugin section.

See the [plugin contract](https://github.com/atypica-uk/codename-foundry/blob/main/docs/superpowers/specs/2026-12-07-plugin-contract-design.md).
