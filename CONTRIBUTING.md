# Contributing

## Setup

Install Node.js 22.19+, npm, Git, stable Rust, and native linker tools (macOS Xcode CLI Tools; Windows MSVC + Git Bash; Linux `bubblewrap` with unprivileged namespaces).

```sh
git clone --recurse-submodules https://github.com/zhexusun10/pi-n.git
cd pi-n
npm ci --ignore-scripts
npm run pi:setup
npm run dev
```

- Production UI: `npm run build && npm start`
- Desktop shell: `npm run desktop:dev` / `npm run desktop:build`
- Targeted tests: `npm run test:list` (run only the smallest targeted file/filter for your change)
- Without running tests: `npm run test:inventory` checks suite wiring; after Pi setup, `npm run check:tests` type-checks TypeScript tests and browser fixtures.
- [Runtime architecture and invariants](docs/architecture/runtime.md): Run ownership, projection ordering, lock rules and focused checks.

Never commit credentials, `.env`, auth files, or local `engine/model-data-local/` overrides. Report security issues privately per [SECURITY.md](SECURITY.md).

## Releases

A `v*` tag builds and verifies the release assets, then uploads them to a GitHub release draft. To publish a stable release automatically, push the release commit to `main` first, then create and push a tag with `git tag -a vX.Y.Z -m 'Publish-Release: true'`. The draft is published only after asset and updater signature verification and a successful Planner Source Contract run for the same commit on `main`. Other tags still leave a draft for manual review.
