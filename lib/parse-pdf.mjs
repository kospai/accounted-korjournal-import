/**
 * Zero-dependency PDF körjournal extractor.
 *
 * Strategy:
 * 1. If Poppler's `pdftotext` is installed locally, use `pdftotext -layout`
 *    for highest layout fidelity on complex CID/TrueType PDFs (e.g. Lexus Link+,
 *    ABAX, Volvo Cars).
 * 2. Otherwise (or if pdftotext fails), extract text directly from the PDF
 *    streams in pure Node.js using `node:zlib` (FlateDecode), WinAnsi/PDFDoc
 *    encoding, and ToUnicode CMap parsing.
 * 3. Parse lines into structured trip rows by detecting either aligned columns
 *    or Swedish/international trip line patterns (date + distance + addresses).
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'

const ISO_DATE_RE = /\b(20\d{2}[-/.]\d{2}[-/.]\d{2})\b/
const EU_DATE_RE = /\b(\d{2}[./-]\d{2}[./-]20\d{2})\b/
const REGNR_RE = /\b([A-HJ-PR-UW-Z]{3}\s?\d{2}[A-HJ-PR-UW-Z0-9])\b/
const DISTANCE_KM_RE = /(\d+(?:[.,]\d+)?)\s*(km|mil)\b/i

/**
 * Attempt layout-preserving extraction via system `pdftotext` when available.
 */
function trySystemPdftotext(buffer) {
  let dir = null
  try {
    dir = mkdtempSync(join(tmpdir(), 'accounted-kj-'))
    const pdfPath = join(dir, 'input.pdf')
    writeFileSync(pdfPath, buffer)
    const out = execFileSync('pdftotext', ['-layout', '-enc', 'UTF-8', pdfPath, '-'], {
      timeout: 8000,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const text = out.toString('utf8')
    return text.trim().length > 20 ? text : null
  } catch {
    return null
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // Ignore cleanup failure in tmpdir.
      }
    }
  }
}

/**
 * Decode a PDF literal string `(...)` handling octal escapes and standard escapes.
 */
function decodePdfLiteralString(raw) {
  const bytes = []
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '\\') {
      bytes.push(raw.charCodeAt(i) & 0xff)
      continue
    }
    const next = raw[++i]
    if (next == null) break
    if (next === 'n') bytes.push(0x0a)
    else if (next === 'r') bytes.push(0x0d)
    else if (next === 't') bytes.push(0x09)
    else if (next === 'b') bytes.push(0x08)
    else if (next === 'f') bytes.push(0x0c)
    else if (next === '(' || next === ')' || next === '\\') bytes.push(next.charCodeAt(0))
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && raw[i + 1] === '\n') i++
    } else if (next >= '0' && next <= '7') {
      let oct = next
      for (let k = 0; k < 2 && raw[i + 1] >= '0' && raw[i + 1] <= '7'; k++) {
        oct += raw[++i]
      }
      bytes.push(parseInt(oct, 8) & 0xff)
    } else {
      bytes.push(next.charCodeAt(0) & 0xff)
    }
  }
  return Buffer.from(bytes).toString('latin1')
}

function decodePdfHexString(hex, cmap) {
  const clean = hex.replace(/\s+/g, '')
  if (cmap && cmap.size > 0) {
    // Try 4-hex-digit (2-byte CID) mapping first, then 2-hex-digit.
    let out = ''
    let matched = false
    if (clean.length % 4 === 0) {
      for (let i = 0; i < clean.length; i += 4) {
        const key = clean.slice(i, i + 4).toUpperCase()
        if (cmap.has(key)) {
          out += cmap.get(key)
          matched = true
        } else {
          out += String.fromCharCode(parseInt(key, 16))
        }
      }
      if (matched) return out
    }
    out = ''
    for (let i = 0; i < clean.length; i += 2) {
      const key = clean.slice(i, i + 2).toUpperCase()
      out += cmap.get(key) ?? String.fromCharCode(parseInt(key, 16))
    }
    return out
  }

  const buf = Buffer.from(clean.length % 2 === 1 ? `${clean}0` : clean, 'hex')
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // UTF-16BE BOM
    let out = ''
    for (let i = 2; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode((buf[i] << 8) | buf[i + 1])
    }
    return out
  }
  return buf.toString('latin1')
}

function parseToUnicodeCmaps(streams) {
  const cmap = new Map()
  for (const s of streams) {
    if (!s.includes('beginbfchar') && !s.includes('beginbfrange')) continue
    const bfcharRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g
    let m
    while ((m = bfcharRe.exec(s)) !== null) {
      const src = m[1].toUpperCase()
      const dstHex = m[2]
      let text = ''
      for (let i = 0; i + 3 < dstHex.length; i += 4) {
        text += String.fromCharCode(parseInt(dstHex.slice(i, i + 4), 16))
      }
      if (text) cmap.set(src, text)
    }
  }
  return cmap
}

/**
 * Pure-JS fallback PDF text extractor using Node's built-in inflateSync.
 */
export function extractTextFromPdfBuffer(buffer) {
  const viaSystem = trySystemPdftotext(buffer)
  if (viaSystem) return { text: viaSystem, engine: 'pdftotext' }

  const raw = buffer.toString('latin1')
  const decompressedStreams = []
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g
  let match

  while ((match = streamRe.exec(raw)) !== null) {
    const streamData = Buffer.from(match[1], 'latin1')
    try {
      const inflated = inflateSync(streamData)
      decompressedStreams.push(inflated.toString('latin1'))
    } catch {
      // Uncompressed stream (e.g. plain PDF content stream)
      decompressedStreams.push(match[1])
    }
  }

  const cmap = parseToUnicodeCmaps(decompressedStreams)
  const lines = []

  for (const content of decompressedStreams) {
    if (!content.includes('BT') || !content.includes('ET')) continue
    // Collect positioned spans across ALL BT..ET blocks on the page so table
    // cells emitted in separate text objects at the same Y-coordinate reconstruct
    // into one horizontal table row.
    const spans = []
    const btRe = /BT([\s\S]*?)ET/g
    let bt
    while ((bt = btRe.exec(content)) !== null) {
      const block = bt[1]
      let currentX = 0
      let currentY = 0

      const tokenRe =
        /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+Td|(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+Tm|\(((?:\\.|[^\\()])*)\)\s*Tj|<([0-9A-Fa-f\s]+)>\s*Tj|\[([\s\S]*?)\]\s*TJ|T\*/g
      let tok

      while ((tok = tokenRe.exec(block)) !== null) {
        if (tok[0] === 'T*') {
          currentY -= 12
        } else if (tok[1] != null && tok[2] != null) {
          currentX += Number(tok[1])
          currentY += Number(tok[2])
        } else if (tok[7] != null && tok[8] != null) {
          currentX = Number(tok[7])
          currentY = Number(tok[8])
        } else if (tok[9] != null) {
          const text = decodePdfLiteralString(tok[9]).trim()
          if (text) spans.push({ x: currentX, y: currentY, text })
        } else if (tok[10] != null) {
          const text = decodePdfHexString(tok[10], cmap).trim()
          if (text) spans.push({ x: currentX, y: currentY, text })
        } else if (tok[11] != null) {
          const arrInner = tok[11]
          let piece = ''
          const partRe = /\(((?:\\.|[^\\()])*)\)|<([0-9A-Fa-f\s]+)>|(-?\d+(?:\.\d+)?)/g
          let p
          while ((p = partRe.exec(arrInner)) !== null) {
            if (p[1] != null) piece += decodePdfLiteralString(p[1])
            else if (p[2] != null) piece += decodePdfHexString(p[2], cmap)
            else if (p[3] != null && Number(p[3]) < -180) piece += ' '
          }
          if (piece.trim()) spans.push({ x: currentX, y: currentY, text: piece.trim() })
        }
      }
    }

    // Group spans by Y-coordinate (top of page = higher Y, sorted descending)
    // and join spans on the same row sorted left-to-right by X with column gaps.
    spans.sort((a, b) => (Math.abs(b.y - a.y) > 2.5 ? b.y - a.y : a.x - b.x))
    const groupedRows = []
    for (const span of spans) {
      const lastRow = groupedRows[groupedRows.length - 1]
      if (lastRow && Math.abs(lastRow.y - span.y) <= 2.5) {
        lastRow.items.push(span)
      } else {
        groupedRows.push({ y: span.y, items: [span] })
      }
    }
    for (const row of groupedRows) {
      row.items.sort((a, b) => a.x - b.x)
      lines.push(row.items.map((it) => it.text).join('  '))
    }
  }

  return { text: lines.join('\n'), engine: 'builtin-pdf' }
}

function normalizeDateToken(token) {
  if (/^20\d{2}[-/.]\d{2}[-/.]\d{2}$/.test(token)) {
    return token.replace(/[/.]/g, '-')
  }
  const eu = token.match(/^(\d{2})[./-](\d{2})[./-](20\d{2})$/)
  if (eu) return `${eu[3]}-${eu[2]}-${eu[1]}`
  return token
}

/**
 * Parse extracted PDF text into normalized raw table rows matching the
 * same `{ headers, rows }` shape returned by CSV and XLSX parsers.
 */
export function parsePdfBuffer(buffer) {
  const { text, engine } = extractTextFromPdfBuffer(buffer)
  if (!text || !text.trim()) {
    throw new Error(
      'Kunde inte läsa text ur PDF-filen. Om PDF:en är skannad som bild, exportera istället som CSV eller Excel från din körjournal.'
    )
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\u00a0/g, ' ').trimEnd())
    .filter((l) => l.trim().length > 0)

  // Look for a global vehicle registration number in the header lines.
  let detectedRegnr = ''
  for (const line of lines.slice(0, 15)) {
    const m = line.match(REGNR_RE)
    if (m) {
      detectedRegnr = m[1].replace(/\s+/g, '').toUpperCase()
      break
    }
  }

  const rows = []
  const headers = [
    'Datum',
    'Fordon',
    'Från',
    'Till',
    'Mätare start',
    'Mätare slut',
    'Sträcka (km)',
    'Typ',
    'Ärende',
  ]

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    const isoMatch = line.match(ISO_DATE_RE)
    const euMatch = !isoMatch ? line.match(EU_DATE_RE) : null
    const dateMatch = isoMatch || euMatch
    if (!dateMatch) continue

    // Skip report period header lines like "Period: 2026-11-01 - 2026-11-30"
    if (/^(period|rapport|utskriven|skapat|datumintervall)/i.test(line)) continue

    const tripDate = normalizeDateToken(dateMatch[1])

    // Split on 2+ spaces (column-aligned PDF layout) or pipe/tab separators.
    const cols = line
      .split(/\s{2,}|\t|\s*\|\s*/)
      .map((c) => c.trim())
      .filter(Boolean)

    let fromAddr = ''
    let toAddr = ''
    let distKm = ''
    let odoStart = ''
    let odoEnd = ''
    let reason = 'Tjänst'
    let purpose = ''
    let vehicle = detectedRegnr

    // Detect Private vs Work keyword anywhere on the line.
    if (/\b(privat|private)\b/i.test(line)) {
      reason = 'Privat'
    } else if (/\b(tjänst|tjanst|work|business)\b/i.test(line)) {
      reason = 'Tjänst'
    }

    const rowReg = line.match(REGNR_RE)
    if (rowReg) vehicle = rowReg[1].replace(/\s+/g, '').toUpperCase()

    // Check explicit distance with unit (e.g. "49,6 km" or "4,96 mil").
    const distMatch = line.match(DISTANCE_KM_RE)
    if (distMatch) {
      const val = Number(distMatch[1].replace(',', '.'))
      const unit = distMatch[2].toLowerCase()
      distKm = String(unit === 'mil' ? Math.round(val * 100) / 10 : val)
    }

    // Check arrow-separated route ("Stockholm -> Uppsala" or "Stockholm -> Solna").
    const arrowMatch = line.match(/([A-Za-zÅÄÖåäö0-9,.\s]{3,60}?)\s*(?:->|→)\s*([A-Za-zÅÄÖåäö0-9,.\s]{3,60})/)
    if (arrowMatch) {
      fromAddr = arrowMatch[1].replace(ISO_DATE_RE, '').replace(/\d{2}:\d{2}(?::\d{2})?/g, '').trim()
      toAddr = arrowMatch[2].replace(DISTANCE_KM_RE, '').trim()
    }

    // Inspect columnar tokens for odometer numbers, distances, addresses, and purpose.
    const textCols = []
    const odoCandidates = []

    for (const col of cols) {
      if (col.includes(dateMatch[1])) continue
      if (/^\d{2}:\d{2}(?::\d{2})?(?:\s*-\s*\d{2}:\d{2}(?::\d{2})?)?$/.test(col)) continue
      if (/^(privat|private|tjänst|tjanst|work|business)$/i.test(col)) continue
      if (REGNR_RE.test(col) && col.replace(/\s+/g, '').length <= 7) continue

      const kmCol = col.match(/^(\d+(?:[.,]\d+)?)\s*(km|mil)?$/i)
      if (kmCol) {
        const n = Number(kmCol[1].replace(',', '.'))
        if (kmCol[2]) {
          const u = kmCol[2].toLowerCase()
          if (!distKm) distKm = String(u === 'mil' ? Math.round(n * 100) / 10 : n)
        } else if (n >= 1000 && Number.isInteger(Math.round(n))) {
          odoCandidates.push(Math.round(n))
        } else if (n > 0 && n < 2000 && !distKm) {
          distKm = String(n)
        }
        continue
      }

      // Clean out trailing distance from mixed text columns.
      const cleaned = col.replace(DISTANCE_KM_RE, '').trim()
      if (cleaned.length >= 2) textCols.push(cleaned)
    }

    if (odoCandidates.length >= 2) {
      odoStart = String(odoCandidates[0])
      odoEnd = String(odoCandidates[1])
      if (!distKm && odoCandidates[1] > odoCandidates[0]) {
        distKm = String(odoCandidates[1] - odoCandidates[0])
      }
    }

    if (!fromAddr && textCols.length >= 2) {
      fromAddr = textCols[0]
      toAddr = textCols[1]
      if (textCols.length >= 3) purpose = textCols.slice(2).join(', ')
    } else if (!fromAddr && textCols.length === 1) {
      fromAddr = textCols[0]
      toAddr = textCols[0]
    } else if (arrowMatch && textCols.length >= 2) {
      const extra = textCols.find((t) => !t.includes('->') && !t.includes('→'))
      if (extra) purpose = extra
    }

    if (!distKm) continue

    rows.push({
      Datum: tripDate,
      Fordon: vehicle,
      Från: fromAddr || 'Okänd startadress',
      Till: toAddr || 'Okänd destination',
      'Mätare start': odoStart,
      'Mätare slut': odoEnd,
      'Sträcka (km)': distKm,
      Typ: reason,
      Ärende: purpose,
    })
  }

  return {
    headers,
    rows,
    format: 'pdf',
    pdfEngine: engine,
    rawLineCount: lines.length,
  }
}
