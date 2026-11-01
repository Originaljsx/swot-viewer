// A small NetCDF-3 writer, for the box download. It writes the 64-bit offset
// format (CDF-2) with fixed dimensions only: enough for xarray, Panoply and
// ncdump, with no library. NetCDF-3 is big-endian, so each variable's bytes
// are swapped in place: the arrays passed in are consumed.
// (Copied from ecco-icechunk-viewer's netcdf3.js, plus byte variables and
// typed attributes.)
//
//   writeNetCDF({
//     dims: [['num_lines', 9000], ['num_pixels', 519]],
//     attrs: { title: '...' },                       // global attributes
//     vars: [{ name, type: 'byte' | 'int' | 'float' | 'double', dims: [...], attrs, data }],
//   }) -> Blob
//
// Attribute values: a string is text, a number (or a list of numbers) is a
// double, except _FillValue, missing_value, valid_* and flag_values /
// flag_masks, which take their variable's type as CF asks. NetCDF-3 has no
// unsigned byte: write unsigned bytes as 'byte' with _Unsigned = 'true'.

const TYPE = { byte: 1, char: 2, int: 4, float: 5, double: 6 }
const SIZE = { 1: 1, 2: 1, 4: 4, 5: 4, 6: 8 }
const ARRAY = { 1: Int8Array, 4: Int32Array, 5: Float32Array, 6: Float64Array }
const VAR_TYPED = new Set(['_FillValue', 'missing_value', 'valid_min', 'valid_max', 'valid_range', 'flag_values', 'flag_masks'])
const pad4 = (n) => (4 - (n % 4)) % 4

class Header {
  constructor() { this.parts = []; this.length = 0 }
  bytes(u8) { this.parts.push(u8); this.length += u8.length }
  int(x) { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, x); this.bytes(b) }
  int64(x) { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(x)); this.bytes(b) }
  name(s) {
    const b = new TextEncoder().encode(s)
    this.int(b.length); this.bytes(b); this.bytes(new Uint8Array(pad4(b.length)))
  }
  attrs(attrs, varType) {
    const list = Object.entries(attrs)
    if (!list.length) { this.int(0); this.int(0); return }        // ABSENT
    this.int(0x0C); this.int(list.length)
    for (const [key, value] of list) {
      this.name(key)
      if (typeof value === 'string') {
        const b = new TextEncoder().encode(value)
        this.int(TYPE.char); this.int(b.length); this.bytes(b); this.bytes(new Uint8Array(pad4(b.length)))
        continue
      }
      const type = VAR_TYPED.has(key) && varType ? varType : TYPE.double
      const values = bigEndian(new ARRAY[type]([].concat(value)))
      this.int(type); this.int(values.length / SIZE[type]); this.bytes(values); this.bytes(new Uint8Array(pad4(values.length)))
    }
  }
}

// a typed array's bytes, swapped to big-endian in place
function bigEndian(arr) {
  const b = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength), n = arr.BYTES_PER_ELEMENT
  if (n === 1) return b
  for (let i = 0; i < b.length; i += n) {
    for (let lo = i, hi = i + n - 1; lo < hi; lo++, hi--) { const t = b[lo]; b[lo] = b[hi]; b[hi] = t }
  }
  return b
}

export function writeNetCDF({ dims, attrs = {}, vars }) {
  const dimIndex = new Map(dims.map(([name], i) => [name, i]))
  const dimLen = new Map(dims)
  const sizes = vars.map((v) => {
    const n = v.dims.reduce((p, d) => p * dimLen.get(d), 1)
    if (v.data.length !== n) throw new Error(`${v.name}: ${v.data.length} values for ${n} cells`)
    return n * SIZE[TYPE[v.type]]
  })
  const header = (begins) => {
    const h = new Header()
    h.bytes(new Uint8Array([0x43, 0x44, 0x46, 2]))   // "CDF", 64-bit offsets
    h.int(0)                                          // no record dimension
    h.int(0x0A); h.int(dims.length)
    for (const [name, len] of dims) { h.name(name); h.int(len) }
    h.attrs(attrs)
    h.int(0x0B); h.int(vars.length)
    vars.forEach((v, i) => {
      h.name(v.name)
      h.int(v.dims.length)
      for (const d of v.dims) h.int(dimIndex.get(d))
      h.attrs(v.attrs ?? {}, TYPE[v.type])
      h.int(TYPE[v.type])
      h.int(Math.min(sizes[i] + pad4(sizes[i]), 2 ** 32 - 1))
      h.int64(begins[i])
    })
    return h
  }
  // the header's length doesn't depend on the offsets, so measure it first
  const headerLength = header(vars.map(() => 0)).length
  const begins = []
  let at = headerLength
  for (const s of sizes) { begins.push(at); at += s + pad4(s) }
  const parts = header(begins).parts
  vars.forEach((v, i) => {
    parts.push(bigEndian(v.data))
    if (pad4(sizes[i])) parts.push(new Uint8Array(pad4(sizes[i])))
  })
  return new Blob(parts, { type: 'application/x-netcdf' })
}
