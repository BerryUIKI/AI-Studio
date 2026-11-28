# Changelog

All notable changes to Berry AI Studio are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

(none)

## [0.1.2] - 2026-11-28

Rolls the v0.1.1 candidate forward onto current `dev` so the shipped package
contains the credential and session-token hardening that landed after the
candidate branch was cut.

### Security

- Credentials: enforce 0600 permissions on the non-Windows credential file and
  abort the save when the mode cannot be restricted, instead of silently
  storing a world-readable secret (`#101`).
- Settings: make the agent API key field write-only — the stored secret is
  never re-displayed, an empty submission keeps the stored key, and the
  placeholder hints at the redacted value (`#101`).
- Session: require the per-launch session token on sensitive reads and
  mutations (execution, engine lifecycle, downloads, credentials, shutdown)
  and on the workflow websocket, stop publishing the token through
  `/api/v1/info`, deliver it to the packaged app via the served index page
  and to the dev server through an origin-gated endpoint (`#102`).
- Native clients: publish the session token to the application data directory
  and present it from the launcher and desktop shell, so engine lifecycle and
  shutdown stop failing with HTTP 401; send the token on the two remaining
  canvas uploads and protect `POST /api/v1/projects` (`#102`, `#252`).

## [0.1.1] - 2026-11-13

First release candidate after the v0.1.0 baseline. Focused on review-driven
correctness fixes rather than new capability, plus a first-image onboarding
guide merged from `dev` before the acceptance gate.

### Added

- Canvas: guide a new user to a first image with a readiness-driven setup panel
  that points at cloud setup, engine install or model browsing (`#246`).
- Release: add a Chinese acceptance execution guide, an evidence bundle scaffold
  (`scripts/acceptance_bundle.py`), a ComfyUI txt2img smoke test, and a workflow
  that uploads the reviewed evidence bundle for the release gate.

### Fixed

- Canvas: open the model access console from the first-image guide instead of
  calling the removed cloud key modal, which broke `tsc` on this branch.
- Agent: stop starting llama-server inside a chat request and show when a reply
  came from the rule engine or degraded inference (`#244`).
- Projects: keep work recoverable when a project action fails, and gate window
  close and shutdown on a successful save (`#230`).
- Engines: report observed service health separately from process ownership,
  retain the Starting state, and report failed stop attempts (`#231`).
- Engines: route native engine views by the selected connection, retain complete
  HTTP(S) endpoints, start the selected engine, and withhold lifecycle controls
  from external engines (`#232`).
- Cloud: supply the configured provider and model fallback when only the legacy
  OpenAI configuration is present (`#233`).
- Canvas: keep task, error and cancellation feedback visible inside the active
  Inpaint and Upscale dialogs, and allow those dialogs to scroll (`#234`).
- Canvas: make the model inventory shortcut reopen on the inventory tab, and
  honour externally selected connections (`#235`).
- Canvas: preserve an explicit zero seed and label random or empty input
  distinctly (`#236`).
- Runtime: exercise the real asynchronous download stream protocol in tests
  instead of leaving unresolved-mock warnings (`#238`).

### Changed

- Docs: rewrite the README around the selection-based workflow with product
  illustrations (`#247`).
- Tests: declare the pytest async fixture event-loop scope explicitly, removing
  the last backend configuration warning (`#241`).

### Build

- Build: validate the Tauri v2 `frontendDist` path before packaging and reject a
  missing or reversed build order instead of warning (`#239`).
- Desktop: align both Tauri dialog plugins on 2.7.3 and add a Tauri CLI
  compatibility check to CI (`#240`).
- CI: run the CI workflow on pushes to and pull requests targeting
  `release/**` branches, so release stabilization gets the same checks as
  integration without waiting for the release PR.

### Known limitations

This release candidate has not completed live acceptance. Local ComfyUI and
WebUI inference, authorized cloud-provider journeys, GUI layout at supported
display scales, and clean Windows installation remain unverified; see
[docs/RELEASE_ACCEPTANCE_GATE.md](docs/RELEASE_ACCEPTANCE_GATE.md) and the
[2026-11-01 review follow-up](docs/reviews/2026-11-01-acceptance-follow-up.md).

[Unreleased]: https://github.com/BerryUIKI/AI-Studio/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/BerryUIKI/AI-Studio/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/BerryUIKI/AI-Studio/compare/v0.1.0...v0.1.1
