/**
 * Provider detection, trip normalization, Skatteverket compliance validation,
 * odometer continuity checks, postal-code destination clustering, and exact
 * Swedish tax-free schablon calculations (matching Accounted's mileage-service).
 */

export const SCHABLON_RATES = {
  own_car: 25,
  company_car_fossil: 12,
  company_car_electric: 9.5,
}

export function roundOre(n) {
  return Math.round(Number(n) * 100) / 100
}

export function roundKm1(n) {
  return Math.round(Number(n) * 10) / 10
}

const COLUMN_SYNONYMS = {
  trip_date: [
    'start time',
    'starttid',
    'datum',
    'date',
    'trip date',
    'resedatum',
    'start date',
    'avgång',
    'started at',
  ],
  from_location: [
    'from address',
    'från adress',
    'från',
    'from',
    'start address',
    'startadress',
    'startplats',
    'origin',
    'departure',
  ],
  to_location: [
    'to address',
    'till adress',
    'till',
    'to',
    'end address',
    'slutadress',
    'destination',
    'arrival',
  ],
  distance_km: [
    'distance (km)',
    'distance',
    'sträcka (km)',
    'sträcka',
    'distans',
    'km',
    'körsträcka',
    'sträcka (mil)',
    'distance (mil)',
    'mil',
  ],
  odometer_start: [
    'start mileage',
    'mätare start',
    'mätarställning start',
    'start odometer',
    'odometer start',
    'startmätare',
    'ingående mätarställning',
  ],
  odometer_end: [
    'end mileage',
    'mätare slut',
    'mätarställning slut',
    'end odometer',
    'odometer end',
    'slutmätare',
    'utgående mätarställning',
  ],
  vehicle_registration: [
    'vehicle',
    'regnr',
    'reg.nr',
    'registreringsnummer',
    'registration',
    'license plate',
    'fordon',
    'bil',
  ],
  driver: ['driver', 'förare', 'employee', 'anställd', 'user', 'användare'],
  reason: ['reason', 'typ', 'kategori', 'category', 'trip type', 'resetyp', 'classification'],
  purpose: ['comment', 'ärende', 'purpose', 'syfte', 'description', 'beskrivning', 'notes', 'anteckning', 'kommentar'],
  visited: ['destination site', 'besökt', 'visited', 'kund', 'customer', 'plats', 'project', 'projekt'],
  external_id: ['id', 'trip id', 'resa-id', 'external id', 'ext id'],
}

/**
 * Identify the likely source system from headers and build a default column map.
 */
export function detectProviderAndColumns(headers) {
  const lower = headers.map((h) => h.toLowerCase().trim())
  const has = (name) => lower.includes(name.toLowerCase())

  let provider = 'Generisk körjournal'
  if (has('start mileage') && has('end mileage') && has('destination site') && has('reason')) {
    provider = 'WorkMirror'
  } else if (lower.some((h) => h.includes('lexus') || h.includes('toyota')) || (has('trip type') && has('distance (km)'))) {
    provider = 'Lexus Link+ / Toyota MyT'
  } else if (has('trip id') && (has('driver') || has('förare')) && has('odometer start')) {
    provider = 'ABAX / Triplog'
  } else if (lower.some((h) => h.includes('volvo')) || (has('started at') && has('ended at'))) {
    provider = 'Volvo Cars'
  }

  const mapping = {}
  for (const [field, synonyms] of Object.entries(COLUMN_SYNONYMS)) {
    let matchedHeader = ''
    for (const syn of synonyms) {
      const exactIdx = lower.indexOf(syn)
      if (exactIdx !== -1) {
        matchedHeader = headers[exactIdx]
        break
      }
    }
    if (!matchedHeader) {
      for (const syn of synonyms) {
        const partialIdx = lower.findIndex((h) => h.includes(syn))
        if (partialIdx !== -1) {
          matchedHeader = headers[partialIdx]
          break
        }
      }
    }
    mapping[field] = matchedHeader
  }

  return { provider, mapping }
}

function parseNumber(val) {
  if (val == null || val === '') return null
  const cleaned = String(val)
    .replace(/\u00a0/g, '')
    .replace(/\s+/g, '')
    .replace(/km$|mil$/i, '')
    .replace(',', '.')
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

function parseIsoDate(val) {
  const s = String(val || '').trim()
  if (!s) return null

  // YYYY-MM-DD (with optional timestamp)
  const iso = s.match(/^(\d{4})[-/.](\d{2})[-/.](\d{2})/)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`

  // DD/MM/YYYY or DD.MM.YYYY or DD-MM-YYYY
  const eu = s.match(/^(\d{2})[./-](\d{2})[./-](\d{4})/)
  if (eu) return `${eu[3]}-${eu[2]}-${eu[1]}`

  return null
}

function parseTimestampMs(val) {
  const s = String(val || '').trim()
  const iso = s.match(/^(\d{4})[-/.](\d{2})[-/.](\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/)
  if (!iso) return 0
  return Date.UTC(
    Number(iso[1]),
    Number(iso[2]) - 1,
    Number(iso[3]),
    Number(iso[4] || 0),
    Number(iso[5] || 0),
    Number(iso[6] || 0)
  )
}

function classifyBusiness(reasonVal) {
  const r = String(reasonVal || '').trim().toLowerCase()
  if (!r) return true
  if (/(privat|private|personal|hem|commute|pendling|fritid)/.test(r)) return false
  if (/(work|tjänst|tjanst|business|företag|kund|jobb|arbete)/.test(r)) return true
  return true
}

/**
 * Derive a clean destination cluster key so GPS jitter across nearby streets
 * in the same postal area (e.g. 3 streets all in "75320 Uppsala") groups
 * into a single one-click purpose-fill cluster.
 */
export function buildDestinationCluster(address) {
  const raw = String(address || '').trim()
  if (!raw) return { key: 'okand', label: 'Okänd destination' }

  // Swedish postal code + locality: "75320 Uppsala" or "753 20 Uppsala"
  const sePost = raw.match(/\b(\d{3}\s?\d{2})\s+([A-Za-zÅÄÖåäö-]+(?:\s+[A-Za-zÅÄÖåäö-]+)?)/)
  if (sePost) {
    const zip = sePost[1].replace(/\s+/g, '')
    const city = sePost[2].replace(/,\s*(Sverige|Sweden)$/i, '').trim()
    return {
      key: `${zip} ${city}`.toLowerCase(),
      label: `${zip} ${city}`,
    }
  }

  // Fallback: first meaningful segment without country suffix.
  const clean = raw
    .replace(/,\s*(Sverige|Sweden)$/i, '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  const label = clean.length >= 2 ? clean[clean.length - 1] : clean[0] || raw
  return {
    key: label.toLowerCase(),
    label,
  }
}

/**
 * Clean a Swedish address string slightly for display while keeping it
 * faithful to the GPS record (removes redundant ", Sverige" / ", Sweden").
 */
function cleanAddress(addr) {
  return String(addr || '')
    .trim()
    .replace(/,\s*(Sverige|Sweden)$/i, '')
    .slice(0, 200)
}

/**
 * Normalize raw parsed rows into Accounted-compatible trips, compute odometer
 * continuity warnings, and build destination clusters for fast batch editing.
 */
export function normalizeTrips({ headers, rows, mappingOverride, providerOverride }) {
  const detected = detectProviderAndColumns(headers)
  const provider = providerOverride || detected.provider
  const mapping = { ...detected.mapping, ...(mappingOverride || {}) }

  const distHeader = (mapping.distance_km || '').toLowerCase()
  const distanceIsMil = /\bmil\b/.test(distHeader) && !/\bkm\b/.test(distHeader)

  const trips = []

  rows.forEach((row, idx) => {
    const rawDate = mapping.trip_date ? row[mapping.trip_date] : ''
    const tripDate = parseIsoDate(rawDate)
    if (!tripDate) return

    const fromRaw = mapping.from_location ? row[mapping.from_location] : ''
    const toRaw = mapping.to_location ? row[mapping.to_location] : ''
    const fromLocation = cleanAddress(fromRaw)
    const toLocation = cleanAddress(toRaw)

    const rawOdoStart = mapping.odometer_start ? parseNumber(row[mapping.odometer_start]) : null
    const rawOdoEnd = mapping.odometer_end ? parseNumber(row[mapping.odometer_end]) : null
    let odoStart = rawOdoStart != null ? Math.round(rawOdoStart) : null
    let odoEnd = rawOdoEnd != null ? Math.round(rawOdoEnd) : null

    let rawDist = mapping.distance_km ? parseNumber(row[mapping.distance_km]) : null
    if (rawDist != null && distanceIsMil) {
      rawDist = rawDist * 10
    }
    if ((rawDist == null || rawDist <= 0) && rawOdoStart != null && rawOdoEnd != null && rawOdoEnd > rawOdoStart) {
      rawDist = rawOdoEnd - rawOdoStart
    }
    if (rawDist == null || rawDist <= 0) return

    const distanceKm = roundKm1(rawDist)
    if (distanceKm <= 0) return

    // Accounted enforces odometer_end > odometer_start when both are supplied.
    // On very short trips (< 0.5 km) integer rounding can yield start === end;
    // omit odometer on that row rather than failing schema validation.
    if (odoStart != null && odoEnd != null && odoEnd <= odoStart) {
      if (rawOdoEnd != null && rawOdoStart != null && rawOdoEnd > rawOdoStart) {
        odoEnd = odoStart + 1
      } else {
        odoStart = null
        odoEnd = null
      }
    }

    const reasonRaw = mapping.reason ? row[mapping.reason] : ''
    const isBusiness = classifyBusiness(reasonRaw)
    const regnr = mapping.vehicle_registration
      ? String(row[mapping.vehicle_registration] || '')
          .trim()
          .toUpperCase()
          .slice(0, 20)
      : ''
    const driver = mapping.driver ? String(row[mapping.driver] || '').trim() : ''
    const purpose = mapping.purpose ? String(row[mapping.purpose] || '').trim().slice(0, 500) : ''
    const visited = mapping.visited ? String(row[mapping.visited] || '').trim().slice(0, 200) : ''
    const externalId = mapping.external_id ? String(row[mapping.external_id] || '').trim() : ''

    const cluster = buildDestinationCluster(toRaw || toLocation)
    const fromCluster = buildDestinationCluster(fromRaw || fromLocation)

    trips.push({
      local_id: `trip_${idx + 1}`,
      external_id: externalId,
      sort_ts: parseTimestampMs(rawDate) || idx,
      trip_date: tripDate,
      start_time_raw: String(rawDate || ''),
      from_location: fromLocation || 'Okänd start',
      to_location: toLocation || 'Okänd destination',
      distance_km: distanceKm,
      odometer_start: odoStart,
      odometer_end: odoEnd,
      raw_odo_start: rawOdoStart,
      raw_odo_end: rawOdoEnd,
      vehicle_registration: regnr,
      driver,
      reason_raw: reasonRaw || (isBusiness ? 'Tjänst' : 'Privat'),
      is_business: isBusiness,
      selected: isBusiness,
      purpose,
      visited,
      is_round_trip: false,
      notes: externalId ? `${provider} #${externalId}` : '',
      cluster_key: cluster.key,
      cluster_label: cluster.label,
      from_cluster_key: fromCluster.key,
      from_cluster_label: fromCluster.label,
      warnings: [],
      is_duplicate: false,
    })
  })

  // Sort chronologically (oldest first) for clean odometer continuity checks.
  trips.sort((a, b) => a.sort_ts - b.sort_ts)

  // Check odometer continuity across all trips of the same vehicle.
  const lastByVehicle = new Map()
  for (const trip of trips) {
    if (trip.raw_odo_start == null || trip.raw_odo_end == null) continue
    const vKey = trip.vehicle_registration || 'default'
    const prev = lastByVehicle.get(vKey)
    if (prev) {
      const gap = roundKm1(trip.raw_odo_start - prev.raw_odo_end)
      if (gap < -2) {
        trip.warnings.push({
          code: 'ODOMETER_ROLLBACK',
          message: `Mätarställning hoppar bakåt ${Math.abs(gap)} km jämfört med föregående resa (${Math.round(prev.raw_odo_end)} -> ${Math.round(trip.raw_odo_start)} km). Kontrollera GPS-loggen.`,
        })
      } else if (gap > 5) {
        trip.warnings.push({
          code: 'ODOMETER_GAP',
          message: `Mätarglapp på +${gap} km sedan föregående resa (${Math.round(prev.raw_odo_end)} -> ${Math.round(trip.raw_odo_start)} km).`,
        })
      }
    }
    lastByVehicle.set(vKey, trip)
  }

  // Identify likely "home base" (the cluster that appears most frequently as
  // start OR end across private trips, or overall if the file only has
  // business trips) so outbound AND return legs of a work trip cluster under
  // the remote work destination!
  const homeFreq = new Map()
  const privateTrips = trips.filter((t) => !t.is_business)
  const homeSource = privateTrips.length > 0 ? privateTrips : trips
  for (const trip of homeSource) {
    if (trip.from_cluster_key) {
      homeFreq.set(trip.from_cluster_key, (homeFreq.get(trip.from_cluster_key) || 0) + 1)
    }
    if (trip.cluster_key) {
      homeFreq.set(trip.cluster_key, (homeFreq.get(trip.cluster_key) || 0) + 1)
    }
  }
  let homeClusterKey = ''
  let homeMax = 0
  for (const [k, count] of homeFreq) {
    if (count > homeMax) {
      homeMax = count
      homeClusterKey = k
    }
  }

  // Assign a smart "work_group_key" to each trip: if the trip returns home,
  // group it under its departure (customer) site so both outbound and return
  // legs to e.g. 75320 Uppsala get filled together in one click!
  const clusterMap = new Map()
  for (const trip of trips) {
    const isReturnHome = homeClusterKey && trip.cluster_key === homeClusterKey && trip.from_cluster_key !== homeClusterKey
    const groupKey = isReturnHome ? trip.from_cluster_key : trip.cluster_key
    const groupLabel = isReturnHome ? trip.from_cluster_label : trip.cluster_label
    trip.work_group_key = groupKey
    trip.work_group_label = groupLabel

    if (!trip.is_business) continue
    const existing = clusterMap.get(groupKey) || {
      key: groupKey,
      label: groupLabel,
      trip_count: 0,
      total_km: 0,
      sample_addresses: new Set(),
    }
    existing.trip_count += 1
    existing.total_km = roundKm1(existing.total_km + trip.distance_km)
    existing.sample_addresses.add(isReturnHome ? trip.from_location : trip.to_location)
    clusterMap.set(groupKey, existing)
  }

  const clusters = [...clusterMap.values()]
    .map((c) => ({
      key: c.key,
      label: c.label,
      trip_count: c.trip_count,
      total_km: c.total_km,
      sample_addresses: [...c.sample_addresses].slice(0, 3),
    }))
    .sort((a, b) => b.trip_count - a.trip_count)

  // Extract metadata summary
  const vehicles = [...new Set(trips.map((t) => t.vehicle_registration).filter(Boolean))]
  const drivers = [...new Set(trips.map((t) => t.driver).filter(Boolean))]
  const dates = trips.map((t) => t.trip_date).sort()

  return {
    provider,
    mapping,
    headers,
    trips,
    clusters,
    meta: {
      total_rows: trips.length,
      business_rows: trips.filter((t) => t.is_business).length,
      private_rows: trips.filter((t) => !t.is_business).length,
      date_from: dates[0] || null,
      date_to: dates[dates.length - 1] || null,
      vehicles,
      drivers,
      home_cluster_key: homeClusterKey || null,
    },
  }
}

/**
 * Compute exact milersättning summary matching Accounted's summarizeTrips()
 * (round2(totalKm / 10) * ratePerMil).
 */
export function summarizeSelection(trips, vehicleType = 'own_car') {
  const active = trips.filter((t) => t.selected && !t.is_duplicate)
  const totalKm = roundOre(active.reduce((sum, t) => sum + Number(t.distance_km || 0), 0))
  const totalMil = roundOre(totalKm / 10)
  const rate = SCHABLON_RATES[vehicleType] ?? SCHABLON_RATES.own_car
  const totalAmount = roundOre(totalMil * rate)

  const missingPurposeCount = active.filter((t) => !String(t.purpose || '').trim()).length
  const warningCount = active.filter((t) => Array.isArray(t.warnings) && t.warnings.length > 0).length
  const duplicateCount = trips.filter((t) => t.is_duplicate).length

  return {
    trip_count: active.length,
    total_km: totalKm,
    total_mil: totalMil,
    rate_per_mil: rate,
    total_amount: totalAmount,
    missing_purpose_count: missingPurposeCount,
    warning_count: warningCount,
    duplicate_count: duplicateCount,
  }
}

/**
 * Mark trips that already exist in Accounted (by embedded Import-ID in notes OR
 * matching trip_date + rounded distance_km + similar from/to locations).
 */
export function markDuplicates(localTrips, existingAccountedTrips) {
  const existingIds = new Set()
  const existingSignatures = new Set()

  for (const row of existingAccountedTrips || []) {
    const idMatch = String(row.notes || '').match(/#(\w+)/)
    if (idMatch) existingIds.add(idMatch[1])
    const sig = `${row.trip_date}|${roundKm1(row.distance_km)}|${String(row.from_location || '').trim().toLowerCase().slice(0, 20)}`
    existingSignatures.add(sig)
  }

  return localTrips.map((trip) => {
    const byId = trip.external_id && existingIds.has(trip.external_id)
    const sig = `${trip.trip_date}|${roundKm1(trip.distance_km)}|${String(trip.from_location || '').trim().toLowerCase().slice(0, 20)}`
    const isDup = Boolean(byId || existingSignatures.has(sig))
    return {
      ...trip,
      is_duplicate: isDup,
      selected: isDup ? false : trip.selected,
    }
  })
}
