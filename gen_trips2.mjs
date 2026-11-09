import fs from 'node:fs'

const DIR = 'C:/Users/Andre/AppData/Local/Temp/mlgtfs'
const FULLERTON = '174'
const LA_UNION = '107'

function parseCSV(txt) {
  const [header, ...rows] = txt.trim().split('\n')
  const cols = header.split(',').map((c) => c.replace(/"/g, ''))
  return rows.map((r) => {
    const o = {}
    r.split(',').forEach((v, i) => (o[cols[i]] = v.replace(/"/g, '')))
    return o
  })
}

const toSecs = (hhmmss) => {
  const [h, m, s] = hhmmss.split(':').map(Number)
  return h * 3600 + m * 60 + (s || 0)
}

const trips = parseCSV(fs.readFileSync(`${DIR}/trips.txt`, 'utf8'))
const tripMap = {}
for (const t of trips) tripMap[t.trip_id] = { n: t.trip_short_name, h: t.trip_headsign, r: t.route_id }

const st = parseCSV(fs.readFileSync(`${DIR}/stop_times.txt`, 'utf8'))
const full = {}
const union = {}
for (const row of st) {
  if (row.stop_id === FULLERTON) full[row.trip_id] = { seq: Number(row.stop_sequence), dep: toSecs(row.departure_time) }
  if (row.stop_id === LA_UNION) union[row.trip_id] = { seq: Number(row.stop_sequence), dep: toSecs(row.departure_time) }
}

const out = {}
for (const [tid, t] of Object.entries(tripMap)) {
  const f = full[tid]
  const u = union[tid]
  if (!f || !u) continue // must serve BOTH stations to be on either board
  out[tid] = { n: t.n, r: t.r, d: t.h, fseq: f.seq, fdep: f.dep, useq: u.seq, udep: u.dep }
}

const nToLA = Object.values(out).filter((v) => v.fseq < v.useq).length
const nToFull = Object.values(out).filter((v) => v.useq < v.fseq).length
const js = `// Auto-generated static map: Fullerton <-> LA Union (trip_id -> train/line/dest/stop-seq/departure-sec-since-midnight for both stations)\n// fseq/fdep = Fullerton (174), useq/udep = LA Union (107). Regenerate when Metrolink schedules change (~5x/yr).\n// Source: metrolinktrains.com/globalassets/about/gtfs/gtfs.zip\nexport default ${JSON.stringify(out)}\n`
fs.writeFileSync('C:/Users/Andre/saw-proxy/src/trips.js', js)

console.log(`wrote ${Object.keys(out).length} trips (${nToLA} →LA, ${nToFull} →Fullerton) to src/trips.js`)
