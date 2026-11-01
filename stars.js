// Real stars behind the globe, as in NASA Eyes on the Earth and WorldWind:
// the 9,096 stars of the Yale Bright Star Catalogue (stars.bin, built by
// tools/make_stars.py), drawn as points on a canvas under the map and
// projected through the map's own camera, so they turn as the globe turns.
//
// The sky is pinned to the Earth with sidereal time 0: a star at right
// ascension a and declination d sits behind longitude a, latitude d. Stars
// are infinitely far, so only the camera's direction matters (not its
// position): forward = towards the Earth's centre from the map centre, then
// the map's bearing and pitch. The globe, drawn opaque on top, hides the
// stars behind it.
//
// Cost: one dot product per star and one filled path per brightness/colour
// bucket, only while the map moves in globe view (~1-2 ms a frame).

const D2R = Math.PI / 180
// B-V colour index -> star colour (blue-white hot stars to orange cool ones)
const COLOURS = [[-9, '170,191,255'], [0, '202,215,255'], [0.3, '248,247,255'],
                 [0.6, '255,244,234'], [1.0, '255,210,161'], [1.4, '255,204,111']]
const MAG_BINS = 8

export class StarBackground {
  constructor(map, url) {
    this.map = map
    this.on = false
    this.canvas = document.createElement('canvas')
    Object.assign(this.canvas.style, { position: 'absolute', left: '0', top: '0', pointerEvents: 'none' })
    // first child: painted under MapLibre's canvas
    map.getContainer().prepend(this.canvas)
    this.ctx = this.canvas.getContext('2d')
    this.ready = fetch(url).then((r) => r.arrayBuffer()).then((b) => this._load(new Int16Array(b)))
    const draw = () => this.draw()
    map.on('move', draw)
    map.on('resize', draw)
  }

  setEnabled(on) {
    this.on = on
    this.canvas.style.display = on ? '' : 'none'
    this.ready.then(() => this.draw())
  }

  // unit vectors plus a (colour, size) bucket per star
  _load(a) {
    const n = a.length / 4
    this.xyz = new Float32Array(n * 3)
    const buckets = new Map()
    for (let i = 0; i < n; i++) {
      const ra = (a[i * 4] / 100 + 180) * D2R, dec = a[i * 4 + 1] / 100 * D2R
      const mag = a[i * 4 + 2] / 100, bv = a[i * 4 + 3] / 100
      this.xyz[i * 3] = Math.cos(dec) * Math.cos(ra)
      this.xyz[i * 3 + 1] = Math.cos(dec) * Math.sin(ra)
      this.xyz[i * 3 + 2] = Math.sin(dec)
      const m = Math.max(0, Math.min(MAG_BINS - 1, Math.floor(mag)))     // V <1, 1-2, ... >7
      let c = 0
      while (c < COLOURS.length - 1 && bv >= COLOURS[c + 1][0]) c++
      const k = m * COLOURS.length + c
      if (!buckets.has(k)) {
        // brighter = bigger and more opaque
        const r = Math.max(0.45, 1.9 - 0.22 * m), alpha = Math.max(0.3, 1 - 0.1 * m)
        buckets.set(k, { r, fill: `rgba(${COLOURS[c][1]},${alpha})`, stars: [] })
      }
      buckets.get(k).stars.push(i)
    }
    this.buckets = [...buckets.values()].map((b) => ({ ...b, stars: Int32Array.from(b.stars) }))
  }

  draw() {
    if (!this.on || !this.xyz) return
    const t0 = performance.now()
    const map = this.map, cv = map.getCanvas()
    const w = cv.clientWidth, h = cv.clientHeight, dpr = Math.min(window.devicePixelRatio || 1, 2)
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr)
      this.canvas.style.width = w + 'px'; this.canvas.style.height = h + 'px'
    }
    const ctx = this.ctx
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)

    // camera basis: n = up at the map centre, E/N its east and north
    const c = map.getCenter(), lon = c.lng * D2R, lat = c.lat * D2R
    const n = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)]
    const E = [-Math.sin(lon), Math.cos(lon), 0]
    const N = [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)]
    const b = map.getBearing() * D2R, p = map.getPitch() * D2R
    const f0 = n.map((x) => -x)                                       // looking at the Earth's centre
    const u0 = N.map((x, i) => Math.cos(b) * x + Math.sin(b) * E[i])  // screen up, after the bearing
    const f = f0.map((x, i) => Math.cos(p) * x + Math.sin(p) * u0[i]) // pitch tilts forward towards up
    const u = u0.map((x, i) => Math.cos(p) * x - Math.sin(p) * f0[i])
    const r = [f[1] * u[2] - f[2] * u[1], f[2] * u[0] - f[0] * u[2], f[0] * u[1] - f[1] * u[0]]
    const fov = (map.transform?.fov ?? 36.87) * D2R
    const focal = (h / 2) / Math.tan(fov / 2)

    const xyz = this.xyz
    for (const bk of this.buckets) {
      const s = bk.r * 2
      ctx.fillStyle = bk.fill
      ctx.beginPath()
      for (const i of bk.stars) {
        const x = xyz[i * 3], y = xyz[i * 3 + 1], z = xyz[i * 3 + 2]
        const df = x * f[0] + y * f[1] + z * f[2]
        if (df <= 0) continue                                          // behind the camera
        const sx = w / 2 + focal * (x * r[0] + y * r[1] + z * r[2]) / df
        const sy = h / 2 - focal * (x * u[0] + y * u[1] + z * u[2]) / df
        if (sx < -2 || sy < -2 || sx > w + 2 || sy > h + 2) continue
        if (bk.r > 1.2) { ctx.moveTo(sx + bk.r, sy); ctx.arc(sx, sy, bk.r, 0, 2 * Math.PI) }
        else ctx.rect(sx - bk.r, sy - bk.r, s, s)
      }
      ctx.fill()
    }
    this.lastMs = performance.now() - t0
  }
}
