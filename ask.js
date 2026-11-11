// "Go to": a typed request ("Gulf Stream, Charleston Bump, cycle 49") ->
// viewer settings (place, zoom, cycle, variable, view), using the visitor's
// OWN model and key. Nothing goes through this site's servers: the browser
// calls the provider directly, and the key stays in this browser's
// localStorage (or only in memory if storage is blocked).
//
// Providers:
//   anthropic  the Claude API, through the official SDK (@anthropic-ai/sdk,
//              loaded from esm.sh only when first used)
//   openai     any OpenAI-compatible chat/completions endpoint: OpenAI,
//              OpenRouter, Groq, a local Ollama or LM Studio (base URL + key)

const SDK = 'https://esm.sh/@anthropic-ai/sdk@1.0.0'
const STORE_KEY = 'swot-l3-ask'
export const DEFAULTS = {
  provider: 'anthropic',
  anthropic: { model: 'claude-haiku-5-5' },
  openai: { model: '', base: 'https://api.openai.com/v1' },
}
// models that take the server-side refusal fallback ("default" routing)
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-fable-5-1', 'claude-opus-5', 'claude-sonnet-5-5'])

let memory = null                       // used when localStorage is unavailable
export function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null')
    if (s) return s
  } catch { /* blocked storage */ }
  return memory ?? structuredClone(DEFAULTS)
}
export function saveSettings(s) {
  memory = s
  try { localStorage.setItem(STORE_KEY, JSON.stringify(s)) } catch { /* memory only */ }
}
export function forgetSettings() {
  memory = null
  try { localStorage.removeItem(STORE_KEY) } catch { /* nothing stored */ }
}
// Each provider has its own key, so a key is only ever sent to the provider
// it was entered for.
export const keyOf = (s) => s[s.provider]?.key ?? ''

// The answer: every field present, null = leave as it is.
const nullable = (t) => ({ anyOf: [t, { type: 'null' }] })
function schema(ctx) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['reply', 'lat', 'lon', 'zoom', 'cycle', 'variable', 'view', 'pass', 'date', 'flow'],
    properties: {
      reply: { type: 'string' },
      lat: nullable({ type: 'number' }),
      lon: nullable({ type: 'number' }),
      zoom: nullable({ type: 'number' }),
      cycle: nullable({ type: 'integer' }),
      variable: nullable({ type: 'string', enum: ctx.variables.map((v) => v.id) }),
      view: nullable({ type: 'string', enum: ctx.views.map((v) => v.id) }),
      pass: nullable({ type: 'integer' }),
      date: nullable({ type: 'string' }),
      flow: nullable({ type: 'boolean' }),
    },
  }
}

const SYSTEM = `You control a web map viewer of SWOT satellite ocean data (AVISO L3 KaRIn Unsmoothed, 250 m). \
The user types where and what they want to see; you answer with viewer settings as one JSON object.

Fields (null = leave unchanged):
- reply: one short sentence saying what you set, naming the place and its coordinates (e.g. "Charleston Bump, ~31.5N 79W, cycle 49"). If something asked for is not available, say so here.
- lat, lon: map centre in degrees (lon -180..180). For a named place or ocean feature, use its well-known location; for a large feature (e.g. the Gulf Stream) pick the part the user names, else its most characteristic area.
- zoom: web-map zoom. 1-2 globe, 3 ocean basin, 4-5 a large region (~1000-2000 km), 6-7 a feature ~100-400 km (eddies, a current meander, a bump), 8-9 ~20-50 km, 10+ fine detail. SWOT's swath is ~120 km wide with 250 m pixels.
- cycle: a cycle number from the list below. One cycle = 21 days. If the user gives a date or month, use the cycle covering it. If no cycle or date is asked for, null.
- variable: one of the ids below.
- view: one of the ids below. The cycle views (ascending, descending, all passes) cover the whole ocean for a cycle; a single pass is one ~120 km wide strip. If the user names a place but not a pass and the current view is "pass", "1day" or "3day", choose "nat_asc".
- pass: only with view "pass", a pass number the user asked for.
- date: only with views "1day"/"3day", the day as YYYY-MM-DD.
- flow: true to draw geostrophic current particles on top of another variable, false to remove them; null otherwise.

Answer with the JSON object only.`

function userText(text, ctx) {
  return `Available data and the viewer's current state:
${JSON.stringify(ctx)}

Request: ${text}`
}

// The JSON object in a model's text (some local models add words around it).
function parseJson(text) {
  const a = text.indexOf('{'), b = text.lastIndexOf('}')
  if (a < 0 || b <= a) throw new Error('the model did not answer with settings')
  return JSON.parse(text.slice(a, b + 1))
}

let Anthropic = null
async function askAnthropic(s, text, ctx) {
  if (!Anthropic) ({ default: Anthropic } = await import(SDK))
  const client = new Anthropic({ apiKey: keyOf(s), dangerouslyAllowBrowser: true, maxRetries: 1 })
  const model = s.anthropic.model || DEFAULTS.anthropic.model
  const body = {
    model,
    max_tokens: 4000,
    system: SYSTEM,
    messages: [{ role: 'user', content: userText(text, ctx) }],
    output_config: { effort: 'low', format: { type: 'json_schema', schema: schema(ctx) } },
  }
  const res = FALLBACK_MODELS.has(model)
    ? await client.beta.messages.create({ ...body, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
    : await client.messages.create(body)
  if (res.stop_reason === 'refusal') throw new Error('the model declined this request')
  if (res.stop_reason === 'max_tokens') throw new Error('the answer was cut off; try again')
  const t = res.content.find((b) => b.type === 'text')
  if (!t) throw new Error('no answer from the model')
  return JSON.parse(t.text)
}

async function askOpenAI(s, text, ctx) {
  const base = (s.openai.base || DEFAULTS.openai.base).replace(/\/+$/, '')
  if (!s.openai.model) throw new Error('set a model name in the settings')
  const headers = { 'content-type': 'application/json' }
  if (keyOf(s)) headers.authorization = `Bearer ${keyOf(s)}`
  const r = await fetch(`${base}/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: s.openai.model,
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: userText(text, ctx) }],
    }),
  })
  if (!r.ok) throw Object.assign(new Error(`${r.status} ${(await r.text()).slice(0, 200)}`), { status: r.status })
  const d = await r.json()
  return parseJson(d.choices?.[0]?.message?.content ?? '')
}

// settings + typed text + context -> the settings object (see SYSTEM)
export async function ask(s, text, ctx) {
  if (s.provider === 'anthropic' && !keyOf(s)) throw new Error('add your Anthropic API key in the settings')
  try {
    return await (s.provider === 'openai' ? askOpenAI(s, text, ctx) : askAnthropic(s, text, ctx))
  } catch (e) {
    if (e.status === 401 || e.status === 403) throw new Error('your API key was not accepted by the provider')
    if (e.status === 404) throw new Error('model or URL not found; check the settings')
    if (e.status === 429) throw new Error('your provider says too many requests; wait and try again')
    throw e
  }
}
