# Contributing

## Setup

Install Node.js 22.19+, npm, Git, stable Rust and native build tools (Xcode Command Line Tools on macOS; MSVC Build Tools and Git Bash on Windows). On Linux, Compile also requires `bubblewrap` at `/usr/bin/bwrap` and permission to create unprivileged namespaces.

```sh
git clone --recurse-submodules https://github.com/zhexusun10/pi-n.git
cd pi-n
npm ci --ignore-scripts
npm run pi:setup
npm run dev
```

The browser UI hot-reloads. `npm run dev` uses the same verified engine snapshot for Home, Direct and Compile for the lifetime of the backend. Restart dev after editing the engine or its execution contract.

- Production UI: `npm run build && npm start`
- Desktop shell: `npm run desktop:dev` / `npm run desktop:build`
- Targeted tests: `npm run test:list` (run only the smallest targeted file/filter for your change)
- Without running tests: `npm run test:inventory` checks suite wiring; after Pi setup, `npm run check:tests` type-checks TypeScript tests and browser fixtures.
- [Native acceptance checks](scripts/native-acceptance/README.en.md): offline probes and disposable VM requirements.
- [Runtime architecture and invariants](docs/architecture/runtime.md): Run ownership, projection ordering, lock rules and focused checks.

Never commit credentials, `.env`, auth files, or local `engine/model-data-local/` overrides. Report security issues privately per [SECURITY.md](SECURITY.md).

## CI

Planner Source Contract compares PRs with their base and main pushes with the last successful main push, including changes from cancelled runs. Documentation-only edits and gallery updates run the link check without installing dependencies. Frontend-only changes run script, type, unit and browser checks. Other changes also run the Linux backend and Pi suites, plus native checks on Linux, macOS and Windows with `npm run test:prewarm:smoke`.

Native pushes to `main` also verify case-sensitive APFS and Windows recovery. A newer push does not cancel checks for a commit being released. The mocked browser gate runs on Linux; macOS runs native browser acceptance. Nightly runs (04:17 UTC) and **Run workflow** add the full admission matrix, extended macOS backend and environment checks, and dependency probes. Use Browser Audit for the separate full browser suites.

## Releases

A `v*` tag packages all targets in parallel. Apple Silicon smoke tests start as soon as the ARM64 artifacts are ready. A successful Planner Source Contract push on `main` with **Native release checks** for the exact commit satisfies source verification. A missing or path-filtered run requires the tag to run the full source matrix. Failed or cancelled main checks block the release; rerun those first. A single unassigned or disconnected build or Apple Silicon runner is retried once, not a test failure or a cancelled run.

To publish a stable release automatically, push the release commit to `main` first, then create an annotated tag with `git tag -a vX.Y.Z -m 'Publish-Release: true'` and push it with `git push origin vX.Y.Z` (replace `X.Y.Z` with the release version). The draft is published only after asset and updater signature verification and a successful Planner Source Contract run for the same commit on `main`. Other tags still leave a draft for manual review.
