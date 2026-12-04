"""NeuroFlow gallery tool: freesurfer-qa-volumes.

Pulls each subject's anatomy and segmentation out of a FreeSurfer SUBJECTS_DIR as
NIfTI, in two parallel lists for niivue-qa-page (anatomy as the base volume, the
segmentation as a label overlay):

    <out>/t1/<subject>_T1.nii.gz        mri/T1.mgz (or orig.mgz)
    <out>/seg/<subject>_aseg.nii.gz     mri/aseg.mgz (or the chosen segmentation)

The runtime lists a result-dir array in sorted path order, and both folders use
the same <subject>_ prefix, so item i of one list belongs with item i of the other.
"""
from __future__ import annotations

from pathlib import Path

import nibabel as nib
import numpy as np

from neuroflow import session

ANATOMY = ("T1.mgz", "orig.mgz", "nu.mgz")


def _subjects(subjects_dir: Path, segmentation: str, wanted: list[str]) -> list[Path]:
    if wanted:
        dirs = [subjects_dir / w for w in wanted]
        missing = [d.name for d in dirs if not (d / "mri" / segmentation).is_file()]
        if missing:
            raise SystemExit(f"no mri/{segmentation} for {', '.join(missing)} under {subjects_dir}")
        return dirs
    return sorted(d for d in subjects_dir.iterdir()
                  if d.is_dir() and not d.name.startswith((".", "fsaverage")) and (d / "mri" / segmentation).is_file())


def run(subjects_dir: Path, subjects: str | None = None, segmentation: str = "aseg.mgz",
        max_subjects: int = 20) -> dict:
    s = session()
    subjects_dir = Path(subjects_dir)
    if not subjects_dir.is_dir():
        raise SystemExit(f"subjects_dir {subjects_dir} is not a folder")
    wanted = [w.strip() for w in (subjects or "").split(",") if w.strip()]
    found = _subjects(subjects_dir, segmentation, wanted)
    if not found:
        raise SystemExit(f"no subject under {subjects_dir} has mri/{segmentation}; has recon-all finished?")
    left_out = [d.name for d in found[int(max_subjects):]]
    found = found[: int(max_subjects)]

    t1_dir = s.output_path("t1")
    seg_dir = s.output_path("seg")
    t1_dir.mkdir(parents=True, exist_ok=True)
    seg_dir.mkdir(parents=True, exist_ok=True)
    written, skipped = [], []
    seg_stem = segmentation.replace(".mgz", "").replace("+", "_")
    for d in found:
        anat = next((d / "mri" / a for a in ANATOMY if (d / "mri" / a).is_file()), None)
        if anat is None:
            skipped.append({"subject": d.name, "why": "no T1.mgz, orig.mgz or nu.mgz"})
            continue
        a_img = nib.load(str(anat))
        nib.save(nib.Nifti1Image(np.asanyarray(a_img.dataobj), a_img.affine), str(t1_dir / f"{d.name}_T1.nii.gz"))
        s_img = nib.load(str(d / "mri" / segmentation))
        seg = nib.Nifti1Image(np.asanyarray(s_img.dataobj).astype(np.int16), s_img.affine)
        seg.header.set_intent("label")
        nib.save(seg, str(seg_dir / f"{d.name}_{seg_stem}.nii.gz"))
        written.append({"subject": d.name, "anatomy": anat.name, "segmentation": segmentation})
        s.log(f"{d.name}: {anat.name} + {segmentation}")
    if not written:
        raise SystemExit("no subject had both an anatomy volume and the segmentation")
    s.provenance(action="freesurfer-qa-volumes", subjects=[w["subject"] for w in written],
                 segmentation=segmentation, leftOut=left_out)
    return {"count": len(written), "subjects": written, "skipped": skipped, "leftOut": left_out}
