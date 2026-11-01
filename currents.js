// Animated geostrophic-current particles over a MapLibre map, Windy-style:
// pale streaks carry the direction, a colour raster underneath carries the
// speed. Adapted (copied, not imported) from Originaljsx/zarr-leaflet-viewers
// currents/currents-layer.js, which does the same on Leaflet.
//
// How the motion works: sampling and projecting every particle every frame is
// far too slow, so whenever the view settles a coarse *screen-space* velocity
// field is baked once (CELL px per node, three projections per node). The
// animation loop then only does bilinear lookups and adds. Particle direction
// is geographically exact (the local east/north basis comes from the
// projection, so it holds on the globe too); apparent speed is stylised to
// stay legible at every zoom. True speed is the raster colour and the readout.
//
// A field is anything with `sample(lat, lon, cutoffDeg) -> [u, v] | null`
// (m/s) and `spacingDeg`. Three are here: SwathField (one pass on its own
// curvilinear grid), MultiField (several passes, newest on top) and
// CompositeField (the regular composite pyramid, read chunk by chunk).

const CELL = 16          // screen-field resolution, px
const EPS = 0.05         // degrees used to derive the local east/north basis
// px per second per (m/s): geostrophic currents are two orders of magnitude
// slower than wind, so the wind original's gain would look frozen
const GAIN = 40.0
const CALM = 0.02        // m/s below which nothing is drawn (a still dot reads as noise)
const MAX_AGE = 140      // frames before a particle respawns
const TRAIL = 0.965      // per-frame trail persistence (0 = none, 1 = forever)
const PARTICLE = 'rgba(255,255,255,0.75)'
const PARTICLE_WIDTH = 1.1
const D2R = Math.PI / 180

/** Signed shortest longitude difference, in degrees. */
function dlon(a, b) {
  let d = a - b
  d -= 360 * Math.round(d / 360)
  return d
}

/**
 * One pass on its native curvilinear grid, with a nearest-sample lookup.
 * latitude[line][pixel] is data, not an axis, so a lookup is a search. Along
 * a half-orbit latitude is monotone (rising on ascending passes, falling on
 * descending ones), so each line's min and max latitude are monotone too:
 * two binary searches bound the lines within the cutoff, and the rest is a
 * short scan across the swath. Arrays are row-major [rows, nx], NaN = no data.
 */
export class SwathField {
  constructor(LAT, LON, U, V, rows, nx) {
    Object.assign(this, { lat: LAT, lon: LON, u: U, v: V, nl: rows, npx: nx })
    // the search keys, in a space where they always increase along-track
    const mid = nx >> 1
    let a = 0, b = rows - 1
    while (a < b && !Number.isFinite(LAT[a * nx + mid])) a++
    while (b > a && !Number.isFinite(LAT[b * nx + mid])) b--
    this.sign = LAT[b * nx + mid] >= LAT[a * nx + mid] ? 1 : -1
    this.lo = new Float32Array(rows)
    this.hi = new Float32Array(rows)
    let pLo = -Infinity, pHi = -Infinity
    this.nValid = 0
    for (let i = 0; i < rows; i++) {
      let lo = Infinity, hi = -Infinity
      for (let j = 0, r = i * nx; j < nx; j++) {
        const y = this.sign * LAT[r + j]
        if (y < lo) lo = y
        if (y > hi) hi = y
        if (U[r + j] === U[r + j] && V[r + j] === V[r + j]) this.nValid++
      }
      // a line with no coordinates keeps its neighbour's keys (stays monotone)
      if (!(hi >= lo)) { lo = pLo; hi = pHi }
      this.lo[i] = pLo = Math.max(lo, pLo)
      this.hi[i] = pHi = Math.max(hi, pHi)
    }
    // median along-track step ~ the sample spacing; sets the scan stride
    const steps = []
    for (let i = 1; i < rows; i++) {
      const d = Math.abs(LAT[i * nx + mid] - LAT[(i - 1) * nx + mid])
      if (d > 0) steps.push(d)
    }
    steps.sort((p, q) => p - q)
    this.spacingDeg = steps.length ? steps[steps.length >> 1] : 0.018
  }

  /** Nearest valid sample within cutoffDeg. @returns {[u, v] | null} */
  sample(lat, lon, cutoffDeg = 0.03) {
    const y = this.sign * lat
    // first line whose hi >= y - cutoff, first line whose lo > y + cutoff
    let i0 = 0, n = this.nl
    while (i0 < n) { const m = (i0 + n) >> 1; if (this.hi[m] < y - cutoffDeg) i0 = m + 1; else n = m }
    let lo = i0, i1 = this.nl
    while (lo < i1) { const m = (lo + i1) >> 1; if (this.lo[m] <= y + cutoffDeg) lo = m + 1; else i1 = m }
    if (i1 <= i0) return null
    // thin the along-track scan as the cutoff grows (only along-track: the
    // swath is a few dozen samples across)
    const step = Math.max(1, Math.floor(cutoffDeg / this.spacingDeg / 2))
    const cosLat = Math.max(0.02, Math.cos(lat * D2R))
    const npx = this.npx
    let best = -1, bestD2 = cutoffDeg * cutoffDeg
    for (let i = i0; i < i1; i += step) {
      for (let k = i * npx, e = k + npx; k < e; k++) {
        const uu = this.u[k]
        if (!(uu === uu) || !(this.v[k] === this.v[k])) continue
        const dy = this.lat[k] - lat
        const dx = dlon(this.lon[k], lon) * cosLat
        const d2 = dx * dx + dy * dy
        if (d2 < bestD2) { bestD2 = d2; best = k }
      }
    }
    return best < 0 ? null : [this.u[best], this.v[best]]
  }
}

/** Several fields; the last one is on top and answers first. */
export class MultiField {
  constructor(fields) {
    this.fields = fields
    this.spacingDeg = Math.min(...fields.map((f) => f.spacingDeg))
    this.nValid = fields.reduce((n, f) => n + (f.nValid ?? 0), 0)
  }
  sample(lat, lon, cutoffDeg) {
    for (let i = this.fields.length - 1; i >= 0; i--) {
      const s = this.fields[i].sample(lat, lon, cutoffDeg)
      if (s) return s
    }
    return null
  }
}

/**
 * The composite pyramid at one level: regular grid from (-180, -90), lat
 * ascending. `layers` is [[uName, vName], ...] top first (one per direction
 * shown). `read(name, cy, cx)` returns the int32 chunk as { data, w } (cached
 * by the caller). `load()` fetches the chunks a view needs; `sample()` is a
 * bilinear blend over whichever of the 4 corners hold data, top layer first.
 */
export class CompositeField {
  constructor({ res, shape, chunk, layers, read, scale, fill }) {
    Object.assign(this, { res, ny: shape[0], nx: shape[1], ch: chunk[0], cw: chunk[1],
                          layers, read, scale, fill })
    this.ncx = Math.ceil(this.nx / this.cw)
    this.chunks = layers.map(() => [new Map(), new Map()])
    this.spacingDeg = res
    this.nValid = 0
  }

  /** chunk keys covering a lon/lat box (lon may run past +-180) */
  keys(west, south, east, north) {
    const y0 = Math.max(0, Math.floor((south + 90) / this.res / this.ch))
    const y1 = Math.min(Math.ceil(this.ny / this.ch) - 1, Math.floor((north + 90) / this.res / this.ch))
    let x0 = Math.floor((west + 180) / this.res / this.cw), x1 = Math.floor((east + 180) / this.res / this.cw)
    if (x1 - x0 + 1 >= this.ncx) { x0 = 0; x1 = this.ncx - 1 }
    const out = []
    for (let cy = y0; cy <= y1; cy++) {
      for (let x = x0; x <= x1; x++) out.push([cy, ((x % this.ncx) + this.ncx) % this.ncx])
    }
    return out
  }

  async load(keys) {
    const jobs = []
    this.layers.forEach((names, li) => names.forEach((name, vi) => {
      const m = this.chunks[li][vi]
      for (const [cy, cx] of keys) {
        const k = cy * this.ncx + cx
        if (m.has(k)) continue
        jobs.push(this.read(name, cy, cx).then((c) => {
          m.set(k, c)
          if (vi === 0) for (let i = 0; i < c.data.length; i++) if (c.data[i] !== this.fill) this.nValid++
        }))
      }
    }))
    await Promise.all(jobs)
  }

  _at(li, iy, ix) {     // [u, v] raw ints, or null
    if (iy < 0 || iy >= this.ny) return null
    ix = ((ix % this.nx) + this.nx) % this.nx
    const k = ((iy / this.ch) | 0) * this.ncx + ((ix / this.cw) | 0)
    const [mu, mv] = this.chunks[li]
    const cu = mu.get(k), cv = mv.get(k)
    if (!cu || !cv) return null
    const i = (iy % this.ch) * cu.w + (ix % this.cw)
    const u = cu.data[i], v = cv.data[i]
    return u === this.fill || v === this.fill ? null : [u, v]
  }

  sample(lat, lon) {
    const fy = (lat + 90) / this.res - 0.5, fx = (lon + 180) / this.res - 0.5
    const r = Math.floor(fy), c = Math.floor(fx), ty = fy - r, tx = fx - c
    for (let li = 0; li < this.layers.length; li++) {
      let w = 0, au = 0, av = 0
      for (const [dy, dx, wk] of [[0, 0, (1 - tx) * (1 - ty)], [0, 1, tx * (1 - ty)],
                                  [1, 0, (1 - tx) * ty], [1, 1, tx * ty]]) {
        const s = this._at(li, r + dy, c + dx)
        if (!s || wk <= 0) continue
        w += wk; au += s[0] * wk; av += s[1] * wk
      }
      if (w > 0) return [(au / w) * this.scale, (av / w) * this.scale]
    }
    return null
  }
}

/** 256-entry RGB lookup table from a list of CSS hex stops. */
export function makeLut(stops) {
  const rgb = stops.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)))
  const lut = new Uint8Array(256 * 3)
  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * (rgb.length - 1), k = Math.min(rgb.length - 2, Math.floor(t)), f = t - k
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = Math.round(rgb[k][c] + (rgb[k + 1][c] - rgb[k][c]) * f)
  }
  return lut
}

/**
 * The particles (and, if asked, a speed raster under them) as two canvases
 * over the map. setField(field) swaps the data; setRaster({ lut, clim,
 * opacity }) turns the raster on (null = off, as when the map itself already
 * draws the speed).
 */
export class CurrentOverlay {
  constructor(map) {
    this.map = map
    this.field = null
    this.raster = null
    this.particles = []
    this.live = null
    this.screen = null
    this.paused = false
    this.moving = false
    const mk = () => {
      const c = document.createElement('canvas')
      Object.assign(c.style, { position: 'absolute', left: '0', top: '0', pointerEvents: 'none',
                               transformOrigin: '0 0' })
      // above the map canvas, below markers and popups
      map.getCanvas().after(c)
      return c
    }
    this.particleCanvas = mk()
    this.rasterCanvas = mk()          // inserted second, so it sits under the particles
    this.ctx = this.particleCanvas.getContext('2d')
    this.rctx = this.rasterCanvas.getContext('2d')
    this.buf = document.createElement('canvas')
    this.bctx = this.buf.getContext('2d')
    this._on = {
      movestart: () => this._moveStart(),
      move: () => this._move(),
      moveend: () => this._scheduleReset(),
      resize: () => this._scheduleReset(),
    }
    for (const [k, f] of Object.entries(this._on)) map.on(k, f)
    this._reset()
    this._start()
  }

  remove() {
    for (const [k, f] of Object.entries(this._on)) this.map.off(k, f)
    cancelAnimationFrame(this.raf)
    this.particleCanvas.remove()
    this.rasterCanvas.remove()
  }

  setField(field) { this.field = field || null; this._reset() }
  /** Rebuild from the same field (e.g. after it loaded more chunks). */
  refresh() { this._reset() }
  setRaster(raster) { this.raster = raster || null; this._drawRaster() }
  setPaused(p) { this.paused = p }

  // ── internals ───────────────────────────────────────────
  // While the map moves the baked screen field is stale: hide the particles.
  // The raster follows the map by CSS transform where that is exact (flat
  // map, no rotation or tilt); otherwise it hides too.
  _flat() {
    const m = this.map
    return m.getProjection?.()?.type !== 'globe' && !m.getBearing() && !m.getPitch()
  }
  _moveStart() {
    this.moving = true
    this.ctx.clearRect(0, 0, this.w, this.h)
    if (!this._flat()) this.rasterCanvas.style.visibility = 'hidden'
  }
  _move() {
    if (!this.bake || !this._flat()) { this.rasterCanvas.style.visibility = 'hidden'; return }
    const p = this.map.project(this.bake.anchor), s = 2 ** (this.map.getZoom() - this.bake.zoom)
    this.rasterCanvas.style.transform = `translate(${p.x}px, ${p.y}px) scale(${s})`
  }
  _scheduleReset() {
    if (this.pending) return
    this.pending = true
    requestAnimationFrame(() => { this.pending = false; this._reset() })
  }

  _reset() {
    const map = this.map, cv = map.getCanvas()
    const w = cv.clientWidth, h = cv.clientHeight, dpr = Math.min(window.devicePixelRatio || 1, 2)
    Object.assign(this, { w, h, dpr })
    for (const c of [this.particleCanvas, this.rasterCanvas]) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr)
      c.style.width = w + 'px'; c.style.height = h + 'px'
      c.style.transform = ''; c.style.visibility = ''
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    this.rctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    this.ctx.clearRect(0, 0, w, h)
    this.bake = { anchor: map.unproject([0, 0]), zoom: map.getZoom() }
    this._buildScreen()
    this._drawRaster()
    this._seed()
    this.moving = false
  }

  // the screen point's lng/lat, or null off the globe
  _geo(x, y) {
    const ll = this.map.unproject([x, y])
    if (this.map.getProjection?.()?.type === 'globe') {
      const p = this.map.project(ll)
      if (Math.abs(p.x - x) > 1 || Math.abs(p.y - y) > 1) return null
    }
    return ll
  }

  // The swath search cutoff. Zoomed in, a node only takes samples within 1.5
  // grid steps, so particles stay inside the swath (a wider cutoff smears
  // them past its edges). Zoomed out, where a swath (~1.1 deg) is only a
  // cell or two wide, it grows to most of a cell so the ribbon is still found.
  _cutoff() {
    const degPerCell = 360 / (512 * 2 ** this.map.getZoom()) * CELL
    const tight = (this.field?.spacingDeg ?? 0.02) * 1.5
    return degPerCell < 0.4 ? tight : Math.max(tight, degPerCell * 0.75)
  }

  _buildScreen() {
    const map = this.map, f = this.field
    if (!f) { this.screen = null; this.live = null; return }
    const cols = Math.ceil(this.w / CELL) + 1, rows = Math.ceil(this.h / CELL) + 1
    const vx = new Float32Array(cols * rows), vy = new Float32Array(cols * rows)
    const sp = new Float32Array(cols * rows).fill(NaN)
    const cutoff = this._cutoff()
    const live = []
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const k = r * cols + c
        const ll = this._geo(c * CELL, r * CELL)
        if (!ll) continue
        const lat = Math.max(-89.9, Math.min(89.9, ll.lat))
        const cur = f.sample(lat, ll.lng, cutoff)
        if (!cur) continue
        // unit screen vectors pointing local north and east
        const pC = map.project([ll.lng, lat]), pN = map.project([ll.lng, lat + EPS]),
              pE = map.project([ll.lng + EPS, lat])
        let nx = pN.x - pC.x, ny = pN.y - pC.y, ex = pE.x - pC.x, ey = pE.y - pC.y
        const nl = Math.hypot(nx, ny) || 1, el = Math.hypot(ex, ey) || 1
        nx /= nl; ny /= nl; ex /= el; ey /= el
        const [u, v] = cur
        vx[k] = (u * ex + v * nx) * GAIN
        vy[k] = (u * ey + v * ny) * GAIN
        sp[k] = Math.hypot(u, v)
        live.push(k)
      }
    }
    this.screen = { cols, rows, vx, vy, sp }
    this.live = live
  }

  // Speed as a smooth colour raster: one sample every RCELL px into a small
  // canvas, scaled up with the browser's bilinear smoothing.
  _drawRaster() {
    const rctx = this.rctx
    rctx.clearRect(0, 0, this.w, this.h)
    const R = this.raster, f = this.field
    if (!R || !f) return
    const RCELL = this.map.getProjection?.()?.type === 'globe' ? 8 : 4
    const cols = Math.ceil(this.w / RCELL) + 1, rows = Math.ceil(this.h / RCELL) + 1
    this.buf.width = cols; this.buf.height = rows
    const img = this.bctx.createImageData(cols, rows), d = img.data
    const [lo, hi] = R.clim, cutoff = this._cutoff() / (CELL / RCELL)
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const ll = this._geo(c * RCELL, r * RCELL)
        const cur = ll && f.sample(Math.max(-89.9, Math.min(89.9, ll.lat)), ll.lng, cutoff)
        if (!cur) continue
        const t = Math.max(0, Math.min(1, (Math.hypot(cur[0], cur[1]) - lo) / (hi - lo)))
        const i = Math.round(t * 255) * 3, o = (r * cols + c) * 4
        d[o] = R.lut[i]; d[o + 1] = R.lut[i + 1]; d[o + 2] = R.lut[i + 2]; d[o + 3] = 255
      }
    }
    this.bctx.putImageData(img, 0, 0)
    rctx.imageSmoothingEnabled = true
    rctx.imageSmoothingQuality = 'high'
    rctx.globalAlpha = R.opacity ?? 1
    // samples sit on cell corners: offset by half a cell
    rctx.drawImage(this.buf, -RCELL / 2, -RCELL / 2, cols * RCELL, rows * RCELL)
    rctx.globalAlpha = 1
  }

  // bilinear lookup into the screen field over whichever corners have data
  // (a swath is only a few cells wide: demanding all four would empty its edges)
  _lookup(x, y, out) {
    const f = this.screen
    if (!f) return false
    const fx = x / CELL, fy = y / CELL, c = fx | 0, r = fy | 0
    if (c < 0 || r < 0 || c >= f.cols - 1 || r >= f.rows - 1) return false
    const tx = fx - c, ty = fy - r, k00 = r * f.cols + c
    // the nearest node must hold data: particles end at most half a cell
    // past the data's edge (zoomed out, a cell can be wider than a swath)
    if (Number.isNaN(f.sp[k00 + (ty >= 0.5 ? f.cols : 0) + (tx >= 0.5 ? 1 : 0)])) return false
    let wsum = 0, ax = 0, ay = 0, as = 0
    for (const [k, w] of [[k00, (1 - tx) * (1 - ty)], [k00 + 1, tx * (1 - ty)],
                          [k00 + f.cols, (1 - tx) * ty], [k00 + f.cols + 1, tx * ty]]) {
      if (Number.isNaN(f.sp[k])) continue
      wsum += w; ax += f.vx[k] * w; ay += f.vy[k] * w; as += f.sp[k] * w
    }
    if (wsum <= 0) return false
    out.vx = ax / wsum; out.vy = ay / wsum; out.sp = as / wsum
    return true
  }

  // a fixed density within the data: a few particles per field cell that has
  // velocity, so a thin swath doesn't turn into a solid white smear
  _seed() {
    const live = this.live?.length ?? 0
    const cap = Math.round((this.w * this.h) / 620)
    const n = live ? Math.max(200, Math.min(7000, cap, live * 4)) : 0
    this.particles = Array.from({ length: n }, () => this._respawn({ x: 0, y: 0, age: 0 }))
  }

  // respawn inside the data, jittered so streaks don't line up on the lattice
  _respawn(p) {
    const live = this.live, f = this.screen
    const k = live[(Math.random() * live.length) | 0]
    p.x = (k % f.cols + Math.random() - 0.5) * CELL
    p.y = (((k / f.cols) | 0) + Math.random() - 0.5) * CELL
    p.age = (Math.random() * MAX_AGE) | 0
    return p
  }

  _start() {
    let last = performance.now()
    const probe = { vx: 0, vy: 0, sp: 0 }
    const tick = (now) => {
      this.raf = requestAnimationFrame(tick)
      const dt = Math.min((now - last) / 1000, 0.1)
      last = now
      if (this.paused || this.moving || !this.screen || !this.particles.length) return
      const ctx = this.ctx, w = this.w, h = this.h
      // fade the previous frame toward transparent: comet trails
      ctx.globalCompositeOperation = 'destination-in'
      ctx.fillStyle = `rgba(0,0,0,${TRAIL})`
      ctx.fillRect(0, 0, w, h)
      ctx.globalCompositeOperation = 'source-over'
      ctx.lineCap = 'round'
      ctx.strokeStyle = PARTICLE
      ctx.lineWidth = PARTICLE_WIDTH
      ctx.beginPath()                  // one colour: the whole frame is one path
      for (const p of this.particles) {
        if (++p.age > MAX_AGE || !this._lookup(p.x, p.y, probe)) { this._respawn(p); continue }
        const nx = p.x + probe.vx * dt, ny = p.y + probe.vy * dt
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) { this._respawn(p); continue }
        if (probe.sp >= CALM) { ctx.moveTo(p.x, p.y); ctx.lineTo(nx, ny) }
        p.x = nx; p.y = ny
      }
      ctx.stroke()
    }
    this.raf = requestAnimationFrame(tick)
  }
}
