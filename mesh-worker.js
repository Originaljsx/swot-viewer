// Builds the native views' meshes off the main thread (index.html, natRegion
// and natChunk): each item's cell corners, then the items packed into
// texture atlases with their meshes (swath-mesh.js). Every result buffer is
// handed back without a copy.
import { buildBatch, corners } from './swath-mesh.js'

self.onmessage = ({ data: { id, items, mesh, NX } }) => {
  try {
    const its = items.map((it) => ({ ...it, corners: corners(it.geo, it.f, it.r0, it.ny, it.nx, mesh, NX) }))
    let lo = Infinity, hi = -Infinity
    for (const it of its) for (const x of it.corners.CLO) if (x === x) { if (x < lo) lo = x; if (x > hi) hi = x }
    const blocks = buildBatch(its, mesh)
    const out = blocks.flatMap((b) => [b.values.buffer, b.positions.buffer, b.texCoords.buffer, b.indices.buffer])
    self.postMessage({ id, blocks, lonRange: [lo, hi] }, out)
  } catch (e) {
    self.postMessage({ id, error: String(e?.stack ?? e) })
  }
}
