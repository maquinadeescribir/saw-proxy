// Generates src/lametro.js from LA Metro rail static GTFS (https://gitlab.com/LACMTA/gtfs_rail/raw/master/gtfs_rail.zip)
// Usage: node gen_lametro.mjs <dir-with-unzipped-gtfs>
import fs from 'node:fs'
const DIR = process.argv[2] || process.env.TMPDIR + '/lmgtfs'
// Union Station rail platforms: 80214 = B & D Lines (subway), 80409 = A Line (+ E via Metro Center not here)
const STATIONS = { 80214: 'union', 80409: 'union', 80122: '7th', 80211: '7th' } // 7th St/Metro Center: 80122 = A & E, 80211 = B & D
const TERM = /^(Metro [A-Z] Line - )?(Union Station|7th Street \/ Metro Center( Station)?|7th St\/Metro Center)$/
function parseCSV(txt) {
  const [header, ...rows] = txt.replace(/\r/g, '').trim().split('\n')
  const cols = header.split(',')
  return rows.map((r) => {
    const o = {}
    // naive split is fine: quoted commas not present in these columns, but handle quotes anyway
    const v = r.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((x) => x.replace(/,$/, '').replace(/^"|"$/g, ''))
    cols.forEach((c, i) => (o[c] = v[i] ?? ''))
    return o
  })
}
const toSecs = (s) => { const [h, m, x] = s.split(':').map(Number); return h * 3600 + m * 60 + (x || 0) }
const routes = {}
for (const r of parseCSV(fs.readFileSync(`${DIR}/routes.txt`, 'utf8'))) routes[r.route_id] = r.route_long_name.replace(/^Metro /, '')
const trips = {}
for (const t of parseCSV(fs.readFileSync(`${DIR}/trips.txt`, 'utf8'))) trips[t.trip_id] = t
const out = {}
const lastStop = {}
const rows = parseCSV(fs.readFileSync(`${DIR}/stop_times.txt`, 'utf8'))
for (const s of rows) {
  const t = trips[s.trip_id]; if (!t) continue
  const st = STATIONS[s.stop_id]
  if (st && !TERM.test(s.stop_headsign)) { // skip trips terminating here
    ;(out[s.trip_id] ||= []).push({ st, r: t.route_id, l: routes[t.route_id], d: (s.stop_headsign || '').replace(/^Metro \w Line - /, ''), s: s.stop_id, t: toSecs(s.departure_time) % 86400 })
  }
}
const js = `// Auto-generated: LA Metro rail trips serving Union Station (trip_id -> route id, line, destination, stop_id, scheduled secs since midnight)\n// Source: https://gitlab.com/LACMTA/gtfs_rail/raw/master/gtfs_rail.zip — regenerate with \`node gen_lametro.mjs <dir>\` when Metro publishes a new schedule.\nexport default ${JSON.stringify(out)}\n`
fs.writeFileSync('C:/Users/Andre/saw-proxy/src/lametro.js', js)
console.log(Object.keys(out).length, 'trips;', (js.length / 1024).toFixed(0), 'KB')
console.log(JSON.stringify(Object.values(out).flat().slice(0, 2)), [...new Set(Object.values(out).flat().map(v => v.l + '>' + v.d))].join(' | '))
