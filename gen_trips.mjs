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
const fullDep = {}
const fullSeq = {}
const unionSeq = {}
for (const row of st) {
  if (row.stop_id === FULLERTON) {
    fullDep[row.trip_id] = row.departure_time
    fullSeq[row.trip_id] = Number(row.stop_sequence)
  }
  if (row.stop_id === LA_UNION) unionSeq[row.trip_id] = Number(row.stop_sequence)
}

const out = {}
for (const [tid, t] of Object.entries(tripMap)) {
  if (fullDep[tid] === undefined) continue
  const toLA = unionSeq[tid] !== undefined && unionSeq[tid] > fullSeq[tid]
  if (!toLA) continue
  out[tid] = { n: t.n, r: t.r, d: t.h, t: toSecs(fullDep[tid]) }
}

const sorted = Object.entries(out).sort((a, b) => a[1].t - b[1].t)
const js = `// Auto-generated static map: Fullerton -> LA Union departures (trip_id -> train/line/dest/scheduled-departure-sec-since-midnight)\n// Regenerate when Metrolink schedules change (~5x/yr). Source: metrolinktrains.com/globalassets/about/gtfs/gtfs.zip\nexport default ${JSON.stringify(out)}\n`
fs.writeFileSync('C:/Users/Andre/saw-proxy/src/trips.js', js)

console.log(`wrote ${sorted.length} trips to src/trips.js`)
for (const [tid, v] of sorted) {
  const h = String(Math.floor(v.t / 3600)).padStart(2, '0')
  const m = String(Math.floor((v.t % 3600) / 60)).padStart(2, '0')
  console.log(`  ${tid}  Train ${v.n} (${v.r}) → ${v.d}  ${h}:${m}`)
}
