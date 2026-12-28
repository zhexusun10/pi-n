"""Fingerprint the original inputs of a sealed study, never the current sampler."""
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile

FROZEN = Path(__file__).resolve().parent / "frozen"


def sampled_inputs(study):
    # The inventory is independent of the manifest under test. A missing or
    # extra registration must fail comparison, not change which files we read.
    result = {}
    with ZipFile(FROZEN / "sources.zip") as sources:
        for row in (FROZEN / "inputs.tsv").read_text(encoding="utf8").splitlines():
            name, source, studies = row.split("\t")
            if study not in studies.split(","):
                continue
            if name in result:
                raise ValueError(f"Duplicate frozen input for {study}: {name}")
            # Archived code is data only. Never import or extract it, and never
            # substitute a working-tree file if a snapshot is missing.
            data = sources.read(name) if source == "@" else (FROZEN.parent / source).read_bytes()
            result[name] = sha256(data).hexdigest()
    if not result:
        raise ValueError(f"Unknown frozen study: {study}")
    return result
