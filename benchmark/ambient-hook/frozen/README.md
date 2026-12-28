# Ambient Hook sampling inputs

`inputs.tsv` lists the registered path, its byte source and the studies that used
it. The third column distinguishes sampling from `:judge` inputs. The inventory
contains no expected hashes: each verifier compares the full map it computes
against the original registration.

Paths in column two are relative to `benchmark/ambient-hook/`. They name the
existing frozen renderers, translations, protocols and other data. `@` means
the file at the registered path in `sources.zip`. This archive holds the shared
sampling source as **data only**, including code that has since changed. No
Git history, current product sources or network access are needed to read it.

To reproduce the archive from the repository root with Git Bash:

```sh
frozen=benchmark/ambient-hook/frozen
git -c core.autocrlf=false -c core.eol=lf archive --format=zip --output="$frozen/sources.zip" \
  f29096ea3558cb1f45be7782012239cbd599d919 -- $(awk '$2 == "@" { print $1 }' "$frozen/inputs.tsv")
```

Verify the five [offline reports](../../README.en.md#ambient-hook) with
`--check-inputs`. Do not regenerate historical manifests from the live sampler.
