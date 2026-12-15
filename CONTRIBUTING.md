# Contributing

Queue lifecycle/recovery and request/approval lifecycle live in `src/queue-lifecycle.mjs` and `src/request-lifecycle.mjs`. Their JSDoc contracts are checked by `npm run check:types` as part of `npm run check`; no TypeScript compilation is required to run the app. Add runtime regressions at the affected boundary, especially for Stop races, uncertain delivery, callback identity and disposal. Native inspector discovery belongs in `editor-owner/native-discovery.cjs`; it must not enter the core web service.

Use the repository's `.editorconfig` for new edits and preserve existing local style. It matches Git's LF defaults and CRLF Windows scripts; this is not a request to reformat unrelated files. Review shared validation/queue rules before adding a second implementation.

The repository owner maintains the current default branch. Use issues for reproducible bugs and focused proposals, and pull requests for reviewable changes. The latest published release and current default branch are maintained without a guaranteed response time or older-release backport commitment. Report security issues through [SECURITY.md](SECURITY.md).

Start with the [architecture map](docs/ARCHITECTURE.md), [configuration reference](docs/CONFIGURATION.md), and [compatibility boundaries](docs/COMPATIBILITY.md).

## Account-free development setup

Work in a source Git checkout obtained with the README clone instructions. The managed installation is for running the application; it lacks the Git history, test tree, and full development dependencies required by these commands. Source/test links in the documentation refer to this checkout.

Use Node.js 22.13 or later. CI covers Node 22 and 24 on Windows and Linux; the actual application and installation are supported on Windows only.

```sh
npm ci
npm run check
```

`check` runs the source/privacy allowlist, JavaScript syntax validation, local Markdown target checks, and automated tests. It does not configure an installation, sign in, launch the real Codex engine, or submit prompts. Tests use synthetic identities, temporary directories, and local fixtures.

| Command | Purpose |
| --- | --- |
| `node scripts/setup.mjs --help` | Inspect setup options without configuring or starting anything; works on all development platforms. |
| `npm test` | Run the automated Node test suite. |
| `npm run check:syntax` | Parse maintained JavaScript sources, scripts, companions, and tests. |
| `npm run check:docs` | Check local Markdown file/directory targets; external URLs and anchor destinations still need manual review. |
| `npm run check:format` | Enforce formatting of critical lifecycle and storage boundaries. |
| `npm run check:distribution` | Build and verify the actual clean source archive in isolation (Python needed for ZIP extraction). |
| `node scripts/check-native-drafts.mjs --extension <official-extension-directory>` | Inspect exact native draft artifact/method fingerprints without loading the extension or touching native state; matching persisted CAS evidence still leaves composer writes disabled. |
| `npm run check:upstream -- --codex <path>` | Check the exact declared upstream CLI without an account or model calls. |
| `npm run check:release` | Check tracked and nonignored new source files against the source/privacy policy. It is not a full secret detector. |
| `npm audit --audit-level=moderate` | Query dependency advisories; needs registry access and does not replace code review. |

Investigate a failing check before changing its expectation. Add regression coverage when a change addresses behavior that could recur, especially security boundaries, native ownership, delivery ordering, Stop recovery, and duplicate prevention. Match tests to observable outcomes; avoid duplicating the implementation as the sole oracle.

## Browser fixtures

Install Playwright WebKit, then run the maintained checks:

```sh
npx playwright install webkit
node scripts/draft-browser-check.mjs --webkit
node scripts/live-draft-browser-check.mjs --webkit
node scripts/approval-browser-check.mjs --webkit
node scripts/history-browser-check.mjs --webkit
node scripts/create-receipt-browser-check.mjs
node scripts/schedule-receipt-browser-check.mjs
node scripts/schedule-revision-browser-check.mjs
node scripts/goal-receipt-browser-check.mjs
node scripts/plan-browser-check.mjs --webkit
node scripts/live-ui-browser-check.mjs --webkit
node scripts/child-stream-browser-check.mjs --webkit
node scripts/queue-browser-check.mjs --webkit
node scripts/queue-receipt-browser-check.mjs
node scripts/composer-receipt-browser-check.mjs
node scripts/composer-reload-browser-check.mjs
node scripts/composer-prepare-browser-check.mjs
node scripts/composer-draft-retirement-browser-check.mjs
node scripts/stop-receipt-browser-check.mjs
node scripts/stop-new-intent-browser-check.mjs
node scripts/stop-fallback-browser-check.mjs
node scripts/native-review-lifetime-browser-check.mjs
node scripts/media-route-browser-check.mjs
node scripts/device-browser-check.mjs --webkit
node scripts/phone-recovery-browser-check.mjs
```

On Linux, WebKit also needs system dependencies; CI uses `npx playwright install --with-deps webkit`. The commands above select WebKit; the phone-recovery and receipt checks always use it. The fixtures exercise the application UI and encrypted channel with synthetic data at the iPhone 13 Pro viewport. They do not establish exhaustive accessibility, physical-device, Windows installation, or upstream native compatibility.

## Companion package verification

With Python 3 available as `python` on PATH, run the separate package check from the source checkout:

```sh
npm run check:package
```

It builds both real VSIX packages in an isolated temporary source copy, checks their contents and metadata, and does not install extensions or access an account. Python is not required for `npm run check`, which remains the Node-only source verification command. A package check does not establish that the companions activate correctly in a real VS Code installation.

## Updating the preview

Generate a screenshot of the real UI with synthetic data:

```sh
npx playwright install webkit
node scripts/queue-browser-check.mjs --webkit --screenshot
```

The check saves `runtime/queue-fixture.png` at a 1040 × 740 CSS-pixel viewport, then runs the phone-sized queue checks. It intercepts network traffic and does not access your Codex account or native storage. Linux may need `npx playwright install --with-deps webkit`.

Inspect the entire screenshot for private content before copying it to `docs/images/queue-fixture.png`. Update the image's exact digest in `scripts/check-release.mjs`; the release gate rejects other images and unreviewed changes. Browser/font changes can alter pixels. Use only synthetic content, never a personal conversation. The generated preview is covered by the project's MIT license.

## Generated browser bundles

Edit the source in `src/wire.mjs` and `src/channel-crypto.mjs`, then regenerate the checked-in browser bundles:

```sh
npm run build:wire
npm run build:crypto
git diff -- public/wire.js public/channel-crypto.js
```

Include expected generated changes in the same contribution. From the committed revision, CI rebuilds both bundles and requires `git diff --exit-code -- public/wire.js public/channel-crypto.js` to succeed. Update [third-party notices](docs/THIRD-PARTY-NOTICES.md) if bundled third-party content changes.

## Changes and evidence

Keep changes focused. Explain the problem, resulting behavior, relevant tradeoffs, and what was checked. Identify tests that were not run and meaningful remaining uncertainty. Preserve the existing style in touched code; a large unrelated formatting rewrite makes behavior changes harder to review.

A native integration change should state its capability and upstream assumptions. Record exact versions and a synthetic scenario for any live compatibility claim. Test the relevant native workflow after upstream integration changes; account-free fixtures alone do not establish native-version compatibility.

Dependabot groups only minor/patch formatting and Node type-definition updates. Runtime/protocol dependencies, Playwright, build tools, major changes and pinned Actions remain separately reviewable. Follow [GitHub's grouping reference](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference#groups); grouping does not authorize automatic merging or replace the required checks. A protocol, encryption, native adapter or bundled-runtime update needs its relevant compatibility, package and browser evidence in addition to the normal suite.

Use synthetic chat IDs, reserved example domains, and temporary directories. Do not commit runtime files, account exports, local configuration, logs, personal device names, pairing links, or conversation screenshots. Public bug reports should contain the smallest sanitized reproduction and an account-free test when possible. Scan source and history with redacted Gitleaks output as described in the [release checklist](docs/RELEASE.md).

AI-assisted work follows the same requirements: verify APIs and dependencies, read the resulting changes, test intended behavior, and provide evidence for completion claims. Use [AGENTS.md](AGENTS.md) as the repository entry point for agents; avoid pasting private chat logs or unverified generated reports into documentation.

## Live integration checks

`npm run smoke` is an optional live integration check. It starts real Codex work and may consume usage. Run it deliberately against an installation that can safely perform test work. It is excluded from normal checks and CI.

Do not reload editors, stop backends, change permissions, or submit prompts as a side effect of inspecting the repository. Native VS Code remains the primary interface. Capability detection should report unsupported features without changing native files or treating unknown delivery as safe to repeat.

Main requires pull requests and nine strict CI contexts for administrators too: the Windows/Linux runtime matrix, browser, secrets, both upstream checks and the packaged Windows application. This solo project requires no independent approval; do not describe an automated pass or maintainer self-review as independent review. Changes to protection settings need an observed readback, not just documentation.
