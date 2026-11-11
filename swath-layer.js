// A deck.gl 9.4 layer that draws one SWOT swath on its own curvilinear grid.
//
// The values go to the GPU as a float texture in the swath's index space
// (line, pixel). The geometry is a triangle mesh whose vertices are the
// granule's own latitude/longitude, every `stride` lines along-track and
// every `colStride` pixels across (plus the last pixel). Each vertex also
// carries its (pixel, line) texture coordinate, so the GPU stretches the
// texture over the swath as it really lies on the Earth. Sampling is NEAREST: every screen pixel shows exactly
// one original SWOT pixel. Nothing is resampled or averaged.
import { Layer, project32 } from 'https://esm.sh/@deck.gl/core@9.4.0?deps=@luma.gl/core@9.4.2,@luma.gl/engine@9.4.2,@luma.gl/shadertools@9.4.2,@luma.gl/webgl@9.4.2'
import { Model } from 'https://esm.sh/@luma.gl/engine@9.4.2?deps=@luma.gl/core@9.4.2,@luma.gl/shadertools@9.4.2'

export const BLOCK = 2048   // lines per texture + mesh (well under any GPU's texture limit)
const NODATA = -1e30        // NaN stand-in: float textures don't carry NaN reliably

const swathBlock = `\
layout(std140) uniform swathUniforms {
  vec2 clim;
  float lonShift;
  float elevation;
  float zBias;
  float smoothing;
} swath;
`
const swathUniforms = {
  name: 'swath',
  vs: swathBlock,
  fs: swathBlock,
  uniformTypes: { clim: 'vec2<f32>', lonShift: 'f32', elevation: 'f32', zBias: 'f32', smoothing: 'f32' },
}

// project_position_to_clipspace is deck.gl's projection: it handles both
// Web Mercator and the globe, so this shader never needs to know which.
//
// 3D (elevation > 0): each vertex is lifted by the values
// around it, read from the same texture: height = (mean - clim min) *
// elevation metres, on a floor of 0.05 * elevation (1 km at 20000), so the
// bottom of the colour range, and layers pushed down by zBias, stay clear of
// the basemap instead of flickering through it. The mean is over (2 * smoothing + 1)^2 texels, each clamped to the
// colour range, missing ones skipped: single noisy pixels don't become
// needles, and a vertex just outside the swath takes its neighbours' height
// instead of dropping to the surface. Only the height is smoothed; the colour
// is still one SWOT pixel per texel. The fragment shader shades the relief
// with a light from the north-west.
const vs = `#version 300 es
#define SHADER_NAME swath-vertex-shader
uniform sampler2D dataTexture;
in vec2 positions;
in vec2 texCoords;
out vec2 vUV;
out vec3 vCommon;
out vec3 vUp;
out vec3 vLight;
void main(void) {
  vec3 p = vec3(positions.x + swath.lonShift, positions.y, 0.0);
  if (swath.elevation > 0.0) {
    vec2 texel = 1.0 / vec2(textureSize(dataTexture, 0));
    float sum = 0.0, n = 0.0;
    for (int j = -3; j <= 3; j++) {
      for (int i = -3; i <= 3; i++) {
        if (float(abs(i)) > swath.smoothing || float(abs(j)) > swath.smoothing) continue;
        float w = textureLod(dataTexture, texCoords + vec2(i, j) * texel, 0.0).r;
        if (w > -1.0e29) { sum += clamp(w, swath.clim.x, swath.clim.y); n += 1.0; }
      }
    }
    float h = n > 0.0 ? (sum / n - swath.clim.x) * swath.elevation : 0.0;
    p.z = 100.0 + 0.05 * swath.elevation + swath.zBias + h;   // floor well above the basemap
    // the local up, north and east directions in deck.gl's common space
    // (flat in Mercator, curved on the globe), for the lighting
    vec3 c0 = project_position(p);
    vec3 up = normalize(project_position(p + vec3(0.0, 0.0, 1000.0)) - c0);
    vec3 north = normalize(project_position(p + vec3(0.0, 0.01, 0.0)) - c0);
    vec3 east = normalize(project_position(p + vec3(0.01, 0.0, 0.0)) - c0);
    vCommon = c0;
    vUp = up;
    vLight = normalize(1.2 * up + north - east);
  }
  gl_Position = project_position_to_clipspace(p, vec3(0.0), vec3(0.0));
  vUV = texCoords;
}
`
const fs = `#version 300 es
#define SHADER_NAME swath-fragment-shader
precision highp float;
uniform sampler2D dataTexture;
uniform sampler2D cmapTexture;
in vec2 vUV;
in vec3 vCommon;
in vec3 vUp;
in vec3 vLight;
out vec4 fragColor;
void main(void) {
  float v = texture(dataTexture, vUV).r;
  if (v < -1.0e29) discard;
  float t = clamp((v - swath.clim.x) / (swath.clim.y - swath.clim.x), 0.0, 1.0);
  vec4 c = texture(cmapTexture, vec2(t, 0.5));
  float shade = 1.0;
  if (swath.elevation > 0.0) {
    vec3 n = normalize(cross(dFdx(vCommon), dFdy(vCommon)));
    if (dot(n, vUp) < 0.0) n = -n;
    shade = 0.45 + 0.55 * max(dot(n, normalize(vLight)), 0.0);
  }
  fragColor = vec4(c.rgb * shade, c.a * layer.opacity);
}
`

export class SwathLayer extends Layer {
  static layerName = 'SwathLayer'
  // Triangles are wound counter-clockwise in lon/lat (see buildBlocks), so
  // they face the camera in Mercator and on the near side of the globe, and
  // back-face culling hides the half of the swath behind the globe. Depth
  // testing is off: the swath lies exactly on MapLibre's globe surface and
  // would lose the depth comparison to it in patches.
  static defaultProps = {
    blocks: [], clim: [-0.3, 0.3], cmap: ['#000000', '#ffffff'], lonShift: 0,
    elevation: 0, zBias: 0, smoothing: 2,
    parameters: { cullMode: 'back', depthCompare: 'always' },
  }

  getShaders() {
    return super.getShaders({ vs, fs, modules: [project32, swathUniforms] })
  }

  initializeState() { this.setState({ parts: [], cmapTexture: null }) }

  // deck.gl only sends the camera (project uniforms) to models listed here.
  // Leave one out and it draws nowhere, with no error.
  getModels() { return this.state.parts.map((p) => p.model) }

  updateState({ props, oldProps }) {
    const device = this.context.device
    if (props.blocks !== oldProps.blocks) {
      this._release()
      this.setState({ parts: props.blocks.map((b) => this._upload(b)) })
    }
    if (!this.state.cmapTexture || props.cmap !== oldProps.cmap) {
      this.state.cmapTexture?.destroy()
      const rgba = new Uint8Array(props.cmap.length * 4)
      props.cmap.forEach((h, i) => {
        rgba.set([1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16)), i * 4)
        rgba[i * 4 + 3] = 255
      })
      this.setState({ cmapTexture: device.createTexture({
        data: rgba, width: props.cmap.length, height: 1, format: 'rgba8unorm',
        sampler: { minFilter: 'linear', magFilter: 'linear',
                   addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' },
      }) })
    }
  }

  _upload(b) {
    const device = this.context.device
    const dataTexture = device.createTexture({
      data: b.values, width: b.nx, height: b.ny, format: 'r32float',
      sampler: { minFilter: 'nearest', magFilter: 'nearest',
                 addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' },
    })
    const buffers = [
      device.createBuffer({ usage: 0x0020, data: b.positions }),   // Buffer.VERTEX
      device.createBuffer({ usage: 0x0020, data: b.texCoords }),
      device.createBuffer({ usage: 0x0010, data: b.indices }),     // Buffer.INDEX
    ]
    const model = new Model(device, {
      ...this.getShaders(),
      id: `${this.props.id}-${b.r0}`,
      attributes: { positions: buffers[0], texCoords: buffers[1] },
      bufferLayout: [
        { name: 'positions', format: 'float32x2' },
        { name: 'texCoords', format: 'float32x2' },
      ],
      indexBuffer: buffers[2],
      topology: 'triangle-list',
      vertexCount: b.indices.length,
    })
    return { model, dataTexture, buffers }
  }

  draw() {
    const { clim, lonShift, elevation, zBias, smoothing } = this.props
    const { cmapTexture } = this.state
    for (const { model, dataTexture } of this.state.parts) {
      model.shaderInputs.setProps({ swath: { clim, lonShift, elevation, zBias, smoothing, dataTexture, cmapTexture } })
      model.draw(this.context.renderPass)
    }
  }

  _release() {
    for (const { model, dataTexture, buffers } of this.state.parts) {
      model.destroy()
      dataTexture.destroy()
      buffers.forEach((x) => x.destroy())
    }
  }

  finalizeState(context) {
    this._release()
    this.state.cmapTexture?.destroy()
    super.finalizeState(context)
  }
}

// values + lat/lon (all ny*nx, row-major by line) -> blocks for SwathLayer.
// The mesh only fixes where the texture lies; every texel is still one SWOT
// pixel. With 519 pixels across, a vertex every pixel would be ~11M vertices
// per pass, so tie points go every `colStride` pixels (1 km at 4); the
// geometry is smooth at that scale.
// Each block's texture holds lines [r0, r1] inclusive, one line of overlap
// with the next block, so the meshes meet edge to edge with no seam.
// Texture coordinates and triangle indices depend only on the block's shape,
// so they're built once and shared between passes.
const shared = new Map()
export function buildBlocks(values, lat, lon, ny, nx, { stride = 4, colStride = 1 } = {}) {
  const cols = []
  for (let c = 0; c < nx - 1; c += colStride) cols.push(c)
  cols.push(nx - 1)
  const nc = cols.length
  const blocks = []
  for (let r0 = 0; r0 < ny - 1; r0 += BLOCK) {
    const r1 = Math.min(r0 + BLOCK, ny - 1)
    const h = r1 - r0 + 1
    const tex = new Float32Array(h * nx)
    for (let k = 0; k < h * nx; k++) {
      const v = values[r0 * nx + k]
      tex[k] = Number.isFinite(v) ? v : NODATA
    }
    const rows = []
    for (let r = r0; r < r1; r += stride) rows.push(r)
    rows.push(r1)
    const positions = new Float32Array(rows.length * nc * 2)
    let o = 0
    for (const r of rows) {
      for (const c of cols) {
        positions[o] = lon[r * nx + c]
        positions[o + 1] = lat[r * nx + c]
        o += 2
      }
    }
    // Ascending and descending passes run their lines in opposite directions,
    // which flips the winding. Check it on the block's middle quad (a, b one
    // pixel apart, c one tie-point row on) and pick the order that is
    // counter-clockwise in lon/lat.
    const mi = Math.floor((rows.length - 1) / 2) * nc + Math.floor((nc - 1) / 2)
    const P = (k) => [positions[2 * k], positions[2 * k + 1]]
    const [pa, pb, pc] = [P(mi), P(mi + 1), P(mi + nc)]
    const ccw = (pc[0] - pa[0]) * (pb[1] - pa[1]) - (pc[1] - pa[1]) * (pb[0] - pa[0]) > 0

    const key = `${nx}:${h}:${stride}:${colStride}:${ccw}`
    if (!shared.has(key)) {
      const texCoords = new Float32Array(rows.length * nc * 2)
      let t = 0
      for (const r of rows) {
        for (const c of cols) {
          texCoords[t] = (c + 0.5) / nx          // +0.5: the centre of the pixel
          texCoords[t + 1] = (r - r0 + 0.5) / h
          t += 2
        }
      }
      const indices = new Uint32Array((rows.length - 1) * (nc - 1) * 6)
      let q = 0
      for (let i = 0; i < rows.length - 1; i++) {
        for (let j = 0; j < nc - 1; j++) {
          const a = i * nc + j, b = a + 1, c = a + nc, d = c + 1
          indices.set(ccw ? [a, c, b, b, c, d] : [a, b, c, b, d, c], q)
          q += 6
        }
      }
      shared.set(key, { texCoords, indices })
    }
    blocks.push({ r0, nx, ny: h, values: tex, positions, ...shared.get(key) })
  }
  return blocks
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
