# swot-viewer

Live: <https://originaljsx.github.io/swot-viewer/>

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
