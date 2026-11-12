// Swath meshes for SwathLayer (swath-layer.js), with no deck.gl import so
// the page's mesh workers (mesh-worker.js) can load it too: cell corners
// interpolated from cell centres (corners), and many swaths packed into
// texture atlases with their meshes (buildBatch).
export const BLOCK = 2048   // lines per texture + mesh (well under any GPU's texture limit)
export const NODATA = -1e30 // NaN stand-in: float textures don't carry NaN reliably

// x in index space -> [k, t]: interpolate between centres k and k+1 of cs (t
// may be < 0 or > 1: linear extrapolation past the ends)
export function seg(x, cs) {
  let k = 0
  while (k < cs.length - 2 && x > cs[k + 1]) k++
  return [k, (x - cs[k]) / (cs[k + 1] - cs[k])]
}
// corners of cells [r0, r0 + ny) x [0, nx) of a level with f native pixels
// per cell (f = 1: the native pixels), for buildBatch: interpolated
// bilinearly from cell centres. geo: { lat, lon (rows x colC.length centres,
// lon unwrapped), rowC (each centre row's native line index), colC (each
// centre column's native pixel index), numLines }. Cell edges sit halfway
// between native pixels, and the outer edges are the swath's own (pixel -0.5
// and NX - 0.5). Only the corners buildBatch takes for `mesh` (its rows every
// `stride` lines of each BLOCK-line run, its columns every `colStride` and
// the last) are computed; the rest are NaN.
export function corners(geo, f, r0, ny, nx, mesh, NX) {
  const { lat, lon, rowC, colC, numLines } = geo, W = colC.length
  const CLA = new Float32Array((ny + 1) * (nx + 1)).fill(NaN), CLO = new Float32Array((ny + 1) * (nx + 1)).fill(NaN)
  const js = [], is = []
  for (let j = 0; j < nx; j += mesh.colStride) js.push(j)
  js.push(nx)
  for (let b = 0; b < ny; b += BLOCK) {
    const e = Math.min(b + BLOCK, ny)
    for (let i = b; i < e; i += mesh.stride) is.push(i)
    is.push(e)
  }
  const cols = js.map((j) => [j, ...seg(Math.min(j * f, NX) - 0.5, colC)])
  for (const i of is) {
    const [k, t] = seg(Math.min((r0 + i) * f, numLines) - 0.5, rowC)
    for (const [j, m, u] of cols) {
      const at = (A) => {
        const a = A[k * W + m], b = A[k * W + m + 1], c = A[(k + 1) * W + m], d = A[(k + 1) * W + m + 1]
        return (a * (1 - u) + b * u) * (1 - t) + (c * (1 - u) + d * u) * t
      }
      CLA[i * (nx + 1) + j] = at(lat)
      CLO[i * (nx + 1) + j] = at(lon)
    }
  }
  return { CLA, CLO }
}

// ---------- many swaths in one draw ----------
// items: [{ values, ny, nx, corners: { CLA, CLO } }], values row-major by
// line, corners the (ny + 1) x (nx + 1) cell corners (lon unwrapped along the
// swath); drawn in order, later items on top. Returns blocks for one
// SwathLayer, so a whole cycle of passes is a few draw calls instead of one
// layer per pass.
// Every cell is drawn as its own quad between its corners, so a coarse
// overview covers the full swath width. Corners are kept every `stride`
// lines and `colStride` pixels (plus the last); the texture is still
// sampled NEAREST, one texel per cell.
// The items' textures are packed side by side into atlases (shelves of
// tiles, at most ATLAS texels wide and tall), one block per atlas.
const ATLAS = 4096
const PAD = 4             // empty texels between tiles: the 3D height smoothing reads up to 3 around

export function buildBatch(items, { stride = 1, colStride = 1 } = {}) {
  // 1. tiles: each item split into runs of at most BLOCK lines
  const tiles = []
  for (const it of items) {
    for (let r0 = 0; r0 < it.ny; r0 += BLOCK) tiles.push({ it, r0, r1: Math.min(r0 + BLOCK, it.ny) })
  }
  // 2. shelf-pack the tiles into atlases
  const atlases = []
  let a = null
  for (const t of tiles) {
    const w = t.it.nx + PAD, h = t.r1 - t.r0 + PAD
    if (a && a.x + w > ATLAS) { a.y += a.shelf; a.x = 0; a.shelf = 0 }
    if (!a || a.y + h > ATLAS) { a = { tiles: [], x: 0, y: 0, shelf: 0, w: 0 }; atlases.push(a) }
    Object.assign(t, { x: a.x, y: a.y })
    a.x += w; a.w = Math.max(a.w, a.x); a.shelf = Math.max(a.shelf, h)
    a.tiles.push(t)
  }
  // 3. one block per atlas: its texture, and the tiles' meshes concatenated
  return atlases.map((a, ai) => {
    const nx = a.w, ny = a.y + a.shelf
    const tex = new Float32Array(nx * ny).fill(NODATA)
    let nv = 0, nq = 0
    const plans = a.tiles.map((t) => {
      const rows = [], cols = []
      for (let r = t.r0; r < t.r1; r += stride) rows.push(r)
      rows.push(t.r1)
      for (let c = 0; c < t.it.nx; c += colStride) cols.push(c)
      cols.push(t.it.nx)
      const p = { t, rows, cols, v0: nv }
      nv += rows.length * cols.length
      nq += (rows.length - 1) * (cols.length - 1)
      return p
    })
    const positions = new Float32Array(nv * 2), texCoords = new Float32Array(nv * 2)
    const indices = new Uint32Array(nq * 6)
    let o = 0, q = 0
    for (const { t, rows, cols, v0 } of plans) {
      const { it } = t, { CLA, CLO } = it.corners, W = it.nx + 1
      for (let r = t.r0; r < t.r1; r++) {
        for (let c = 0; c < it.nx; c++) {
          const v = it.values[r * it.nx + c]
          tex[(t.y + r - t.r0) * nx + t.x + c] = Number.isFinite(v) ? v : NODATA
        }
      }
      for (const r of rows) {
        for (const c of cols) {
          positions[o] = CLO[r * W + c]; positions[o + 1] = CLA[r * W + c]
          texCoords[o] = (t.x + c) / nx; texCoords[o + 1] = (t.y + r - t.r0) / ny
          o += 2
        }
      }
      // winding: counter-clockwise in lon/lat (see buildBlocks), checked on
      // the tile's middle quad
      const nc = cols.length
      const mi = Math.floor((rows.length - 2) / 2) * nc + Math.floor((nc - 2) / 2) + v0
      const P = (k) => [positions[2 * k], positions[2 * k + 1]]
      const [pa, pb, pc] = [P(mi), P(mi + 1), P(mi + nc)]
      const ccw = (pc[0] - pa[0]) * (pb[1] - pa[1]) - (pc[1] - pa[1]) * (pb[0] - pa[0]) > 0
      for (let i = 0; i < rows.length - 1; i++) {
        for (let j = 0; j < nc - 1; j++) {
          const A = v0 + i * nc + j, B = A + 1, C = A + nc, D = C + 1
          indices.set(ccw ? [A, C, B, B, C, D] : [A, B, C, B, D, C], q)
          q += 6
        }
      }
    }
    return { r0: ai, nx, ny, values: tex, positions, texCoords, indices }
  })
}
