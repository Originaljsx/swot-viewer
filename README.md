# swot-viewer

Live: <https://originaljsx.github.io/swot-viewer/>

Cal/Val phase (cycles 474-578, 1-day orbit): <https://originaljsx.github.io/swot-viewer/calval/>,
the same page showing only those cycles (`calval/index.html` is a copy of `index.html`).
It reads a test store with cycles 500 and 501 for now.

The SWOT L3 LR SSH Unsmoothed v3.0 viewer: every pass on its native 250 m
swath grid, with map levels for zoomed-out views, read from one Icechunk
store (`SWOT_L3_LR_SSH_Unsmoothed_v3.icechunk`). This repo holds only the published viewer files. The source,
pipeline and documentation are in
[swot-l3-native](https://github.com/Originaljsx/swot-l3-native); change the
viewer there and copy `index.html`, the `.js` / `.bin` files, `figure.py` and
`ne_10m_coastline.zip` here (see its
DEPLOY.md). The same viewer is also at
<https://originaljsx.github.io/swot-l3-native/>.

The older regridded L2 viewer (cycles 42–43) that used this name is now
[swot-viewer-l2](https://github.com/Originaljsx/swot-viewer-l2).

## End goal

A public web page that shows the whole SWOT L3 250 m mission, from the globe
down to single pixels, with no server behind it: the browser reads the
Icechunk store directly from cloud storage and draws it with WebGL.

How the pieces fit:

| piece | where | what it does |
|---|---|---|
| pipeline | [swot-l3-unsmoothed-icechunk](https://github.com/Originaljsx/swot-l3-unsmoothed-icechunk) (same files as swot-l3-native) | downloads each pass from AVISO and writes the store: native 250 m arrays, map levels, pass index, one tag per cycle |
| store | S3, behind a CDN | `SWOT_L3_LR_SSH_Unsmoothed_v3.icechunk`, read over HTTPS |
| viewer | this repo (source in swot-l3-native) | static page; reads the chunks in view and draws them |

Where it stands (2026-11-20):

- **Now:** the page reads a test store in a personal AWS account, cycles
  47–56 (1.6 TB).
- **Next:** build every science cycle (1 to the newest, about 8.7 TB) on the
  work EC2 instance into the work bucket,
  `s3://aqacf-image-archive/zarr/SWOT_L3_LR_SSH_Unsmoothed_v3.icechunk`.
  Steps: `HANDOFF.md` in the pipeline repo.
- **Then:** put a public HTTPS route (CDN with CORS and byte-range requests)
  in front of the work bucket, and point a viewer site at it. The work store
  gets a new site; this one keeps reading the test store until then. The
  viewer takes the store from its link: `?store=<https URL of the store>`.
- **Later:** new passes added automatically as AVISO publishes them; the
  1-day Cal/Val phase (cycles 474–578) as a separate store.
