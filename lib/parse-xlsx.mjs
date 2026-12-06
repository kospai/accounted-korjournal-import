/**
 * Zero-dependency .xlsx (Office Open XML) workbook parser using Node's
 * built-in node:zlib. Extracts sheets directly from ZIP entries, resolves
 * shared strings, inline strings, numeric cells, and Excel serial dates.
 */

import { inflateRawSync } from 'node:zlib'
import { extractTableFromMatrix } from './parse-csv.mjs'

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_DIR_SIGNATURE = 0x02014b50
const LOCAL_FILE_SIGNATURE = 0x04034b50

// Standard built-in Excel date/time number format IDs.
const BUILTIN_DATE_NUM_FMT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57,
])

/**
 * Extract all entries from a ZIP buffer into a Map<filename, Buffer>.
 */
export function unzipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Ogiltig Excel-fil (.xlsx): filen är för kort eller skadad')
  }

  // Locate End of Central Directory (EOCD) scanning backwards.
  const minOffset = Math.max(0, buf.length - 65557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Ogiltig Excel-fil (.xlsx): saknar ZIP-katalog')
  }

  const centralDirSize = buf.readUInt32LE(eocdOffset + 12)
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16)
  const entries = new Map()

  let cursor = centralDirOffset
  const end = centralDirOffset + centralDirSize

  while (cursor < end && cursor + 46 <= buf.length) {
    if (buf.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) break

    const compressionMethod = buf.readUInt16LE(cursor + 10)
    const compressedSize = buf.readUInt32LE(cursor + 20)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const localHeaderOffset = buf.readUInt32LE(cursor + 42)
    const fileName = buf.toString('utf8', cursor + 46, cursor + 46 + nameLen)

    cursor += 46 + nameLen + extraLen + commentLen

    if (fileName.endsWith('/')) continue
    if (localHeaderOffset + 30 > buf.length) continue
    if (buf.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_SIGNATURE) continue

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const slice = buf.subarray(dataStart, dataStart + compressedSize)

    if (compressionMethod === 0) {
      entries.set(fileName, Buffer.from(slice))
    } else if (compressionMethod === 8) {
      entries.set(fileName, inflateRawSync(slice))
    }
  }

  return entries
}

function decodeXmlEntities(str) {
  return String(str)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function parseSharedStrings(xml) {
  if (!xml) return []
  const strings = []
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g
  let match
  while ((match = siRe.exec(xml)) !== null) {
    const inner = match[1]
    const parts = []
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
    let tMatch
    while ((tMatch = tRe.exec(inner)) !== null) {
      parts.push(decodeXmlEntities(tMatch[1]))
    }
    strings.push(parts.join(''))
  }
  return strings
}

/**
 * Parse xl/styles.xml to discover which cell style indices (xf) represent dates.
 */
function parseDateStyleIndices(stylesXml) {
  const dateStyleIndices = new Set()
  if (!stylesXml) return dateStyleIndices

  const customDateFmtIds = new Set()
  const numFmtRe = /<numFmt\b([^>]*)\/?>/g
  let m
  while ((m = numFmtRe.exec(stylesXml)) !== null) {
    const attrs = m[1]
    const idMatch = attrs.match(/\bnumFmtId="(\d+)"/)
    const codeMatch = attrs.match(/\bformatCode="([^"]+)"/)
    if (!idMatch || !codeMatch) continue
    const fmtId = Number(idMatch[1])
    // Strip quoted literals and color tokens before inspecting date tokens.
    const cleanCode = decodeXmlEntities(codeMatch[1])
      .replace(/"[^"]*"/g, '')
      .replace(/\[[^\]]*\]/g, '')
    if (/[ymdhs]/i.test(cleanCode) && !/[#0]\.?0*%/.test(cleanCode)) {
      customDateFmtIds.add(fmtId)
    }
  }

  const cellXfsMatch = stylesXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/)
  if (!cellXfsMatch) return dateStyleIndices

  const xfRe = /<xf\b([^>]*)(?:\/>|>[\s\S]*?<\/xf>)/g
  let idx = 0
  while ((m = xfRe.exec(cellXfsMatch[1])) !== null) {
    const numFmtIdMatch = m[1].match(/\bnumFmtId="(\d+)"/)
    if (numFmtIdMatch) {
      const id = Number(numFmtIdMatch[1])
      if (BUILTIN_DATE_NUM_FMT_IDS.has(id) || customDateFmtIds.has(id)) {
        dateStyleIndices.add(idx)
      }
    }
    idx++
  }

  return dateStyleIndices
}

/**
 * Convert an Excel 1900-system serial date number into YYYY-MM-DD (or
 * YYYY-MM-DD HH:MM:SS if fractional time is present).
 */
export function excelSerialToIso(serial) {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) return String(serial)
  // Excel's 1900 leap-year bug shifts serials >= 60 by 1 day relative to 1899-12-31.
  const utcDays = Math.floor(serial) - 25569
  const fracDay = serial - Math.floor(serial)
  const totalSeconds = Math.round(fracDay * 86400)
  const ms = utcDays * 86400 * 1000 + totalSeconds * 1000
  const date = new Date(ms)
  const y = date.getUTCFullYear()
  const mo = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  if (totalSeconds === 0) return `${y}-${mo}-${d}`
  const hh = String(date.getUTCHours()).padStart(2, '0')
  const mm = String(date.getUTCMinutes()).padStart(2, '0')
  const ss = String(date.getUTCSeconds()).padStart(2, '0')
  return `${y}-${mo}-${d} ${hh}:${mm}:${ss}`
}

function colLettersToIndex(letters) {
  let index = 0
  for (let i = 0; i < letters.length; i++) {
    index = index * 26 + (letters.charCodeAt(i) - 64)
  }
  return index - 1
}

function parseSheetXml(sheetXml, sharedStrings, dateStyleIndices) {
  const matrix = []
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g
  let rowMatch

  while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
    const rowBody = rowMatch[1]
    const cells = []
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g
    let cellMatch
    let fallbackCol = 0

    while ((cellMatch = cellRe.exec(rowBody)) !== null) {
      const attrs = cellMatch[1]
      const body = cellMatch[2] || ''
      const refMatch = attrs.match(/\br="([A-Z]+)\d+"/)
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : fallbackCol
      fallbackCol = colIdx + 1

      const typeMatch = attrs.match(/\bt="([^"]+)"/)
      const styleMatch = attrs.match(/\bs="(\d+)"/)
      const cellType = typeMatch ? typeMatch[1] : 'n'
      const styleIdx = styleMatch ? Number(styleMatch[1]) : -1

      let value = ''
      if (cellType === 'inlineStr') {
        const parts = []
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
        let tm
        while ((tm = tRe.exec(body)) !== null) {
          parts.push(decodeXmlEntities(tm[1]))
        }
        value = parts.join('')
      } else {
        const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/)
        const raw = vMatch ? decodeXmlEntities(vMatch[1]) : ''
        if (cellType === 's') {
          const sIdx = Number(raw)
          value = sharedStrings[sIdx] ?? ''
        } else if (cellType === 'b') {
          value = raw === '1' ? 'true' : 'false'
        } else if (cellType === 'str' || cellType === 'e') {
          value = raw
        } else if (raw !== '' && styleIdx >= 0 && dateStyleIndices.has(styleIdx)) {
          const num = Number(raw)
          // Serial dates for years 1990-2100 sit roughly between 32874 and 73050.
          value = Number.isFinite(num) && num >= 20000 && num <= 80000 ? excelSerialToIso(num) : raw
        } else {
          value = raw
        }
      }

      while (cells.length <= colIdx) cells.push('')
      cells[colIdx] = String(value).trim()
    }

    if (cells.some((c) => c !== '')) {
      matrix.push(cells)
    }
  }

  return matrix
}

/**
 * Resolve the primary worksheet XML path from xl/workbook.xml + rels,
 * falling back to xl/worksheets/sheet1.xml.
 */
function findFirstSheetPath(entries) {
  const candidates = [...entries.keys()].filter((k) =>
    /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)
  )
  candidates.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

  if (entries.has('xl/worksheets/sheet1.xml')) {
    return 'xl/worksheets/sheet1.xml'
  }
  return candidates[0] || null
}

/**
 * Parse an .xlsx file Buffer into { headers, rows, sheetName, format: 'xlsx' }.
 */
export function parseXlsxBuffer(buffer) {
  const entries = unzipEntries(buffer)
  const sharedStringsXml = entries.get('xl/sharedStrings.xml')?.toString('utf8') || ''
  const stylesXml = entries.get('xl/styles.xml')?.toString('utf8') || ''
  const sheetPath = findFirstSheetPath(entries)

  if (!sheetPath || !entries.has(sheetPath)) {
    throw new Error('Hittade inget kalkylblad i Excel-filen (.xlsx)')
  }

  const sharedStrings = parseSharedStrings(sharedStringsXml)
  const dateStyleIndices = parseDateStyleIndices(stylesXml)
  const sheetXml = entries.get(sheetPath).toString('utf8')
  const matrix = parseSheetXml(sheetXml, sharedStrings, dateStyleIndices)
  const { headers, rows } = extractTableFromMatrix(matrix)

  return { headers, rows, sheetName: sheetPath, format: 'xlsx' }
}
