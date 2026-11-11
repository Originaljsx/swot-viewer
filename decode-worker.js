// Decodes blosc chunks off the main thread. index.html registers a codec with
// zarrita that hands each chunk to one of a few of these workers, so a batch
// of chunks arriving together doesn't stall the map. Same zarrita (and so the
// same blosc build) as the page.
import * as zarr from 'https://esm.sh/zarrita@0.7.5'

const ready = zarr.registry.get('blosc')()
const codecs = new Map()                     // config -> codec

// set at once, so messages that arrive while the module loads are not lost
self.onmessage = async ({ data: { id, bytes, config } }) => {
  try {
    const Blosc = await ready
    const key = JSON.stringify(config)
    if (!codecs.has(key)) codecs.set(key, Blosc.fromConfig(config))
    const out = await codecs.get(key).decode(new Uint8Array(bytes))
    // its own whole buffer, handed back without a copy
    const u8 = out.byteOffset === 0 && out.byteLength === out.buffer.byteLength ? out : out.slice()
    self.postMessage({ id, bytes: u8.buffer }, [u8.buffer])
  } catch (e) {
    self.postMessage({ id, error: String(e?.stack ?? e) })
  }
}
