// Saw proxy — holds Metrolink's secret key server-side and exposes CORS-friendly JSON.
// The browser app can't call Metrolink directly (keyed + no CORS), so this sits in between.
import GtfsRealtimeBindings from 'gtfs-realtime-bindings'
import TRIPS from './trips.js'
import METRO from './lametro.js'

const FULLERTON = '174'
const LA_UNION = '107'
const LA_TZ = 'America/Los_Angeles'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  })
}

// Seconds since midnight in a given IANA timezone (DST-safe). Used to compare
// scheduled departures (HH:MM:SS) with real-time predictions (unix epoch).
function secsSinceMidnight(unixSec, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(unixSec * 1000))
  const get = (t) => Number(parts.find((p) => p.type === t)?.value ?? 0)
  return get('hour') * 3600 + get('minute') * 60 + get('second')
}

function fmt(sec) {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return `${h}:${String(m).padStart(2, '0')}`
}

// ---- Private shuttle (Ride Systems, HTTP-only upstream -> proxied here) ----
const SHUTTLE_BASE = 'http://www.citynationalplazala.ridesystems.net/Services/JSONPRelay.svc'
const SHUTTLE_STOPS = {
  'Union Station': { lat: 34.05622, lon: -118.23487 },
  'City National Plaza': { lat: 34.05065, lon: -118.25716 },
}
let shuttleCache = null // { at, data }

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371
  const rad = (d) => (d * Math.PI) / 180
  const dLat = rad(lat2 - lat1)
  const dLon = rad(lon2 - lon1)
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

async function getShuttle() {
  if (shuttleCache && Date.now() - shuttleCache.at < 20000) return shuttleCache.data
  const [vr, sr] = await Promise.all([
    fetch(`${SHUTTLE_BASE}/GetMapVehiclePoints`),
    fetch(`${SHUTTLE_BASE}/GetStopArrivalTimes?routeId=3`),
  ])
  if (!vr.ok || !sr.ok) throw new Error(`upstream ${vr.status}/${sr.status}`)
  const rawV = await vr.json()
  const rawS = await sr.json()
  const vehicles = (Array.isArray(rawV) ? rawV : []).map((v) => ({
    name: v.Name ?? '',
    lat: v.Latitude,
    lon: v.Longitude,
    heading: v.Heading,
    speed: v.GroundSpeed,
    seconds: v.Seconds ?? null,
    delayed: !!v.IsDelayed,
    onRoute: !!v.IsOnRoute,
  }))
  const first = vehicles[0]
  const stops = (Array.isArray(rawS) ? rawS : []).map((st) => {
    const name = st.StopDescription ?? ''
    const t = (st.Times && st.Times[0]) || null
    const c = SHUTTLE_STOPS[name]
    const distanceKm = first && c ? Math.round(haversineKm(first.lat, first.lon, c.lat, c.lon) * 100) / 100 : null
    return {
      name,
      etaSeconds: t ? t.Seconds ?? null : null,
      etaText: t ? t.Text ?? null : null,
      arriving: t ? !!t.IsArriving : false,
      departed: t ? !!t.IsDeparted : false,
      distanceKm,
    }
  })
  const data = { vehicles, stops }
  shuttleCache = { at: Date.now(), data }
  return data
}

let metroCache = null // { at, feed } shared across requests in the same isolate

function bearer(request) {
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get('Authorization') || '')
  return m ? m[1].trim() : ''
}

async function handleLlm(request, env, url) {
  try {
    if (url.pathname === '/api/llm/key') {
      if (request.method === 'POST') {
        const body = await request.json().catch(() => null)
        const key = typeof body?.key === 'string' ? body.key.trim() : ''
        if (!key) return json({ error: 'key required' }, 400)
        const token = crypto.randomUUID()
        await env.LLM_KEYS.put(token, key)
        return json({ token })
      }
      if (request.method === 'DELETE') {
        const token = bearer(request)
        if (!token) return json({ error: 'unauthorized' }, 401)
        await env.LLM_KEYS.delete(token)
        return json({ ok: true })
      }
      return json({ error: 'method not allowed' }, 405)
    }
    // /api/llm/chat
    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405)
    const token = bearer(request)
    if (!token) return json({ error: 'unauthorized' }, 401)
    const body = await request.json().catch(() => null)
    const text = typeof body?.text === 'string' ? body.text.trim() : ''
    if (!text) return json({ error: 'text required' }, 400)
    if (body.history !== undefined && !Array.isArray(body.history)) return json({ error: 'history must be an array' }, 400)
    const history = body.history || []
    const key = await env.LLM_KEYS.get(token)
    if (!key) return json({ error: 'unauthorized' }, 401)
    const messages = [
      ...history
        .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.text === 'string')
        .map((h) => ({ role: h.role, content: h.text })),
      { role: 'user', content: body.text },
    ]
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: env.LLM_MODEL || 'claude-sonnet-5-5',
        max_tokens: 300,
        system: typeof body.system === 'string' ? body.system : undefined,
        messages,
      }),
    })
    if (upstream.status !== 200) {
      const detail = await upstream.text().catch(() => '')
      return json({ error: 'upstream error', status: upstream.status, detail: detail.slice(0, 400) }, 502)
    }
    const data = await upstream.json()
    const out = (data?.content || []).map((c) => c?.text || '').join('')
    if (!out) return json({ error: 'empty upstream reply' }, 502)
    return json({ text: out })
  } catch {
    return json({ error: 'llm request failed' }, 500)
  }
}

// ---- Ollama proxy (free local LLM running on the user's own computer) ----
// The app sends an opaque Bearer secret — never the computer's address. We check
// it against OLLAMA_PROXY_SECRET, then forward to the real Ollama server whose
// address lives only in OLLAMA_BASE (both set server-side via `wrangler secret put`).
function ollamaAuthorized(request, env) {
  const token = bearer(request)
  const expected = env.OLLAMA_PROXY_SECRET || ''
  if (!expected || !token) return false // fail closed: no secret configured -> nobody in
  const a = new TextEncoder().encode(token)
  const b = new TextEncoder().encode(expected)
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

async function handleOllama(request, env, url) {
  try {
    if (!ollamaAuthorized(request, env)) return json({ error: 'unauthorized' }, 401)
    const base = env.OLLAMA_BASE
    if (!base) return json({ error: 'ollama not configured' }, 503)
    const root = base.replace(/\/+$/, '')

    if (url.pathname === '/api/ollama/models') {
      if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405)
      const upstream = await fetch(`${root}/api/tags`)
      if (!upstream.ok) return json({ error: `upstream ${upstream.status}`, status: upstream.status }, 502)
      const data = await upstream.json()
      const models = (Array.isArray(data?.models) ? data.models : [])
        .map((m) => (typeof m?.name === 'string' ? m.name : ''))
        .filter(Boolean)
      return json({ models })
    }

    if (url.pathname === '/api/ollama/chat') {
      if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405)
      const body = await request.json().catch(() => null)
      const model = typeof body?.model === 'string' ? body.model.trim() : ''
      if (!model) return json({ error: 'model required' }, 400)
      const messages = Array.isArray(body?.messages) ? body.messages : []
      const system = typeof body?.system === 'string' ? body.system : ''
      const upstream = await fetch(`${root}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, system, messages, stream: false }),
      })
      if (upstream.status !== 200) {
        const detail = await upstream.text().catch(() => '')
        return json({ error: 'upstream error', status: upstream.status, detail: detail.slice(0, 400) }, 502)
      }
      const data = await upstream.json()
      const text = data?.message?.content ?? data?.response ?? ''
      if (!text) return json({ error: 'empty upstream reply' }, 502)
      return json({ text })
    }

    return json({ error: 'not found' }, 404)
  } catch {
    return json({ error: 'ollama request failed' }, 500)
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS })
    }

    // Departure board, either direction: Fullerton → LA Union (default) or LA Union → Fullerton.
    // Static schedule (train #, line, destination, scheduled time at both stations) is bundled
    // (src/trips.js); real-time predictions (ETA + cancellations) come from Metrolink's keyed feed.
    if (url.pathname === '/metrolink/board') {
      try {
        const dir = url.searchParams.get('dir') === 'toFullerton' ? 'toFullerton' : 'toLA'
        const boardStop = dir === 'toLA' ? FULLERTON : LA_UNION

        const upstream = await fetch('https://metrolink-gtfsrt.gbsdigital.us/feed/gtfsrt-trips', {
          headers: { 'X-Api-Key': env.METROLINK_KEY },
        })
        if (!upstream.ok) return json({ error: `upstream ${upstream.status}` }, 502)

        const buf = await upstream.arrayBuffer()
        const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(new Uint8Array(buf))
        const nowSec = Math.floor(Date.now() / 1000)
        const nowMid = secsSinceMidnight(nowSec, LA_TZ)

        const rows = []
        for (const e of feed.entity ?? []) {
          const tu = e.tripUpdate
          const tripId = tu?.trip?.tripId ?? ''
          const sched = TRIPS[tripId]
          if (!sched) continue

          const isToLA = sched.fseq < sched.useq // Fullerton before LA Union = heading to LA
          if (dir === 'toLA' && !isToLA) continue
          if (dir === 'toFullerton' && isToLA) continue

          const rel = tu.trip.scheduleRelationship // number: 3 = CANCELED, 7 = DELETED
          const cancelled = rel === 3 || rel === 7
          const schedTime = dir === 'toLA' ? sched.fdep : sched.udep

          let etaSec = null
          for (const s of tu.stopTimeUpdate ?? []) {
            if (s.stopId === boardStop) {
              const t = Number(s.departure?.time ?? s.arrival?.time ?? 0)
              if (t > 0) etaSec = t
            }
          }

          const etaMid = etaSec != null ? secsSinceMidnight(etaSec, LA_TZ) : null
          // NOTE: delay is COMPUTED (ETA − schedule). The feed's own `delay` field is
          // frequently 0 even when a train is late, so it cannot be trusted.
          const delaySec = etaMid != null ? etaMid - schedTime : null

          rows.push({ train: sched.n, line: sched.r, dest: sched.d, sched: schedTime, etaMid, delaySec, cancelled })
        }

        // window: keep trains that left within the last 20 min, and up to 3 h ahead
        const upcoming = rows.filter(
          (r) => (r.etaMid ?? r.sched) >= nowMid - 1200 && (r.etaMid ?? r.sched) <= nowMid + 3 * 3600,
        )
        upcoming.sort((a, b) => (a.etaMid ?? a.sched) - (b.etaMid ?? b.sched))

        const board = upcoming.map((r) => ({
          train: r.train,
          line: r.line,
          dest: r.dest,
          sched: fmt(r.sched),
          eta: r.etaMid != null ? fmt(r.etaMid) : null,
          delayMin: r.delaySec != null ? Math.max(0, Math.round(r.delaySec / 60)) : null,
          status: r.cancelled ? 'cancelled' : r.delaySec == null ? 'no_live' : r.delaySec > 60 ? 'late' : 'on_time',
        }))

        return json({ board, dir, generatedAt: nowSec })
      } catch (err) {
        return json({ error: err.message }, 500)
      }
    }

    // LA Metro rail board at Union Station (A/B/D lines) via Swiftly GTFS-RT. Same approach as
    // Metrolink: static schedule (src/lametro.js) joined to live trip-updates, delay COMPUTED as
    // ETA - scheduled (never the feed's own delay). Swiftly allows 180 req / 15 min, so cache 45 s.
    if (url.pathname === '/lametro/board') {
      try {
        const station = url.searchParams.get('station') === '7th' ? '7th' : 'union'
        const lineSet = new Set((url.searchParams.get('lines') || 'A,D').toUpperCase().split(',').map((x) => x.trim()).filter(Boolean))
        const nowSec = Math.floor(Date.now() / 1000)
        if (!metroCache || nowSec - metroCache.at > 45) {
          const upstream = await fetch('https://api.goswift.ly/real-time/lametro-rail/gtfs-rt-trip-updates', {
            headers: { Authorization: env.SWIFTLY_KEY },
          })
          if (!upstream.ok) return json({ error: `upstream ${upstream.status}` }, 502)
          const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(new Uint8Array(await upstream.arrayBuffer()))
          metroCache = { at: nowSec, feed }
        }
        const nowMid = secsSinceMidnight(nowSec, LA_TZ)
        const rows = []
        for (const e of metroCache.feed.entity ?? []) {
          const tu = e.tripUpdate
          const sched = (METRO[tu?.trip?.tripId ?? ''] ?? []).find((m) => m.st === station && lineSet.has((m.l || '').charAt(0)))
          if (!sched) continue
          const rel = tu.trip.scheduleRelationship // 3 = CANCELED, 7 = DELETED
          const cancelled = rel === 3 || rel === 7
          let etaSec = null
          for (const s of tu.stopTimeUpdate ?? []) {
            if (s.stopId === sched.s) {
              const t = Number(s.departure?.time ?? s.arrival?.time ?? 0)
              if (t > 0) etaSec = t
            }
          }
          const etaMid = etaSec != null ? secsSinceMidnight(etaSec, LA_TZ) : null
          const delaySec = etaMid != null ? etaMid - sched.t : null
          rows.push({ route: sched.r, line: sched.l, dest: sched.d, sched: sched.t, etaMid, delaySec, cancelled })
        }
        const upcoming = rows.filter((r) => {
          const t = r.etaMid ?? r.sched
          return t >= nowMid - 300 && t <= nowMid + 3600 // last 5 min .. next hour (frequent service)
        })
        upcoming.sort((a, b) => (a.etaMid ?? a.sched) - (b.etaMid ?? b.sched))
        const board = upcoming.slice(0, 12).map((r) => ({
          route: r.route,
          line: r.line,
          dest: r.dest,
          sched: fmt(r.sched),
          eta: r.etaMid != null ? fmt(r.etaMid) : null,
          delayMin: r.delaySec != null ? Math.max(0, Math.round(r.delaySec / 60)) : null,
          status: r.cancelled ? 'cancelled' : r.delaySec == null ? 'no_live' : r.delaySec > 60 ? 'late' : 'on_time',
        }))
        return json({ board, generatedAt: nowSec })
      } catch (err) {
        return json({ error: err.message }, 500)
      }
    }

    if (url.pathname === '/shuttle') {
      try {
        return json(await getShuttle())
      } catch (err) {
        return json({ error: err.message }, 502)
      }
    }

    // Raw trip updates (delays / cancellations) — kept for debugging.
    if (url.pathname === '/metrolink/trips') {
      try {
        const upstream = await fetch('https://metrolink-gtfsrt.gbsdigital.us/feed/gtfsrt-trips', {
          headers: { 'X-Api-Key': env.METROLINK_KEY },
        })
        if (!upstream.ok) return json({ error: `upstream ${upstream.status}` }, 502)
        const buf = await upstream.arrayBuffer()
        const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(new Uint8Array(buf))
        const trips = (feed.entity ?? [])
          .filter((e) => e.tripUpdate)
          .map((e) => {
            const tu = e.tripUpdate
            const stop = tu.stopTimeUpdate && tu.stopTimeUpdate[0]
            const delay = stop && (stop.arrival?.delay ?? stop.departure?.delay ?? 0)
            return {
              tripId: tu.trip?.tripId ?? '',
              routeId: tu.trip?.routeId ?? '',
              stopId: stop?.stopId ?? '',
              delaySec: delay || 0,
              cancelled: [3, 7].includes(tu.trip?.scheduleRelationship),
            }
          })
        return json({ trips })
      } catch (err) {
        return json({ error: err.message }, 500)
      }
    }

    if (url.pathname === '/api/llm/key' || url.pathname === '/api/llm/chat') {
      return handleLlm(request, env, url)
    }

    if (url.pathname === '/api/ollama/chat' || url.pathname === '/api/ollama/models') {
      return handleOllama(request, env, url)
    }

    // Vet queue — the Android app uploads handles to vet; read them back here.
    if (url.pathname === '/vetqueue') {
      try {
        if (request.method === 'POST') {
          const body = await request.json()
          const incoming = Array.isArray(body?.handles)
            ? body.handles.map((h) => String(h).trim()).filter(Boolean)
            : []
          const existing = JSON.parse((await env.VET_QUEUE.get('queue')) || '[]')
          const merged = [...new Set([...existing, ...incoming])]
          await env.VET_QUEUE.put('queue', JSON.stringify(merged))
          return json({ ok: true, count: merged.length, handles: merged })
        }
        if (request.method === 'DELETE') {
          await env.VET_QUEUE.delete('queue')
          return json({ ok: true, handles: [] })
        }
        const handles = JSON.parse((await env.VET_QUEUE.get('queue')) || '[]')
        return json({ ok: true, handles })
      } catch (err) {
        return json({ error: err.message }, 500)
      }
    }

    return json({ ok: true, usage: 'GET /metrolink/board?dir=toLA|toFullerton | GET /metrolink/trips | GET /shuttle | GET /lametro/board?station=union|7th&lines=A,D | POST/GET/DELETE /vetqueue | POST/GET /api/ollama/chat /api/ollama/models' })
  },
}
