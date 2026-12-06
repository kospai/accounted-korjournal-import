/**
 * Accounted Körjournal-importör (Santa Claude 2026)
 *
 * Zero-dependency Node.js server (Node 18+) serving the local web UI and
 * proxying authenticated MCP JSON-RPC calls to Accounted.
 *
 * Security & privacy:
 * - Binds to 127.0.0.1 by default (local-only).
 * - API keys are passed per request and never written to disk or logged.
 */

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCsvBuffer } from './lib/parse-csv.mjs'
import { parseXlsxBuffer } from './lib/parse-xlsx.mjs'
import { parsePdfBuffer } from './lib/parse-pdf.mjs'
import {
  markDuplicates,
  normalizeTrips,
  summarizeSelection,
} from './lib/normalize-trips.mjs'
import { generateKorjournalPdf } from './lib/generate-pdf.mjs'
import { AccountedMcpClient } from './lib/mcp-client.mjs'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const PUBLIC_DIR = join(__dirname, 'public')
const SAMPLES_DIR = join(__dirname, 'samples')
const PORT = Number(process.env.PORT || 3456)
const HOST = process.env.HOST || '127.0.0.1'
const MAX_BODY_BYTES = 18 * 1024 * 1024 // 18 MB (supports 10 MB base64 files)

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.csv': 'text/csv; charset=utf-8',
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Filen är för stor (max 12 MB)'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolveBody(raw ? JSON.parse(raw) : {})
      } catch {
        reject(new Error('Ogiltig JSON i anropet'))
      }
    })
    req.on('error', reject)
  })
}

function parseUploadedFile({ fileName, contentBase64, mappingOverride }) {
  const lower = String(fileName || '').toLowerCase()
  const buffer = Buffer.from(contentBase64, 'base64')

  let parsed
  if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm')) {
    parsed = parseXlsxBuffer(buffer)
  } else if (lower.endsWith('.pdf')) {
    parsed = parsePdfBuffer(buffer)
  } else if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    parsed = parseCsvBuffer(buffer)
  } else {
    // Magic-byte sniff fallback: PK.. = xlsx, %PDF = pdf, else csv
    if (buffer[0] === 0x50 && buffer[1] === 0x4b) {
      parsed = parseXlsxBuffer(buffer)
    } else if (buffer.subarray(0, 4).toString('ascii') === '%PDF') {
      parsed = parsePdfBuffer(buffer)
    } else {
      parsed = parseCsvBuffer(buffer)
    }
  }

  const normalized = normalizeTrips({
    headers: parsed.headers,
    rows: parsed.rows,
    mappingOverride,
  })

  return {
    fileName,
    sourceFormat: parsed.format,
    pdfEngine: parsed.pdfEngine || null,
    ...normalized,
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

export async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${HOST}:${PORT}`)
  const pathname = url.pathname

  try {
    // 1. Parse uploaded CSV / XLSX / PDF
    if (req.method === 'POST' && pathname === '/api/parse') {
      const body = await readJsonBody(req)
      if (!body.contentBase64) {
        return sendJson(res, 400, { error: 'Ingen fil skickades med' })
      }
      const result = parseUploadedFile({
        fileName: body.fileName || 'korjournal.csv',
        contentBase64: body.contentBase64,
        mappingOverride: body.mappingOverride,
      })
      return sendJson(res, 200, result)
    }

    // 2. Load bundled anonymized WorkMirror sample
    if (req.method === 'GET' && pathname === '/api/sample') {
      const samplePath = join(SAMPLES_DIR, 'workmirror-exempel.csv')
      const buffer = await readFile(samplePath)
      const result = parseUploadedFile({
        fileName: 'workmirror-november-exempel.csv',
        contentBase64: buffer.toString('base64'),
      })
      return sendJson(res, 200, {
        ...result,
        sampleBase64: buffer.toString('base64'),
      })
    }

    // 3. Connect to Accounted MCP, fetch company + employees + duplicate check
    if (req.method === 'POST' && pathname === '/api/accounted/connect') {
      const body = await readJsonBody(req)
      const client = new AccountedMcpClient({
        apiKey: body.apiKey,
        baseUrl: body.baseUrl,
      })

      const [companiesRes, employeesRes, existingRes] = await Promise.all([
        client.listCompanies().catch(() => null),
        client.listEmployees().catch(() => ({ employees: [] })),
        body.from && body.to
          ? client.listMileageTrips({ from: body.from, to: body.to }).catch(() => ({ trips: [] }))
          : Promise.resolve({ trips: [] }),
      ])

      const companies = companiesRes?.companies || []
      const activeCompany = companies.find((c) => c.is_active) || companies[0] || null
      const employees = employeesRes?.employees || []
      const existingTrips = existingRes?.trips || []

      return sendJson(res, 200, {
        ok: true,
        isTestKey: client.isTestKey,
        company: activeCompany,
        employees,
        existingTrips,
      })
    }

    // 4. Duplicate check against Accounted for a loaded trip list
    if (req.method === 'POST' && pathname === '/api/accounted/check-duplicates') {
      const body = await readJsonBody(req)
      const client = new AccountedMcpClient({
        apiKey: body.apiKey,
        baseUrl: body.baseUrl,
      })
      const existingRes = await client.listMileageTrips({
        from: body.from,
        to: body.to,
      })
      const marked = markDuplicates(body.trips || [], existingRes?.trips || [])
      return sendJson(res, 200, {
        existingCount: existingRes?.count ?? (existingRes?.trips?.length || 0),
        trips: marked,
      })
    }

    // 5. Streamed batch import into Accounted via MCP (NDJSON progress lines)
    if (req.method === 'POST' && pathname === '/api/accounted/import') {
      const body = await readJsonBody(req)
      const trips = Array.isArray(body.trips) ? body.trips : []
      const demoMode = Boolean(body.demoMode)
      const autoApprove = body.autoApprove !== false

      if (trips.length === 0) {
        return sendJson(res, 400, { error: 'Inga resor valda för import' })
      }

      const client = demoMode
        ? null
        : new AccountedMcpClient({
            apiKey: body.apiKey,
            baseUrl: body.baseUrl,
          })

      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })

      const emit = (obj) => {
        res.write(JSON.stringify(obj) + '\n')
      }

      let imported = 0
      let stagedOnly = 0
      let failed = 0
      let approvePermissionWarned = false

      for (let i = 0; i < trips.length; i++) {
        const trip = trips[i]
        try {
          if (demoMode) {
            await sleep(75)
            imported++
            emit({
              type: 'progress',
              index: i + 1,
              total: trips.length,
              local_id: trip.local_id,
              status: 'imported_demo',
              trip_date: trip.trip_date,
              route: `${trip.from_location} -> ${trip.to_location}`,
            })
            continue
          }

          const staged = await client.logMileageTrip({
            trip_date: trip.trip_date,
            vehicle_type: body.vehicleType || 'own_car',
            vehicle_registration: body.vehicleRegistration || trip.vehicle_registration || undefined,
            odometer_start: trip.odometer_start,
            odometer_end: trip.odometer_end,
            distance_km: trip.distance_km,
            from_location: trip.from_location,
            to_location: trip.to_location,
            purpose: trip.purpose,
            visited: trip.visited || undefined,
            is_round_trip: Boolean(trip.is_round_trip),
            employee_id: body.employeeId || undefined,
            notes: trip.notes || undefined,
          })

          let status = 'staged'
          const operationId = staged?.operation_id

          if (autoApprove && operationId && !client.isTestKey && !approvePermissionWarned) {
            try {
              await client.approvePendingOperation(operationId, staged?.risk_level === 'high')
              status = 'imported'
              imported++
            } catch (approveErr) {
              const msg = String(approveErr?.message || '')
              if (msg.includes('403') || msg.includes('pending_operations:approve') || msg.includes('scope')) {
                approvePermissionWarned = true
                stagedOnly++
                status = 'staged_needs_web_approval'
              } else {
                throw approveErr
              }
            }
          } else {
            stagedOnly++
            status = client.isTestKey ? 'simulated_test_key' : 'staged'
          }

          emit({
            type: 'progress',
            index: i + 1,
            total: trips.length,
            local_id: trip.local_id,
            status,
            operation_id: operationId || null,
            trip_date: trip.trip_date,
            route: `${trip.from_location} -> ${trip.to_location}`,
          })

          // Gentle pacing for large batches to stay well within Accounted's 100 RPM limit.
          if (trips.length > 20) {
            await sleep(autoApprove ? 700 : 350)
          }
        } catch (err) {
          failed++
          emit({
            type: 'progress',
            index: i + 1,
            total: trips.length,
            local_id: trip.local_id,
            status: 'error',
            error: err instanceof Error ? err.message : 'Okänt fel',
            trip_date: trip.trip_date,
            route: `${trip.from_location} -> ${trip.to_location}`,
          })
        }
      }

      emit({
        type: 'done',
        imported,
        stagedOnly,
        failed,
        total: trips.length,
        demoMode,
        approvePermissionMissing: approvePermissionWarned,
      })
      res.end()
      return
    }

    // 6. Book the imported period as one milersättning verifikat + optionally attach PDF underlag
    if (req.method === 'POST' && pathname === '/api/accounted/book') {
      const body = await readJsonBody(req)
      if (body.demoMode) {
        return sendJson(res, 200, {
          ok: true,
          demoMode: true,
          voucher: 'A-DEMO',
          journal_entry_id: 'demo-verifikat-id',
          attachedPdf: Boolean(body.attachPdf),
          message: 'Demo-bokföring klar: Debet 7331 / Kredit ' + (body.counterAccount || '2820'),
        })
      }

      const client = new AccountedMcpClient({
        apiKey: body.apiKey,
        baseUrl: body.baseUrl,
      })

      const staged = await client.bookMileagePeriod({
        from: body.from,
        to: body.to,
        entryDate: body.entryDate,
        counterAccount: body.counterAccount || '2820',
        employeeId: body.employeeId || undefined,
      })

      let committed = null
      let journalEntryId = null
      let voucherLabel = null

      if (body.autoApprove !== false && staged?.operation_id && !client.isTestKey) {
        committed = await client.approvePendingOperation(
          staged.operation_id,
          staged?.risk_level === 'high'
        )
        journalEntryId = committed?.data?.journal_entry_id || null
        voucherLabel = committed?.data?.voucher || null
      }

      let attachedDocumentId = null
      let attachError = null

      if (body.attachPdf && journalEntryId && !client.isTestKey) {
        try {
          let pdfBuffer
          let pdfName
          if (body.originalPdfBase64) {
            pdfBuffer = Buffer.from(body.originalPdfBase64, 'base64')
            pdfName = body.sourceFileName || `korjournal-${body.from}-${body.to}.pdf`
          } else {
            const summary = summarizeSelection(
              (body.trips || []).map((t) => ({ ...t, selected: true, is_duplicate: false })),
              body.vehicleType || 'own_car'
            )
            pdfBuffer = generateKorjournalPdf({
              companyName: body.companyName || '',
              driverName: body.driverName || '',
              periodFrom: body.from,
              periodTo: body.to,
              vehicleType: body.vehicleType || 'own_car',
              vehicleRegistration: body.vehicleRegistration || '',
              sourceFileName: body.sourceFileName || '',
              trips: body.trips || [],
              totalKm: summary.total_km,
              totalMil: summary.total_mil,
              totalAmount: summary.total_amount,
            })
            pdfName = `korjournal-${body.from}-till-${body.to}.pdf`
          }

          const uploaded = await client.uploadDocument({
            fileName: pdfName,
            buffer: pdfBuffer,
            mimeType: 'application/pdf',
          })

          if (uploaded?.document_id) {
            const linkStaged = await client.linkDocumentToVoucher({
              documentId: uploaded.document_id,
              journalEntryId,
            })
            if (linkStaged?.operation_id) {
              await client.approvePendingOperation(linkStaged.operation_id, false)
            }
            attachedDocumentId = uploaded.document_id
          }
        } catch (err) {
          attachError = err instanceof Error ? err.message : 'Kunde inte koppla PDF-bilaga'
        }
      }

      return sendJson(res, 200, {
        ok: true,
        stagedOnly: !committed,
        operation_id: staged?.operation_id || null,
        journal_entry_id: journalEntryId,
        voucher: voucherLabel,
        preview: staged?.preview || null,
        attachedDocumentId,
        attachError,
      })
    }

    // 7. Download a clean Skatteverket PDF underlag for the selected trips
    if (req.method === 'POST' && pathname === '/api/export-pdf') {
      const body = await readJsonBody(req)
      const trips = Array.isArray(body.trips) ? body.trips : []
      const summary = summarizeSelection(
        trips.map((t) => ({ ...t, selected: true, is_duplicate: false })),
        body.vehicleType || 'own_car'
      )
      const pdfBuffer = generateKorjournalPdf({
        companyName: body.companyName || '',
        driverName: body.driverName || '',
        periodFrom: body.from || '',
        periodTo: body.to || '',
        vehicleType: body.vehicleType || 'own_car',
        vehicleRegistration: body.vehicleRegistration || '',
        sourceFileName: body.sourceFileName || '',
        trips,
        totalKm: summary.total_km,
        totalMil: summary.total_mil,
        totalAmount: summary.total_amount,
      })

      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="korjournal-${body.from || 'export'}.pdf"`,
        'Content-Length': pdfBuffer.length,
      })
      res.end(pdfBuffer)
      return
    }

    // 8. Static frontend files from public/
    const cleanPath = pathname === '/' ? '/index.html' : pathname
    const resolvedPath = resolve(PUBLIC_DIR, `.${cleanPath}`)
    if (!resolvedPath.startsWith(PUBLIC_DIR)) {
      return sendJson(res, 403, { error: 'Forbidden' })
    }

    try {
      const content = await readFile(resolvedPath)
      const ext = extname(resolvedPath).toLowerCase()
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      })
      res.end(content)
    } catch {
      sendJson(res, 404, { error: 'Not found' })
    }
  } catch (err) {
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : 'Internt serverfel',
    })
  }
}

export function startServer(port = PORT, host = HOST) {
  const server = createServer(handleRequest)
  server.listen(port, host, () => {
    console.log(`\n  Accounted Körjournal-importör kör på http://${host}:${port}\n`)
  })
  return server
}

// Start directly when executed as main script
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer()
}
