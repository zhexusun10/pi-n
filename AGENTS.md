## Compatibility

Support only the data structures, storage formats, and protocols defined by the current Piⁿ code. No previous Piⁿ release is a compatibility target. Do not add or retain migrations, fallback parsers, or version-specific branches solely to support older releases.

- **Settings:** Always use the current default for each incompatible setting. Keep compatible settings unchanged. If the entire settings document is incompatible, use all current defaults.
- **Other persisted data:** Report unsupported formats explicitly and preserve the originals. Never reset Run history, events, or sessions to defaults.

## Code review

For each finding, first determine whether the root cause is unnecessary coupling or an architectural flaw. If so, fix the design rather than patching individual call sites. Clarify ownership, correct dependency boundaries, or move duplicated rules to a single authoritative implementation. Verify the fix at that boundary.

## Tests and changelog

Run only targeted test file, case filter, or Cargo `--lib` filter for your change (`npm run test:list` lists suites).

Record notable changes under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
