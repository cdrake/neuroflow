"""QA page for coinstac-sim-prep: one self-contained HTML file, standard library only.

Shows, per simulated site, how many participants it got, how the covariates are
balanced, and how each region's volumes are distributed, so a lopsided split or
a site with odd values is visible before a federated run.
"""
from __future__ import annotations

import html
import statistics as st

PALETTE = ["#2f6f9f", "#c2603a", "#4f8a4b", "#8a5aa8", "#b38a1f", "#3a8f8f", "#a84a6a", "#6a6a6a"]


def _q(values: list[float], p: float) -> float:
    xs = sorted(values)
    if len(xs) == 1:
        return xs[0]
    k = (len(xs) - 1) * p
    lo = int(k)
    hi = min(lo + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def _fmt(v: float) -> str:
    if abs(v) >= 1000:
        return f"{v:,.0f}"
    if abs(v) >= 10:
        return f"{v:.1f}"
    return f"{v:.2f}"


def _numeric_plot(by_site: dict[str, list[float]], unit: str = "") -> str:
    """Horizontal box plot per site with every value as a dot."""
    sites = [s for s in by_site if by_site[s]]
    allv = [v for s in sites for v in by_site[s]]
    if not allv:
        return "<p class='muted'>No values.</p>"
    lo, hi = min(allv), max(allv)
    if hi == lo:
        hi = lo + 1
    W, L, R, row = 640, 110, 20, 26
    H = row * len(sites) + 28
    x = lambda v: L + (v - lo) / (hi - lo) * (W - L - R)
    out = [f"<svg viewBox='0 0 {W} {H}' role='img'>"]
    for t in range(5):
        v = lo + (hi - lo) * t / 4
        out.append(f"<line x1='{x(v):.1f}' x2='{x(v):.1f}' y1='4' y2='{H-22}' class='grid'/>"
                   f"<text x='{x(v):.1f}' y='{H-8}' text-anchor='middle' class='tick'>{_fmt(v)}</text>")
    for i, s in enumerate(sites):
        vals = by_site[s]
        cy = 4 + row * i + row / 2
        c = PALETTE[i % len(PALETTE)]
        q1, med, q3 = _q(vals, .25), _q(vals, .5), _q(vals, .75)
        out.append(f"<text x='{L-8}' y='{cy+4:.1f}' text-anchor='end' class='lab'>{html.escape(s)}</text>")
        out.append(f"<line x1='{x(min(vals)):.1f}' x2='{x(max(vals)):.1f}' y1='{cy}' y2='{cy}' stroke='{c}' stroke-width='1'/>")
        out.append(f"<rect x='{x(q1):.1f}' y='{cy-8}' width='{max(x(q3)-x(q1),1):.1f}' height='16' fill='{c}' fill-opacity='.18' stroke='{c}'/>")
        out.append(f"<line x1='{x(med):.1f}' x2='{x(med):.1f}' y1='{cy-8}' y2='{cy+8}' stroke='{c}' stroke-width='2.5'/>")
        for j, v in enumerate(vals):
            jy = cy + ((j * 37) % 11 - 5)
            out.append(f"<circle cx='{x(v):.1f}' cy='{jy:.1f}' r='1.8' fill='{c}' fill-opacity='.55'>"
                       f"<title>{html.escape(s)}: {_fmt(v)}{unit}</title></circle>")
    out.append("</svg>")
    return "".join(out)


def _categorical_plot(by_site: dict[str, list], ) -> str:
    """100% stacked bar per site."""
    levels = sorted({str(v) for vs in by_site.values() for v in vs})
    color = {lv: PALETTE[i % len(PALETTE)] for i, lv in enumerate(levels)}
    W, L, R, row = 640, 110, 20, 26
    H = row * len(by_site) + 8
    out = [f"<svg viewBox='0 0 {W} {H}' role='img'>"]
    for i, (s, vals) in enumerate(by_site.items()):
        y0 = 4 + row * i
        out.append(f"<text x='{L-8}' y='{y0+row/2+4:.1f}' text-anchor='end' class='lab'>{html.escape(s)}</text>")
        n = len(vals) or 1
        xpos = L
        for lv in levels:
            k = sum(1 for v in vals if str(v) == lv)
            w = k / n * (W - L - R)
            if k:
                out.append(f"<rect x='{xpos:.1f}' y='{y0+3}' width='{w:.1f}' height='{row-6}' fill='{color[lv]}' fill-opacity='.8'>"
                           f"<title>{html.escape(s)} {html.escape(lv)}: {k} of {len(vals)}</title></rect>")
                if w > 34:
                    out.append(f"<text x='{xpos+w/2:.1f}' y='{y0+row/2+4:.1f}' text-anchor='middle' class='inbar'>{k/n:.0%}</text>")
            xpos += w
    out.append("</svg>")
    legend = "".join(f"<span class='key'><i style='background:{color[lv]}'></i>{html.escape(lv)}</span>" for lv in levels)
    return "".join(out) + f"<div class='legend'>{legend}</div>"


def _flag_sites(by_site: dict[str, list[float]]) -> list[str]:
    """Sites whose median sits more than 1 pooled SD from the pooled median."""
    allv = [v for vs in by_site.values() for v in vs]
    if len(allv) < 3:
        return []
    sd = st.pstdev(allv) or 1.0
    med = st.median(allv)
    return [s for s, vs in by_site.items() if vs and abs(st.median(vs) - med) / sd > 1.0]


def write_qa(path, title: str, sites: dict[str, list[str]], covariates: dict[str, dict[str, list]],
             rois: dict[str, dict[str, list[float]]], skipped: list[dict], notes: list[str]) -> list[str]:
    """Write the page; returns the warnings it shows, for the summary."""
    warnings: list[str] = []
    sizes = {s: len(p) for s, p in sites.items()}
    if sizes and max(sizes.values()) > 3 * max(min(sizes.values()), 1):
        warnings.append(f"Site sizes are uneven: {', '.join(f'{s} {n}' for s, n in sizes.items())}.")
    for s, n in sizes.items():
        if n < 5:
            warnings.append(f"{s} has only {n} participant(s); a per-site fit with several covariates may be singular.")

    sections = []
    for name, by_site in covariates.items():
        numeric = all(isinstance(v, (int, float)) and not isinstance(v, bool) for vs in by_site.values() for v in vs)
        if numeric:
            body = _numeric_plot(by_site)
            for s in _flag_sites(by_site):
                warnings.append(f"Covariate {name}: {s} median is more than 1 SD from the pooled median.")
        else:
            body = _categorical_plot(by_site)
            levels = {s: sorted({str(v) for v in vs}) for s, vs in by_site.items()}
            text = any(isinstance(v, str) for vs in by_site.values() for v in vs)
            # COINSTAC dummy-codes text per site, then averages coefficients by position.
            if text and len({tuple(lv) for lv in levels.values()}) > 1:
                warnings.append(f"Covariate {name} has different categories across sites ("
                                + "; ".join(f"{s}: {', '.join(lv)}" for s, lv in levels.items())
                                + "); COINSTAC may fail or average coefficients of different groups.")
        for s, vs in by_site.items():
            if len({str(v) for v in vs}) == 1 and len(vs) > 1:
                warnings.append(f"Covariate {name} is constant at {s} ({vs[0]}); that site cannot estimate its effect.")
        sections.append(f"<section><h3>{html.escape(name)}</h3>{body}</section>")
    cov_html = "".join(sections)

    roi_html = []
    for name, by_site in rois.items():
        flagged = _flag_sites(by_site)
        for s in flagged:
            warnings.append(f"Region {name}: {s} median is more than 1 SD from the pooled median.")
        allv = [v for vs in by_site.values() for v in vs]
        stats = f"n {len(allv)}, median {_fmt(st.median(allv))} mm&sup3;" if allv else ""
        roi_html.append(f"<section><h3>{html.escape(name)} <span class='muted'>{stats}</span></h3>{_numeric_plot(by_site, ' mm³')}</section>")

    rows = "".join(f"<tr><td>{html.escape(s)}</td><td class='num'>{len(p)}</td></tr>" for s, p in sites.items())
    warn_html = ("<div class='warn'><h2>Check before running</h2><ul>" + "".join(f"<li>{html.escape(w)}</li>" for w in warnings) + "</ul></div>"
                 if warnings else "<div class='ok'>No imbalance flags: site sizes, covariates and regions look comparable.</div>")
    skip_html = ("<details><summary>" + f"{len(skipped)} participant(s) left out</summary><ul>"
                 + "".join(f"<li>{html.escape(x['participant'])}: {html.escape(x['why'])}</li>" for x in skipped) + "</ul></details>") if skipped else ""
    notes_html = "".join(f"<li>{html.escape(n)}</li>" for n in notes)

    page = f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{html.escape(title)}</title>
<style>
:root{{--bg:#fff;--fg:#1d2329;--muted:#6b7480;--line:#d9dee3;--warn:#fff6e0;--warnb:#d9a520;--ok:#eef7ee;--okb:#4f8a4b}}
@media (prefers-color-scheme:dark){{:root{{--bg:#16191c;--fg:#e4e7ea;--muted:#9aa3ad;--line:#33393f;--warn:#3a2f12;--warnb:#d9a520;--ok:#1d2e1d;--okb:#6fae6a}}}}
body{{font:14px/1.45 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg);margin:0 auto;max-width:760px;padding:24px}}
h1{{font-size:20px;margin:0 0 4px}} h2{{font-size:16px;margin:28px 0 8px;border-bottom:1px solid var(--line);padding-bottom:4px}}
h3{{font-size:13px;margin:16px 0 4px;font-weight:600}} .muted{{color:var(--muted);font-weight:400}}
table{{border-collapse:collapse}} td,th{{padding:3px 12px 3px 0;text-align:left}} .num{{text-align:right;font-variant-numeric:tabular-nums}}
svg{{width:100%;height:auto;display:block}} .grid{{stroke:var(--line)}} .tick,.lab{{font-size:11px;fill:var(--muted)}} .lab{{fill:var(--fg)}}
.inbar{{font-size:10px;fill:#fff}} .legend{{font-size:12px;color:var(--muted);margin:2px 0 0 110px}}
.key{{margin-right:14px}} .key i{{display:inline-block;width:10px;height:10px;margin-right:4px;vertical-align:-1px}}
.warn{{background:var(--warn);border-left:4px solid var(--warnb);padding:8px 14px;margin:16px 0}} .warn h2{{border:0;margin:4px 0}}
.ok{{background:var(--ok);border-left:4px solid var(--okb);padding:10px 14px;margin:16px 0}}
ul{{margin:4px 0;padding-left:20px}} details{{margin-top:8px}}
</style></head><body>
<h1>{html.escape(title)}</h1>
<div class="muted">{sum(sizes.values())} participants across {len(sites)} simulated sites</div>
{warn_html}
<h2>Sites</h2><table><tr><th>Site</th><th class="num">Participants</th></tr>{rows}</table>{skip_html}
<h2>Covariate balance</h2>{cov_html}
<h2>Regions</h2>{''.join(roi_html)}
<h2>Notes</h2><ul>{notes_html}</ul>
</body></html>
"""
    path.write_text(page)
    return warnings
