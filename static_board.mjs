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

const trips = parseCSV(fs.readFileSync(`${DIR}/trips.txt`, 'utf8'))
const tripMap = {}
for (const t of trips) tripMap[t.trip_id] = { n: t.trip_short_name, h: t.trip_headsign, r: t.route_id, svc: t.service_id }

const st = parseCSV(fs.readFileSync(`${DIR}/stop_times.txt`, 'utf8'))

// which trips stop at Fullerton, and do they continue to LA Union?
const fullertonTrips = {}
for (const row of st) {
  if (row.stop_id === FULLERTON) fullertonTrips[row.trip_id] = { dep: row.departure_time, seq: Number(row.stop_sequence) }
}
const unionSeq = {}
for (const row of st) {
  if (row.stop_id === LA_UNION) unionSeq[row.trip_id] = Number(row.stop_sequence)
}

const board = []
for (const [tid, f] of Object.entries(fullertonTrips)) {
  const t = tripMap[tid]
  if (!t) continue
  const toLA = unionSeq[tid] !== undefined && unionSeq[tid] > f.seq
  if (!toLA) continue
  board.push({ tid, train: t.n, line: t.r, dest: t.h, dep: f.dep, svc: t.svc })
}

// morning departures (06:00–10:00)
const morning = board.filter((b) => b.dep >= '06:00:00' && b.dep <= '10:00:00')
morning.sort((a, b) => a.dep.localeCompare(b.dep))
console.log('=== Static schedule: Fullerton departures → LA Union, 06:00–10:00 ===')
for (const b of morning) {
  console.log(`${b.dep.slice(0, 5)}  Train ${b.train} (${b.line}) → ${b.dest}  [svc ${b.svc}]`)
}
console.log(`\n${morning.length} morning departures; ${board.length} total today`)

// which lines serve Fullerton at all
const lines = [...new Set(board.map((b) => b.line))]
console.log('\nLines serving Fullerton → LA Union:', lines.join(' | '))
