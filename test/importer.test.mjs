import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'

import { parseCsvBuffer } from '../lib/parse-csv.mjs'
import { excelSerialToIso, parseXlsxBuffer } from '../lib/parse-xlsx.mjs'
import { parsePdfBuffer } from '../lib/parse-pdf.mjs'
import { generateKorjournalPdf } from '../lib/generate-pdf.mjs'
import {
  markDuplicates,
  normalizeTrips,
  summarizeSelection,
} from '../lib/normalize-trips.mjs'
import { AccountedMcpClient } from '../lib/mcp-client.mjs'

const __dirname = fileURLToPath(new URL('.', import.meta.url))

/**
 * Helper to create a valid minimal compressed .xlsx ZIP buffer in memory
 * so we can test the zero-dependency XLSX parser end-to-end.
 */
function buildMiniZip(files) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const [name, contentStr] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const rawBuf = Buffer.from(contentStr, 'utf8')
    const compBuf = deflateRawSync(rawBuf)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8) // deflate
    local.writeUInt32LE(compBuf.length, 18)
    local.writeUInt32LE(rawBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)

    localParts.push(local, compBuf)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(compBuf.length, 20)
    central.writeUInt32LE(rawBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)

    centralParts.push(central)
    offset += local.length + compBuf.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(centralParts.length, 8)
  eocd.writeUInt16LE(centralParts.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

test('WorkMirror CSV: detects provider, filters Private vs Work, clusters Uppsala, flags odometer rollback', () => {
  const sampleBuf = readFileSync(join(__dirname, '..', 'samples', 'workmirror-exempel.csv'))
  const parsed = parseCsvBuffer(sampleBuf)
  const result = normalizeTrips({ headers: parsed.headers, rows: parsed.rows })

  assert.equal(result.provider, 'WorkMirror')
  assert.equal(result.meta.total_rows, 24)
  assert.equal(result.meta.business_rows, 18)
  assert.equal(result.meta.private_rows, 6)
  assert.deepEqual(result.meta.vehicles, ['ABC123'])
  assert.deepEqual(result.meta.drivers, ['Anna Lindqvist'])

  // All 12 Uppsala legs (outbound + return across 3 nearby streets) must cluster into ONE 75320 Uppsala group
  const uppsala = result.clusters.find((c) => c.key === '75320 uppsala')
  assert.ok(uppsala, 'Expected 75320 Uppsala cluster')
  assert.equal(uppsala.trip_count, 12)

  // Every odometer must be rounded to integer with end > start
  for (const trip of result.trips) {
    assert.equal(Number.isInteger(trip.odometer_start), true)
    assert.equal(Number.isInteger(trip.odometer_end), true)
    assert.ok(trip.odometer_end > trip.odometer_start)
  }

  // Must flag the synthetic -18 km GPS rollback on 2026-11-05
  const rollbackTrip = result.trips.find((t) =>
    t.warnings.some((w) => w.code === 'ODOMETER_ROLLBACK')
  )
  assert.ok(rollbackTrip, 'Expected ODOMETER_ROLLBACK warning on 2026-11-05')
  assert.equal(rollbackTrip.trip_date, '2026-11-05')

  // Summary math: round2(totalKm / 10) * 25 kr/mil
  const summary = summarizeSelection(result.trips, 'own_car')
  assert.equal(summary.trip_count, 18)
  assert.equal(summary.missing_purpose_count, 18)
  assert.equal(summary.total_amount, Math.round((summary.total_mil * 25) * 100) / 100)
})

test('Swedish semicolon CSV with mil unit converts mil to km and handles decimal commas', () => {
  const csv = [
    'Datum;Regnr;Från;Till;Sträcka (mil);Typ;Ärende',
    '2026-11-10;XYZ99A;Stockholm;Uppsala;7,2;Tjänst;Kundmöte',
    '2026-11-11;XYZ99A;Stockholm;Solna;0,8;Privat;',
  ].join('\n')

  const parsed = parseCsvBuffer(Buffer.from(csv, 'utf8'))
  assert.equal(parsed.delimiter, ';')
  const norm = normalizeTrips({ headers: parsed.headers, rows: parsed.rows })

  assert.equal(norm.trips.length, 2)
  assert.equal(norm.trips[0].distance_km, 72)
  assert.equal(norm.trips[0].is_business, true)
  assert.equal(norm.trips[0].purpose, 'Kundmöte')
  assert.equal(norm.trips[1].is_business, false)
})

test('Zero-dependency XLSX parser reads compressed sheets, shared strings, and Excel serial dates', () => {
  // 46356 in Excel 1900 date system = 2026-11-30
  assert.equal(excelSerialToIso(46356), '2026-11-30')

  const sharedStrings = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>Datum</t></si>
  <si><t>Från adress</t></si>
  <si><t>Till adress</t></si>
  <si><t>Distance (km)</t></si>
  <si><t>Trip Type</t></si>
  <si><t>Stockholm</t></si>
  <si><t>Uppsala</t></si>
  <si><t>Business</t></si>
</sst>`

  const styles = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cellXfs count="2">
    <xf numFmtId="0"/>
    <xf numFmtId="14"/>
  </cellXfs>
</styleSheet>`

  const sheet1 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
      <c r="E1" t="s"><v>4</v></c>
    </row>
    <row r="2">
      <c r="A2" s="1"><v>46356</v></c>
      <c r="B2" t="s"><v>5</v></c>
      <c r="C2" t="s"><v>6</v></c>
      <c r="D2"><v>71.4</v></c>
      <c r="E2" t="s"><v>7</v></c>
    </row>
  </sheetData>
</worksheet>`

  const xlsxBuf = buildMiniZip({
    'xl/sharedStrings.xml': sharedStrings,
    'xl/styles.xml': styles,
    'xl/worksheets/sheet1.xml': sheet1,
  })

  const parsed = parseXlsxBuffer(xlsxBuf)
  const norm = normalizeTrips({ headers: parsed.headers, rows: parsed.rows })
  assert.equal(norm.provider, 'Lexus Link+ / Toyota MyT')
  assert.equal(norm.trips.length, 1)
  assert.equal(norm.trips[0].trip_date, '2026-11-30')
  assert.equal(norm.trips[0].from_location, 'Stockholm')
  assert.equal(norm.trips[0].to_location, 'Uppsala')
  assert.equal(norm.trips[0].distance_km, 71.4)
  assert.equal(norm.trips[0].is_business, true)
})

test('PDF generator produces valid %PDF-1.4 and PDF parser roundtrips tabular trips', () => {
  const trips = [
    {
      trip_date: '2026-11-11',
      from_location: 'Stockholm',
      to_location: 'Uppsala',
      odometer_start: 41399,
      odometer_end: 41471,
      distance_km: 71.3,
      purpose: 'Kundbesök',
      visited: 'Nordic Consulting AB',
    },
    {
      trip_date: '2026-11-11',
      from_location: 'Uppsala',
      to_location: 'Stockholm',
      odometer_start: 41471,
      odometer_end: 41542,
      distance_km: 71.5,
      purpose: 'Kundbesök',
      visited: 'Nordic Consulting AB',
    },
  ]

  const pdfBuf = generateKorjournalPdf({
    companyName: 'Exempel AB',
    driverName: 'Anna Lindqvist',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-30',
    vehicleType: 'own_car',
    vehicleRegistration: 'ABC123',
    trips,
    totalKm: 142.8,
    totalMil: 14.28,
    totalAmount: 357.0,
  })

  assert.equal(pdfBuf.subarray(0, 8).toString('ascii'), '%PDF-1.4')
  assert.ok(pdfBuf.toString('latin1').includes('%%EOF'))

  const parsedPdf = parsePdfBuffer(pdfBuf)
  const norm = normalizeTrips({ headers: parsedPdf.headers, rows: parsedPdf.rows })
  assert.equal(norm.trips.length, 2)
  assert.equal(norm.trips[0].trip_date, '2026-11-11')
  assert.equal(norm.trips[0].distance_km, 71.3)
  assert.equal(norm.trips[0].vehicle_registration, 'ABC123')
})

test('Duplicate check detects both WorkMirror Import-ID and matching date+distance+from', () => {
  const local = [
    {
      local_id: '1',
      external_id: '100122',
      trip_date: '2026-11-26',
      distance_km: 71.4,
      from_location: 'Svartbäcksgatan 14, 75320 Uppsala',
      selected: true,
    },
    {
      local_id: '2',
      external_id: '999999',
      trip_date: '2026-11-27',
      distance_km: 36.2,
      from_location: 'Kungsgatan 12, 11143 Stockholm',
      selected: true,
    },
  ]

  const existing = [
    {
      trip_date: '2026-11-26',
      distance_km: 71.4,
      from_location: 'Annan text',
      notes: 'WorkMirror #100122',
    },
  ]

  const marked = markDuplicates(local, existing)
  assert.equal(marked[0].is_duplicate, true)
  assert.equal(marked[0].selected, false)
  assert.equal(marked[1].is_duplicate, false)
  assert.equal(marked[1].selected, true)
})

test('AccountedMcpClient sends JSON-RPC 2.0, parses SSE, and retries on 429', async () => {
  let calls = 0
  const mockFetch = async (url, init) => {
    calls++
    assert.ok(url.includes('tool_namespace=accounted'))
    assert.equal(init.headers.Authorization, 'Bearer gnubok_sk_test_123')
    if (calls === 1) {
      return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0.01' } })
    }
    const body = JSON.parse(init.body)
    assert.equal(body.method, 'tools/call')
    assert.equal(body.params.name, 'accounted_list_mileage_trips')
    const sse = `event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      result: {
        structuredContent: { trips: [], count: 0, total_km: 0, draft_km: 0 },
      },
    })}\n\n`
    return new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
  }

  const client = new AccountedMcpClient({
    apiKey: 'gnubok_sk_test_123',
    fetchImpl: mockFetch,
  })
  assert.equal(client.isTestKey, true)

  const res = await client.listMileageTrips({ from: '2026-11-01', to: '2026-11-30' })
  assert.equal(calls, 2)
  assert.equal(res.count, 0)
})
