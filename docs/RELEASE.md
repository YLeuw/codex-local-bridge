# Versions and releases

Download named versions from [GitHub Releases](https://github.com/YLeuw/codex-local-bridge/releases). Version `0.5.0-alpha.1` adds the experimental Windows installer; earlier releases contain source only. Follow [Getting started](GETTING-STARTED.md). No upstream editor/Codex executables, local credentials, runtime data or machine-configured VSIX files belong in a public release.

## Version policy

Application tags match `package.json` and `package-lock.json`: `v<version>`. A prerelease suffix such as `-alpha.1` identifies experimental behavior. While the application is below 1.0, minor versions may introduce incompatible behavior; patch versions fix compatible behavior. Release notes must describe changed configuration/storage contracts and upgrade steps.

The [1.0 compatibility contract](COMPATIBILITY.md#10-compatibility-contract) defines supported public behavior and configuration/storage upgrade contracts: compatible fixes use patch versions, compatible additions use minor versions, and incompatible contract changes use major versions. See [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The latest published release and current default branch receive fixes without an older-version backport or response-time promise.

The two companions have separate package versions because they load inside VS Code independently. Every release manifest identifies their source versions. Active editor sessions keep their loaded companion version. Updated controls become available when VS Code next loads the updated extension; installing files or reconnecting the website does not activate them. Browser build IDs identify static content, not a separate product version.

## What the download proves

- `codex-local-bridge-<version>-source.zip` is built from the tagged Git commit with a stable archive prefix.
- `release-manifest.json` records the source commit/date, application and companion versions, declared compatibility scope, archive size and digest.
- `SHA256SUMS` covers the source ZIP and manifest. On Windows, compare `Get-FileHash -Algorithm SHA256 <download>` with its entry. Checksums detect changed bytes; they do not establish trust in an unrelated download site.
- The [release workflow](../.github/workflows/release.yml) reruns the [CI workflow](../.github/workflows/ci.yml), including Windows/Linux Node 22/24, extracted-archive checks, WebKit fixtures, package checks, secret/history scanning and exact upstream protocol checks. Reports belong to that tag/commit, not an earlier green branch.
- Before building publication assets, a separate gate requires the latest successful `CodeQL` aggregate from GitHub Advanced Security for the exact source commit. Successful analysis jobs alone do not satisfy it. If GitHub analyzed only a merged PR head, the gate requires a unique associated PR merged into the repository's verified default branch and identical head/release Git trees. Missing, pending, failed, ambiguous or different-tree evidence blocks publication.

An upstream protocol report is not certification of native inspector compatibility, a physical phone, fresh Windows installation, rollback, security audit or months of uptime. See the [versioned compatibility evidence](COMPATIBILITY.md#versioned-evidence).

## Verify a download

1. Open the selected version on this repository's [Releases page](https://github.com/YLeuw/codex-local-bridge/releases) and read its limitations and upgrade notes. Download the named installer, `SHA256SUMS`, `windows-release.json` and `release-manifest.json` from that same release. The version and source commit in the two manifests must agree.
2. In PowerShell, replace `<version>` below with that release's version. Compare the resulting SHA256 with the installer's exact filename in `SHA256SUMS`; do not run it if the file is absent from the list or the digest differs.

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath '.\CodexBridge-<version>-win-x64-Setup.exe'
```

3. If you have GitHub CLI and the release is marked **Immutable**, verify its release attestation and downloaded installer as described in [GitHub's release integrity guide](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/verify-release-integrity). Replace `<version>` in both commands:

```powershell
gh release verify 'v<version>' --repo YLeuw/codex-local-bridge
gh release verify-asset 'v<version>' '.\CodexBridge-<version>-win-x64-Setup.exe' --repo YLeuw/codex-local-bridge
```

A checksum downloaded beside an installer detects mismatched bytes; it does not authenticate the publisher. These checks do not provide a Windows publisher certificate. For source builds, use the uploaded `codex-local-bridge-<version>-source.zip` listed in `SHA256SUMS`. GitHub's automatic **Source code** downloads are separate archives and are not the named source asset in this manifest.

## Prepare a release

1. Update the application/lockfile version together, write a matching version section in [Changelog](CHANGELOG.md), and update configuration, security, operations and compatibility guidance where behavior changed.
2. Review exact dependency pins, upstream npm integrity and native evidence scope. Never silently broaden a compatibility target.
3. Run `npm ci`, `npm run check`, `npm run check:package`, all documented WebKit fixtures and the declared upstream checks. Rebuild browser bundles and require no generated diff. Scan source and full Git history with the pinned Gitleaks version in CI.
4. Commit the candidate. From a clean checkout, run `npm run check:distribution` and `npm run build:release -- --tag v<version> --out <new-directory>`. The distribution check extracts the actual archive, installs its locked dependencies and runs account-free syntax, docs, static, formatting and behavior checks outside the original checkout. Git supplies a temporary file inventory for source checks; no commit history is fabricated. No installation/account/native-editor acceptance is implied.
5. Review the final PR and exact-head CI/CodeQL results. Merge into the default branch and require its verification results before creating the matching version tag at that exact commit.
6. Push the tag. The release workflow accepts only a default-branch commit with the matching package version. It creates a draft, uploads all source assets and checksums, then publishes. Prerelease versions are marked as such. Existing assets are not overwritten on rerun; resolve a failed draft deliberately or use a new version for corrections.
7. Verify published assets against the manifest and checksums, the tag's source commit and workflow result. Where GitHub immutable releases are enabled, check the release's Immutable indicator and use `gh release verify <tag>` / `gh release verify-asset <tag> <file>` as supported by your GitHub CLI. See [GitHub's integrity guidance](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases).

Do not republish a version with different contents. A correction gets a new identifier. Keep private test logs, pairing links, device/workspace names and operational backups out of notes and artifacts. Preserve native ownership, permissions, uncertain deliveries and Stop intent during any local upgrade; see [Operations](OPERATIONS.md#upgrading-an-installation).

## Windows application assets

The [Windows application workflow](../.github/workflows/windows-application.yml) runs for proposed changes and releases. It fetches an exact Node 24 runtime archive with a pinned digest and license, builds a self-extracting GUI and generic companions, and verifies the packaged lifecycle and rendered setup views. Git, npm, Python and compilation are build-runner requirements; target users need .NET Framework 4.8, Microsoft VS Code with official Codex, and Tailscale.

A release includes `CodexBridge-<version>-win-x64-Setup.exe` and `windows-release.json` alongside the source assets. The collector refuses validation builds, foreign source revisions, version mismatches or changed executable bytes before extending `SHA256SUMS`. The release job creates [GitHub artifact attestations](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations) for the published bytes. Verify them with `gh attestation verify <file> --repo YLeuw/codex-local-bridge`; attestations establish workflow provenance and do not replace an independent code audit.

Executables are **unsigned**: no Windows publisher certificate is available. Checksums and GitHub attestations are separate from Authenticode signing. Release notes disclose missing clean-machine, interactive/reboot and physical-phone evidence. The declared compatibility scope stays within the observed and fixture-tested boundaries; the version label does not certify broader installation coverage. Legacy managed installations are not adopted by graphical setup. See [installation lifecycle](INSTALLATION-LIFECYCLE.md) before upgrading an existing deployment.

## Extending installation and phone coverage

Use these checks before extending installation or physical-phone claims beyond the [declared compatibility contract](COMPATIBILITY.md#10-compatibility-contract). They are additional evidence for those claims; release notes retain any unverified scenarios. Use disposable workspaces and synthetic messages. Record the candidate commit, installer digest, Windows, VS Code, Codex/companion versions and phone OS/browser in the release evidence; keep private logs out of public notes.

- Complete first install, prerequisite discovery, folder selection, private Tailscale setup and explicit browser-key comparison/approval. Check the selected destination and settings after reopening the PC app.
- Exercise Start, Stop, sign-in startup and reboot. Check the selected AC/battery keep-awake policy and overdue Queue delivery after the PC returns. A deliberate Stop must remain stopped.
- On the physical phone, check pairing, history, text/photo input, Queue, Steer, Stop, questions and approval controls. Disconnect and reconnect Tailscale and the browser; reconcile uncertain actions before retrying them.
- Upgrade a prior supported packaged version, exercise rollback, and verify that drafts, schedules, delivery identities and phone revocation survive without replaying work or replacing native editor sessions. Check the separate legacy upgrade guidance when relevant.
- Uninstall with default data retention and confirm that unrelated processes, editor settings and Tailscale routes remain intact. Test explicit data removal only on disposable fixture data.

Synthetic lifecycle and WebKit checks cover different boundaries. Missing manual scenarios remain identified as unverified in the release notes and [compatibility scope](COMPATIBILITY.md); a version number alone supplies no acceptance evidence.
