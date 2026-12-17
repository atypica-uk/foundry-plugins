# Releasing

Each plugin package is versioned and published independently. Release Please
reads conventional commits and opens a release pull request; merging it makes
the release workflow tag the package and publish it to npm through trusted
publishing (OIDC), with provenance.

## Toolchain

Run npm commands through the repository toolchain:

```sh
mise exec -- npm publish --access public
mise exec -- npm trust github ...
```

The system npm may be older than 11.15, which lacks `--allow-publish` and the
trusted-publishing behaviour. `mise.toml` pins Node 26.14, whose npm is 11.21.3.
Trusted publishing also requires the package to exist on npm before a trusted
publisher can be attached.

## Versioning policy

- **Independent versions.** A package's version only follows its own changes.
  Tags are `<package-directory>-v<version>`, for example `http-get-v0.1.0`.
  Release Please keeps one manifest entry per package.
- **Peer range tracks the current core minor.** Every package declares
  `@atypica/foundry` as a peer dependency and pins the range to the core minor
  it was built against, currently `^0.2.17` for the sidecar-capable plugin
  releases. Core patch releases inside that minor are compatible. A core
  **minor** release requires a plugin release that raises the peer range; do not
  widen it silently.
- **No `workspace:` dependencies in published manifests.** Depend on
  `@atypica/foundry` as a peer and on vendor SDKs as normal dependencies. If a
  future package needs another plugin at runtime, use a published version
  range, not the workspace protocol.

The npm client required for trusted publishing is bundled with Node 26
(npm 11.5.1 or newer). The release workflow fails early if the runner npm is
older.

## Release flow

1. Land conventional commits on `main`.
2. Release Please opens or updates a release PR with the version bumps and
   `CHANGELOG.md` files.
3. Merge the release PR. The `Release` workflow creates the tags and publishes
   only the packages listed in `paths_released`.
4. To publish an existing tag manually, run the `Release` workflow with
   `workflow_dispatch` and pass the tag (for example `http-get-v0.1.0`).

The publish job skips a package version that already exists on npm, so a rerun
after a partial failure is safe.

`GITHUB_TOKEN`-created release PRs do not trigger CI. Either configure the
`RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY` secrets with access to this
repository, or accept the publish job's checks as the gate.

## Scaffold packages

A package that has no implementation yet starts at `0.0.0` and is published
under the `bootstrap` tag:

```sh
cd packages/<name>
mise exec -- npm publish --access public --tag bootstrap
```

Then bootstrap its trusted publisher as in the checklist below. The first real
implementation must land as a breaking `feat!:` change, so Release Please bumps
`0.0.0` to `0.1.0` and publishes it to `latest`.

The first publish of a new package name creates a permanent `0.0.0-stage`
placeholder ("Temporary package placeholder for staged publishing"). The real
version can take several minutes to appear, so `npm view` may return 404 until
then. The first publish also sets `latest` to the new version even when
`--tag bootstrap` is used; the first real release moves `latest` forward.
Staged approval is only involved when you use `npm stage publish` (or a
policy/trusted publisher that stages); a normal interactive `npm publish`
publishes directly once processing finishes.

To publish and trust several scaffolds in one pass (each publish may prompt for
an OTP):

```sh
for pkg in opentelemetry vertex; do
  (cd "packages/$pkg" && mise exec -- npm publish --access public --tag bootstrap)
  mise exec -- npm trust github "@atypica/foundry-plugin-$pkg" \
    --repo atypica-uk/foundry-plugins \
    --file release.yml \
    --environment npm \
    --allow-publish -y
done
```

## Bootstrap a new package

npm requires a package to exist before a trusted publisher can be attached, so
the first version is published manually.

1. Make sure `package.json` has:
   - `name` under the `@atypica` scope, `private` unset or `false`
   - `repository.url` pointing at this repository and
     `repository.directory` pointing at the package
   - `publishConfig.access: "public"`, `engines.node`, `sideEffects: false`
   - `main`, `types`, `exports` and a `files` list that includes `dist`
   - `prepack` (build) and `prepublishOnly` (typecheck and test)
2. Add the package path to `release-please-config.json` (with its component
   name and changelog path) and `.release-please-manifest.json` at its current
   version.
3. Build, test and inspect the tarball:
   ```sh
   mise run install
   mise run build
   mise run pack-smoke
   npm pack --dry-run
   ```
4. Publish the first version manually as an npm owner of the `atypica` org,
   using a short-lived granular token or interactive 2FA:
   ```sh
   cd packages/<name>
   npm publish --access public
   ```
   Revoke the token immediately afterwards, then create and push the matching
   tag so the history matches later releases:
   ```sh
   git tag <name>-v<version>
   git push origin <name>-v<version>
   ```
   The bootstrap version is published with a token or 2FA, so only later
   versions carry provenance.
5. Create an `npm` environment in the repository settings if it does not exist;
   the publish job uses it. Add required reviewers if you want a manual gate.
6. Configure the trusted publisher for that package (npm 11.10+ and account
   2FA required):
   ```sh
   npm trust github @atypica/foundry-plugin-<name> \
     --repo atypica-uk/foundry-plugins \
     --file release.yml \
     --environment npm \
     --allow-publish
   npm trust list @atypica/foundry-plugin-<name>
   ```
7. Add the package to the table in `README.md`.
8. Prove the automation with a follow-up `fix:` commit: Release Please should
   open a patch release, and merging it should publish through OIDC without an
   `NPM_TOKEN`.
9. For a package in the first-party set, add the install command to Foundry's
   `docs/guide/plugins.md` and close the matching roadmap item (R6 for the
   plugin publishing work).

## Local checks

`mise run pack-smoke` is the installability proof: it packs every public
package, installs the tarball and the package's peer range into a clean project,
typechecks an import, and imports the package at runtime. CI runs the same
task.
