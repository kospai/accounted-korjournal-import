/**
 * Zero-dependency Skatteverket-compliant körjournal PDF generator.
 *
 * Accounted's document upload tool accepts PDF/image files (not raw CSV/XLSX).
 * When a user imports from CSV or Excel and chooses to attach underlag to the
 * milersättning verifikat, we generate a clean, audit-ready A4 PDF summary of
 * every imported business trip so 7-year BFL retention is complete.
 */

const VEHICLE_LABELS = {
  own_car: 'Egen bil (25 kr/mil)',
  company_car_fossil: 'Formansbil bensin/diesel (12 kr/mil)',
  company_car_electric: 'Formansbil el (9,50 kr/mil)',
}

/**
 * Encode Swedish Latin-1 characters as WinAnsi octal escapes inside a PDF
 * literal string so Helvetica displays åäöÅÄÖ cleanly in every PDF viewer.
 */
function pdfStr(value) {
  const str = String(value ?? '')
  let out = '('
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code === 0x28 || code === 0x29 || code === 0x5c) {
      out += '\\' + str[i]
    } else if (code >= 0x20 && code <= 0x7e) {
      out += str[i]
    } else if (code >= 0xa0 && code <= 0xff) {
      out += '\\' + code.toString(8).padStart(3, '0')
    } else if (code === 0x2192) {
      out += '->'
    } else {
      out += ' '
    }
  }
  return out + ')'
}

function truncate(str, max) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim()
  return s.length <= max ? s : s.slice(0, max - 2) + '..'
}

/**
 * Generate a multi-page A4 PDF Buffer listing all business trips and totals.
 */
export function generateKorjournalPdf({
  companyName = '',
  driverName = '',
  periodFrom = '',
  periodTo = '',
  vehicleType = 'own_car',
  vehicleRegistration = '',
  sourceFileName = '',
  trips = [],
  totalKm = 0,
  totalMil = 0,
  totalAmount = 0,
}) {
  const rowsPerPage = 34
  const pages = []
  for (let i = 0; i < Math.max(1, trips.length); i += rowsPerPage) {
    pages.push(trips.slice(i, i + rowsPerPage))
  }

  const objects = []
  const addObj = (body) => {
    objects.push(body)
    return objects.length
  }

  // Reserve 1 = Catalog, 2 = Pages, 3 = Helvetica, 4 = Helvetica-Bold
  const catalogId = addObj('')
  const pagesId = addObj('')
  const fontRegularId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
  const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')

  const pageIds = []

  pages.forEach((pageTrips, pageIndex) => {
    const cmds = []
    const text = (x, y, size, font, str) => {
      cmds.push(`BT /${font} ${size} Tf 1 0 0 1 ${x} ${y} Tm ${pdfStr(str)} Tj ET`)
    }
    const line = (x1, y1, x2, y2, w = 0.5) => {
      cmds.push(`${w} w 0.82 0.80 0.77 RG ${x1} ${y1} m ${x2} ${y2} l S 0 0 0 RG`)
    }

    // Header
    text(40, 800, 15, 'F2', 'Körjournal - Underlag för milersättning')
    text(40, 782, 9, 'F1', `Period: ${periodFrom} till ${periodTo}   |   Sida ${pageIndex + 1} av ${pages.length}`)

    const metaParts = []
    if (companyName) metaParts.push(`Företag: ${companyName}`)
    if (driverName) metaParts.push(`Förare: ${driverName}`)
    if (vehicleRegistration) metaParts.push(`Regnr: ${vehicleRegistration}`)
    metaParts.push(`Fordon: ${VEHICLE_LABELS[vehicleType] || vehicleType}`)
    text(40, 767, 8.5, 'F1', metaParts.join('   |   '))

    if (sourceFileName) {
      text(40, 754, 8, 'F1', `Källa: ${truncate(sourceFileName, 90)}   |   Skapad via Accounted Körjournal-importör`)
    }

    line(40, 744, 555, 744, 0.8)

    // Table header
    const headerY = 730
    text(40, headerY, 8, 'F2', 'Datum')
    text(94, headerY, 8, 'F2', 'Från -> Till')
    text(300, headerY, 8, 'F2', 'Ärende / Besökt')
    text(438, headerY, 8, 'F2', 'Mätare (km)')
    text(518, headerY, 8, 'F2', 'Km')
    line(40, headerY - 5, 555, headerY - 5, 0.5)

    let y = headerY - 19
    for (const trip of pageTrips) {
      const route = `${truncate(trip.from_location, 22)} -> ${truncate(trip.to_location, 22)}`
      const purposeText = trip.visited
        ? `${truncate(trip.purpose, 18)} (${truncate(trip.visited, 14)})`
        : truncate(trip.purpose, 32)
      const odo =
        trip.odometer_start != null && trip.odometer_end != null
          ? `${trip.odometer_start}-${trip.odometer_end}`
          : '-'

      text(40, y, 7.8, 'F1', trip.trip_date || '')
      text(94, y, 7.8, 'F1', route)
      text(300, y, 7.8, 'F1', purposeText)
      text(438, y, 7.8, 'F1', odo)
      text(518, y, 7.8, 'F1', Number(trip.distance_km || 0).toFixed(1).replace('.', ','))

      line(40, y - 4, 555, y - 4, 0.25)
      y -= 18
    }

    // Summary footer on last page
    if (pageIndex === pages.length - 1) {
      const sumY = Math.max(55, y - 14)
      line(40, sumY + 14, 555, sumY + 14, 0.8)
      text(
        40,
        sumY,
        9.5,
        'F2',
        `Totalt: ${trips.length} tjänsteresor   |   ${Number(totalKm).toFixed(1).replace('.', ',')} km (${Number(totalMil).toFixed(2).replace('.', ',')} mil)   |   Skattefri milersättning: ${Number(totalAmount).toFixed(2).replace('.', ',')} kr`
      )
      text(
        40,
        sumY - 14,
        7.5,
        'F1',
        'Underlag enligt Bokföringslagen (BFL 7 kap, 7 års arkivering) och Skatteverkets krav på körjournal.'
      )
    }

    const streamStr = cmds.join('\n')
    const streamId = addObj(`<< /Length ${Buffer.byteLength(streamStr, 'latin1')} >>\nstream\n${streamStr}\nendstream`)
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${streamId} 0 R >>`
    )
    pageIds.push(pageId)
  })

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`

  const chunks = ['%PDF-1.4\n']
  const offsets = [0]
  let offset = Buffer.byteLength(chunks[0], 'latin1')

  for (let i = 0; i < objects.length; i++) {
    offsets.push(offset)
    const entry = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
    chunks.push(entry)
    offset += Buffer.byteLength(entry, 'latin1')
  }

  const xrefOffset = offset
  chunks.push(`xref\n0 ${objects.length + 1}\n`)
  chunks.push('0000000000 65535 f \n')
  for (let i = 1; i < offsets.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`)
  }
  chunks.push(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  )

  return Buffer.from(chunks.join(''), 'latin1')
}
