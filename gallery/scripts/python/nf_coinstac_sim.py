"""NeuroFlow gallery tool: coinstac-sim-prep.

Turns a BIDS dataset with FreeSurfer results into a COINSTAC simulator test
folder for FreeSurfer regression computations such as coinstac-ssr-fsl:

    <out>/inputspec.json                         one entry per simulated site
    <out>/input/local<N>/simulatorRun/<sub>_aseg_stats.txt

Each stats file is the two-column table COINSTAC's FreeSurfer parsers read
(header ``Measure:volume<TAB><subject>``, then ``<structure><TAB><mm^3>``),
built from ``<subjects_dir>/<subject>/stats/aseg.stats`` without needing a
FreeSurfer install. Covariates come from participants.tsv. Subjects are split
across sites round-robin, or by a participants.tsv column when one is named.

Standard library only.
"""
from __future__ import annotations

import csv
import json
from pathlib import Path

from neuroflow import session
from nf_coinstac_qa import write_qa

MISSING = {"", "n/a", "na", "nan"}
# aseg.stats names eTIV by its short name; asegstats2table prints the long one.
MEASURE_NAMES = {"eTIV": "EstimatedTotalIntraCranialVol"}


def read_aseg_stats(path: Path) -> list[tuple[str, float]]:
    """Structure volumes (mm^3) and global measures from one aseg.stats file."""
    rows: list[tuple[str, float]] = []
    for line in path.read_text(errors="replace").splitlines():
        if line.startswith("# Measure "):
            # "# Measure BrainSeg, BrainSegVol, Brain Segmentation Volume, 1234.0, mm^3"
            parts = [p.strip() for p in line[len("# Measure "):].split(",")]
            if len(parts) >= 4:
                try:
                    rows.append((MEASURE_NAMES.get(parts[1], parts[1]), float(parts[3])))
                except ValueError:
                    pass
        elif line.strip() and not line.startswith("#"):
            # Index SegId NVoxels Volume_mm3 StructName ...
            cols = line.split()
            if len(cols) >= 5:
                try:
                    rows.append((cols[4], float(cols[3])))
                except ValueError:
                    pass
    seen: set[str] = set()
    unique = []
    for name, value in rows:  # COINSTAC skips a file that repeats a region
        if name not in seen:
            seen.add(name)
            unique.append((name, value))
    return unique


def fmt(v: float) -> str:
    """Full-precision decimal, no exponent: 1500000.5, 4004."""
    return f"{v:.6f}".rstrip("0").rstrip(".")


def coerce(value: str | None):
    """participants.tsv cell -> JSON covariate (bool, number, string, or '' when missing)."""
    s = (value or "").strip()
    if s.lower() in MISSING:
        return ""
    if s.lower() in ("true", "false"):
        return s.lower() == "true"
    try:
        return float(s)
    except ValueError:
        return s


def split_list(text: str | None) -> list[str]:
    return [t.strip() for t in (text or "").split(",") if t.strip()]


def find_stats(subjects_dir: Path, pid: str) -> Path | None:
    """aseg.stats for a participant: <pid>, the bare label, or <pid>_* (first, sorted)."""
    names = [pid, pid[4:] if pid.startswith("sub-") else f"sub-{pid}"]
    for name in names:
        p = subjects_dir / name / "stats" / "aseg.stats"
        if p.is_file():
            return p
    for d in sorted(subjects_dir.glob(f"{pid}_*")):
        p = d / "stats" / "aseg.stats"
        if p.is_file():
            return p
    return None


def run(bids_dir: Path, subjects_dir: Path | None = None, covariates: str = "",
        rois: str = "Left-Hippocampus,Right-Hippocampus", sites: int = 2,
        site_column: str | None = None, lam: float = 0, layout: str = "input") -> dict:
    s = session()
    bids_dir = Path(bids_dir)
    subjects_dir = Path(subjects_dir) if subjects_dir else bids_dir / "derivatives" / "freesurfer"
    cov_names = split_list(covariates)
    roi_names = split_list(rois)
    if not cov_names:
        raise SystemExit("covariates is empty: name at least one participants.tsv column, e.g. age,sex")
    if not roi_names:
        raise SystemExit("rois is empty: name at least one aseg structure, e.g. Left-Hippocampus")
    if layout not in ("input", "legacy"):
        raise SystemExit(f"layout must be input or legacy, not {layout!r}")
    if not subjects_dir.is_dir():
        raise SystemExit(f"no FreeSurfer subjects dir at {subjects_dir}; run recon-all or pass subjects_dir")

    tsv = bids_dir / "participants.tsv"
    if not tsv.is_file():
        raise SystemExit(f"{tsv} not found; covariates come from participants.tsv")
    with tsv.open(newline="") as fh:
        participants = list(csv.DictReader(fh, delimiter="\t"))
    columns = set(participants[0].keys()) if participants else set()
    missing_cols = [c for c in cov_names + ([site_column] if site_column else []) if c not in columns]
    if missing_cols:
        raise SystemExit(f"participants.tsv has no column {', '.join(missing_cols)}; it has {', '.join(sorted(columns))}")

    included, skipped = [], []
    for row in sorted(participants, key=lambda r: r.get("participant_id", "")):
        pid = (row.get("participant_id") or "").strip()
        if not pid:
            continue
        stats = find_stats(subjects_dir, pid)
        if stats is None:
            skipped.append({"participant": pid, "why": "no stats/aseg.stats under subjects_dir"})
            continue
        cov = {c: coerce(row.get(c)) for c in cov_names}
        blank = [c for c, v in cov.items() if v == ""]
        if blank:
            skipped.append({"participant": pid, "why": f"missing covariate {', '.join(blank)}"})
            continue
        if site_column and coerce(row.get(site_column)) == "":
            skipped.append({"participant": pid, "why": f"missing site ({site_column})"})
            continue
        included.append((pid, row, stats, cov))
    if not included:
        raise SystemExit("no participant has aseg.stats, complete covariates and a site")

    # Assign sites.
    if site_column:
        groups = sorted({(r[1].get(site_column) or "").strip() for r in included})
        site_of = {g: i for i, g in enumerate(groups)}
        assign = [site_of[(r[1].get(site_column) or "").strip()] for r in included]
        site_labels = {f"local{i}": g for g, i in site_of.items()}
    else:
        sites = int(sites)
        if sites < 1:
            raise SystemExit("sites must be at least 1")
        if sites > len(included):
            raise SystemExit(f"{sites} sites but only {len(included)} usable participants")
        assign = [i % sites for i in range(len(included))]
        site_labels = {f"local{i}": "round-robin" for i in range(sites)}
    n_sites = max(assign) + 1

    out = s.output_path("coinstac_test")
    out.mkdir(parents=True, exist_ok=True)
    base = out / "input" if layout == "input" else out
    specs = [{"covariates": {"value": {}},
              "data": {"fulfilled": True, "value": [{"type": "FreeSurfer", "value": roi_names}]},
              "lambda": {"fulfilled": True, "value": lam}} for _ in range(n_sites)]
    roi_hits = {r: 0 for r in roi_names}
    per_site: dict[str, list[str]] = {f"local{i}": [] for i in range(n_sites)}
    qa_cov = {c: {f"local{i}": [] for i in range(n_sites)} for c in cov_names}
    qa_roi = {r: {f"local{i}": [] for i in range(n_sites)} for r in roi_names}

    for (pid, _row, stats, cov), site in zip(included, assign):
        rows = read_aseg_stats(stats)
        names = {n for n, _ in rows}
        values = dict(rows)
        for r in roi_names:
            if r in values:
                qa_roi[r][f"local{site}"].append(values[r])
        for c, v in cov.items():
            qa_cov[c][f"local{site}"].append(v)
        for r in roi_names:
            roi_hits[r] += r in names
        fname = f"{pid}_aseg_stats.txt"
        folder = base / f"local{site}" / "simulatorRun"
        folder.mkdir(parents=True, exist_ok=True)
        with (folder / fname).open("w") as fh:
            fh.write(f"Measure:volume\t{pid}\n")
            for n, v in rows:
                fh.write(f"{n}\t{fmt(v)}\n")
        specs[site]["covariates"]["value"][fname] = cov
        per_site[f"local{site}"].append(pid)

    absent = [r for r, hits in roi_hits.items() if hits == 0]
    if absent:
        raise SystemExit(
            f"no aseg.stats has {', '.join(absent)}; check the spelling (FreeSurfer 7 says "
            "Left-Thalamus, FreeSurfer 6 Left-Thalamus-Proper)")
    partial = {r: f"{h} of {len(included)}" for r, h in roi_hits.items() if h < len(included)}

    (out / "inputspec.json").write_text(json.dumps(specs, indent=2) + "\n")
    label = lambda k: f"{k} ({site_labels[k]})" if site_column and site_labels[k] != k else k
    sites_named = {label(k): v for k, v in per_site.items()}
    rename = lambda d: {label(k): v for k, v in d.items()}
    notes = [
        f"Sites: {'one per value of participants.tsv column ' + repr(site_column) if site_column else 'round-robin over participants sorted by participant_id'}.",
        f"Regions are FreeSurfer aseg volumes (mm³) from {subjects_dir}; lambda {lam}.",
        "Flags compare each site's median with the pooled median (more than 1 pooled SD); they are prompts to look, not errors.",
    ]
    warnings = write_qa(s.output_path("qa_html"), "COINSTAC simulator prep: QA", sites_named,
                        {c: rename(v) for c, v in qa_cov.items()}, {r: rename(v) for r, v in qa_roi.items()},
                        skipped, notes)
    summary = {
        "layout": layout,
        "simulatorDir": "input/local<N>/simulatorRun" if layout == "input" else "local<N>/simulatorRun",
        "sites": {k: {"n": len(v), "group": site_labels.get(k), "participants": v} for k, v in per_site.items()},
        "covariates": cov_names,
        "rois": roi_names,
        "roisMissingInSome": partial,
        "skipped": skipped,
        "qaWarnings": warnings,
        "subjectsDir": str(subjects_dir),
    }
    s.log(f"{len(included)} participants over {n_sites} sites, {len(skipped)} skipped")
    s.provenance(action="coinstac-sim-prep", sites=n_sites, participants=len(included), skipped=len(skipped))
    return summary
