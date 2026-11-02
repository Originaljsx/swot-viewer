# Figure for the viewer's Data tab ("Create figure"), drawn in the browser by
# Pyodide (index.html loads it; see README "Figures").
#
# Panel (a) of F1_v115.py (SWOT L3 Unsmoothed sea surface height anomaly on a
# PlateCarree map, 10m coastlines, dotted gridlines, horizontal colorbar),
# on its own, with:
#   * the map extent = the area of interest box,
#   * the colour range = the viewer's min / max (not F1's p99 limit),
#   * the colormap = the viewer's,
#   * either a native swath (single pass, pcolormesh as in F1) or a regular
#     composite grid (imshow, as F1's panel c).
# The viewer reads the data from the store and hands it over as arrays; this
# file only draws. It has no file or network access of its own: the Natural
# Earth coastline is installed from the copy next to index.html.

import io
import zipfile
import warnings
from pathlib import Path

import numpy as np
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.colors import LinearSegmentedColormap
import cartopy
import cartopy.crs as ccrs
from cartopy.mpl.gridliner import LONGITUDE_FORMATTER, LATITUDE_FORMATTER

FIG_DPI = 300
PANEL_W = 6.0           # inches, as F1
PANEL_H_MAX = 9.0       # a tall box gets a narrower panel instead


def install_coastline(zip_js):
    """Unpack ne_10m_coastline.zip where cartopy looks for it, so
    ax.coastlines("10m") works without cartopy's (blocked) download."""
    d = (Path(cartopy.config["data_dir"]) / "shapefiles" / "natural_earth"
         / "physical")
    d.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(zip_js.to_bytes())) as z:
        z.extractall(d)


def _wrap_near(lon, centre):
    """Longitudes onto the 360-degree branch centred on `centre`."""
    return centre + ((lon - centre + 180.0) % 360.0) - 180.0


def _fill_coords(a):
    """pcolormesh needs finite coordinates: fill missing pixels of a line by
    linear interpolation across the line (lat/lon are near-linear there).
    Lines with fewer than two valid pixels are returned as a mask to drop."""
    bad = ~np.isfinite(a)
    keep = (~bad).sum(axis=1) >= 2
    idx = np.arange(a.shape[1])
    for r in np.where(bad.any(axis=1) & keep)[0]:
        ok = ~bad[r]
        a[r, ~ok] = np.interp(idx[~ok], idx[ok], a[r, ok])
    return keep


def _cmap(name, stops):
    if name in matplotlib.colormaps:
        return matplotlib.colormaps[name]
    return LinearSegmentedColormap.from_list(name, list(stops))


def style_axis(ax, extent, pc):
    ax.set_extent(extent, crs=pc)
    try:
        ax.coastlines("10m", linewidth=0.6, color="k")
    except Exception as exc:
        warnings.warn(f"coastlines unavailable: {exc}")
    gl = ax.gridlines(draw_labels=True, linewidth=0.3, color="gray",
                      alpha=0.5, linestyle=":")
    gl.top_labels = gl.right_labels = False
    gl.xformatter = LONGITUDE_FORMATTER
    gl.yformatter = LATITUDE_FORMATTER


def make_figure(spec_js):
    """spec (from index.html): kind 'swath' | 'grid', box {S, N, W, width},
    values (float32, m or the variable's units), scale (to the plot units),
    vmin / vmax (the viewer's, same units as values), cmap name + stops,
    cbar label, title, suptitle. Swath: lat, lon, ny, nx. Grid: ny, nx,
    extent [x0, x1, y0, y1] of the cell edges, rows south to north.
    Returns the PNG as bytes."""
    s = spec_js.to_py()
    box = s["box"]
    S, N, W, width = box["S"], box["N"], box["W"], box["width"]
    centre = W + width / 2.0
    scale = s["scale"]
    ny, nx = int(s["ny"]), int(s["nx"])
    val = np.asarray(s["values"], dtype="float32").reshape(ny, nx) * np.float32(scale)

    # a box across the antimeridian gets a map centred on it
    pc = ccrs.PlateCarree()
    proj = ccrs.PlateCarree(central_longitude=180.0) if W + width > 180.0 else pc
    extent = [W, W + width, S, N]

    # panel height follows the box aspect so PlateCarree does not leave a
    # large blank band above the map (as F1)
    aspect = (N - S) / width
    panel_w = PANEL_W
    if panel_w * aspect > PANEL_H_MAX:
        panel_w = PANEL_H_MAX / aspect
    fig, ax = plt.subplots(1, 1, figsize=(panel_w + 0.4, panel_w * aspect + 1.4),
                           facecolor="w", constrained_layout=True,
                           subplot_kw={"projection": proj})
    cmap = _cmap(s["cmap"], s["stops"])
    vmin, vmax = s["vmin"] * scale, s["vmax"] * scale

    if s["kind"] == "swath":
        lat = np.asarray(s["lat"], dtype="float64").reshape(ny, nx)
        lon = _wrap_near(np.asarray(s["lon"], dtype="float64").reshape(ny, nx), centre)
        # blank out everything outside the box so only the box's pixels show
        out = ~((lat > S) & (lat < N) & (lon > W) & (lon < W + width))
        val[out] = np.nan
        keep = _fill_coords(lat) & _fill_coords(lon)
        lat, lon, val = lat[keep], lon[keep], val[keep]
        pm = ax.pcolormesh(lon, lat, np.ma.masked_invalid(val),
                           cmap=cmap, vmin=vmin, vmax=vmax,
                           shading="auto", transform=pc)
    else:
        pm = ax.imshow(np.ma.masked_invalid(val), extent=s["extent"],
                       origin="lower", transform=pc, cmap=cmap,
                       vmin=vmin, vmax=vmax, interpolation="nearest")

    style_axis(ax, extent, pc)
    ax.set_title(s["title"])
    fig.colorbar(pm, ax=ax, orientation="horizontal", pad=0.02,
                 shrink=0.9).set_label(s["cbar"])
    fig.suptitle(s["suptitle"], fontsize=14)

    buf = io.BytesIO()
    fig.savefig(buf, format="png", dpi=FIG_DPI, bbox_inches="tight")
    plt.close(fig)
    return buf.getvalue()
