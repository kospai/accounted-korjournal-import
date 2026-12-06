/**
 * Zero-dependency CSV / TSV parser tailored for Swedish and international
 * mileage log exports (WorkMirror, Lexus Link+, Toyota MyT, ABAX, Triplog, Volvo).
 *
 * Handles UTF-8 BOM, auto-detected delimiters (comma, semicolon, tab),
 * RFC 4180 quoted fields, embedded newlines, and leading metadata rows
 * before the actual header row.
 */

const HEADER_HINT_RE =
  /\b(date|datum|start\s*time|starttid|from|från|to|till|address|adress|distance|sträcka|distans|km|mil|mileage|mätar|vehicle|fordon|regnr|driver|förare|reason|typ|kategori)\b/i

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Detect whether the file uses comma, semicolon, or tab as delimiter by
 * inspecting the first non-empty lines outside double quotes.
 */
export function detectDelimiter(text) {
  const sampleLines = stripBom(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 12)

  const candidates = [',', ';', '\t']
  let best = ','
  let bestScore = -1

  for (const delim of candidates) {
    const counts = sampleLines.map((line) => countOutsideQuotes(line, delim))
    const nonZero = counts.filter((c) => c > 0)
    if (nonZero.length === 0) continue

    // Reward high consistency across rows and having at least 2 delimiters.
    const mode = mostCommon(nonZero)
    const consistent = nonZero.filter((c) => c === mode).length
    const score = consistent * 10 + Math.min(mode, 20)
    if (score > bestScore) {
      bestScore = score
      best = delim
    }
  }
  return best
}

function countOutsideQuotes(line, delim) {
  let inQuotes = false
  let count = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        i++
      } else {
        inQuotes = !inQuotes
      }
    } else if (!inQuotes && ch === delim) {
      count++
    }
  }
  return count
}

function mostCommon(nums) {
  const freq = new Map()
  let best = nums[0]
  let bestCount = 0
  for (const n of nums) {
    const c = (freq.get(n) || 0) + 1
    freq.set(n, c)
    if (c > bestCount) {
      bestCount = c
      best = n
    }
  }
  return best
}

/**
 * Parse raw CSV/TSV text into a 2D array of string cells.
 */
export function parseCsvMatrix(rawText, delimiterOverride) {
  const text = stripBom(String(rawText || ''))
  if (!text.trim()) return []

  const delim = delimiterOverride || detectDelimiter(text)
  const rows = []
  let row = []
  let cell = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cell += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
    } else if (ch === delim) {
      row.push(cell.trim())
      cell = ''
    } else if (ch === '\r' && next === '\n') {
      row.push(cell.trim())
      if (row.some((c) => c !== '')) rows.push(row)
      row = []
      cell = ''
      i++
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell.trim())
      if (row.some((c) => c !== '')) rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }

  row.push(cell.trim())
  if (row.some((c) => c !== '')) rows.push(row)
  return rows
}

/**
 * Find the likely header row in a 2D table (some exports like ABAX or Lexus
 * include 1-5 title/summary rows before the actual column headers).
 */
export function extractTableFromMatrix(matrix) {
  if (!matrix || matrix.length === 0) {
    return { headers: [], rows: [] }
  }

  let headerIdx = 0
  let bestScore = -1
  const scanLimit = Math.min(matrix.length, 15)

  for (let i = 0; i < scanLimit; i++) {
    const row = matrix[i]
    const nonEmpty = row.filter((c) => String(c || '').trim() !== '')
    if (nonEmpty.length < 3) continue
    const matches = nonEmpty.filter((c) => HEADER_HINT_RE.test(String(c))).length
    const score = matches * 10 + nonEmpty.length
    if (score > bestScore) {
      bestScore = score
      headerIdx = i
    }
  }

  const rawHeaders = matrix[headerIdx].map((h, idx) => {
    const cleaned = String(h || '').trim()
    return cleaned || `Kolumn_${idx + 1}`
  })

  // Deduplicate identical header names if any exist.
  const seen = new Map()
  const headers = rawHeaders.map((h) => {
    const count = seen.get(h) || 0
    seen.set(h, count + 1)
    return count === 0 ? h : `${h} (${count + 1})`
  })

  const rows = []
  for (let r = headerIdx + 1; r < matrix.length; r++) {
    const cells = matrix[r]
    if (!cells || !cells.some((c) => String(c || '').trim() !== '')) continue
    const obj = {}
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = cells[c] != null ? String(cells[c]).trim() : ''
    }
    rows.push(obj)
  }

  return { headers, rows }
}

/**
 * Parse a CSV/TSV buffer (UTF-8 with automatic Latin-1 fallback for older
 * Swedish exports with åäö encoded in Windows-1252/ISO-8859-1).
 */
export function parseCsvBuffer(buffer) {
  let text = buffer.toString('utf8')
  // If UTF-8 decoding produced replacement characters, retry as latin1.
  if (text.includes('\uFFFD')) {
    text = buffer.toString('latin1')
  }
  const delimiter = detectDelimiter(text)
  const matrix = parseCsvMatrix(text, delimiter)
  const { headers, rows } = extractTableFromMatrix(matrix)
  return { headers, rows, delimiter, format: 'csv' }
}
