/**
 * Accounted Körjournal-importör: client UI state & interactions.
 */

const RULES_STORAGE_KEY = 'accounted_korjournal_address_rules_v1'
const RATES = {
  own_car: 25,
  company_car_fossil: 12,
  company_car_electric: 9.5,
}

const MAPPING_FIELDS = [
  ['trip_date', 'Datum / Starttid'],
  ['from_location', 'Från-adress'],
  ['to_location', 'Till-adress'],
  ['distance_km', 'Sträcka (km / mil)'],
  ['odometer_start', 'Mätarställning start'],
  ['odometer_end', 'Mätarställning slut'],
  ['vehicle_registration', 'Regnr / Fordon'],
  ['driver', 'Förare'],
  ['reason', 'Typ (Tjänst / Privat)'],
  ['purpose', 'Ärende / Kommentar'],
  ['visited', 'Besökt kund / plats'],
  ['external_id', 'Rese-ID (dubblettskydd)'],
]

const state = {
  // Source file
  fileName: '',
  sourceFormat: '',
  rawBase64: '',
  headers: [],
  mapping: {},
  provider: '',
  meta: null,
  trips: [],
  clusters: [],

  // Settings
  vehicleType: 'own_car',
  vehicleRegistration: '',
  employeeId: '',
  filter: 'business',
  search: '',

  // Accounted connection
  apiKey: '',
  baseUrl: 'https://app.accounted.se',
  demoMode: false,
  connected: false,
  isTestKey: false,
  company: null,
  employees: [],
}

// DOM helpers
const $ = (id) => document.getElementById(id)

function roundOre(n) {
  return Math.round(Number(n) * 100) / 100
}

function fmtNum(n, decimals = 1) {
  return Number(n || 0).toLocaleString('sv-SE', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function loadSavedRules() {
  try {
    return JSON.parse(localStorage.getItem(RULES_STORAGE_KEY) || '{}')
  } catch {
    return {}
  }
}

function saveAddressRule(clusterKey, purpose, visited) {
  const rules = loadSavedRules()
  rules[clusterKey] = { purpose, visited }
  try {
    localStorage.setItem(RULES_STORAGE_KEY, JSON.stringify(rules))
  } catch {
    // Ignore storage quota issues.
  }
}

function applySavedRulesToTrips() {
  const rules = loadSavedRules()
  for (const trip of state.trips) {
    if (!trip.is_business) continue
    const rule = rules[trip.work_group_key]
    if (!rule) continue
    if (!trip.purpose && rule.purpose) trip.purpose = rule.purpose
    if (!trip.visited && rule.visited) trip.visited = rule.visited
  }
}

function summarize() {
  const active = state.trips.filter((t) => t.selected && !t.is_duplicate)
  const totalKm = roundOre(active.reduce((sum, t) => sum + Number(t.distance_km || 0), 0))
  const totalMil = roundOre(totalKm / 10)
  const rate = RATES[state.vehicleType] ?? 25
  const totalAmount = roundOre(totalMil * rate)

  const missingPurpose = active.filter((t) => !String(t.purpose || '').trim()).length
  const warnings = active.filter((t) => t.warnings && t.warnings.length > 0).length
  const duplicates = state.trips.filter((t) => t.is_duplicate).length
  const missingRegnr =
    state.vehicleType !== 'own_car' && !String(state.vehicleRegistration || '').trim()

  return {
    active,
    tripCount: active.length,
    totalKm,
    totalMil,
    rate,
    totalAmount,
    missingPurpose,
    warnings,
    duplicates,
    missingRegnr,
  }
}

function getVisibleTrips() {
  const q = state.search.trim().toLowerCase()
  return state.trips.filter((t) => {
    if (state.filter === 'business' && !t.is_business) return false
    if (state.filter === 'issues') {
      const hasIssue =
        (t.selected && !String(t.purpose || '').trim()) ||
        (t.warnings && t.warnings.length > 0) ||
        t.is_duplicate
      if (!hasIssue) return false
    }
    if (q) {
      const hay = `${t.trip_date} ${t.from_location} ${t.to_location} ${t.purpose} ${t.visited} ${t.vehicle_registration}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

function updateConnectionBadge() {
  const dot = $('conn-dot')
  const label = $('conn-label')
  dot.classList.remove('connected', 'demo')

  if (state.demoMode) {
    dot.classList.add('demo')
    label.textContent = 'Demo-läge aktivt'
  } else if (state.connected) {
    dot.classList.add('connected')
    const name = state.company?.name || 'Accounted'
    label.textContent = state.isTestKey ? `${name} (Testnyckel)` : name
  } else {
    label.textContent = 'Anslut Accounted'
  }
}

function renderKpisAndAttn() {
  const s = summarize()

  $('kpi-count').textContent = String(s.tripCount)
  $('kpi-sub-count').textContent = `av ${state.trips.length} resor i filen (${state.meta?.private_rows ?? 0} privata)`
  $('kpi-distance').textContent = `${fmtNum(s.totalKm, 1)} km`
  $('kpi-mil').textContent = `${fmtNum(s.totalMil, 2)} mil`
  $('kpi-amount').textContent = `${fmtNum(s.totalAmount, 2)} kr`
  $('kpi-rate').textContent = `${fmtNum(s.rate, s.rate % 1 ? 2 : 0)} kr/mil · konto 7331`

  const issues = []
  if (s.missingPurpose > 0) issues.push(`${s.missingPurpose} saknar ärende`)
  if (s.missingRegnr) issues.push('regnr krävs för förmånsbil')
  if (s.warnings > 0) issues.push(`${s.warnings} mätarvarning${s.warnings > 1 ? 'ar' : ''}`)
  if (s.duplicates > 0) issues.push(`${s.duplicates} dubblett${s.duplicates > 1 ? 'er' : ''} hoppas över`)

  const compEl = $('kpi-compliance')
  const compSub = $('kpi-compliance-sub')
  const attn = $('attn-line')

  if (s.missingPurpose > 0 || s.missingRegnr) {
    compEl.textContent = `${s.missingPurpose + (s.missingRegnr ? 1 : 0)} kvar`
    compEl.style.color = 'var(--warning)'
    compSub.textContent = issues.join(' · ')
    attn.textContent = `Skatteverket-kontroll: ${issues.join(' · ')}. Fyll i via snabbfyllningen nedan innan import.`
    attn.hidden = false
  } else if (s.warnings > 0) {
    compEl.textContent = `${s.warnings} ${s.warnings === 1 ? 'varning' : 'varningar'}`
    compEl.style.color = 'var(--warning)'
    compSub.textContent = issues.join(' · ')
    attn.textContent = `Mätarställningsvakt: ${s.warnings} ${s.warnings === 1 ? 'resa' : 'resor'} har GPS-glapp i mätarställningen. Granska gulmarkerade rader innan bokföring.`
    attn.hidden = false
  } else {
    compEl.textContent = 'Klar'
    compEl.style.color = 'var(--success)'
    compSub.textContent = s.duplicates > 0 ? issues.join(' · ') : 'Alla Skatteverket-krav uppfyllda'
    attn.hidden = true
  }

  // Update tab counts
  $('cnt-business').textContent = String(state.trips.filter((t) => t.is_business).length)
  $('cnt-all').textContent = String(state.trips.length)
  const issueRows = state.trips.filter(
    (t) =>
      (t.selected && !String(t.purpose || '').trim()) ||
      (t.warnings && t.warnings.length > 0) ||
      t.is_duplicate
  ).length
  $('cnt-issues').textContent = String(issueRows)

  const importBtn = $('btn-open-import')
  importBtn.disabled = s.tripCount === 0 || s.missingPurpose > 0 || s.missingRegnr
}

function renderClusters() {
  const section = $('cluster-section')
  const list = $('cluster-list')
  if (!state.clusters || state.clusters.length === 0) {
    section.hidden = true
    return
  }

  section.hidden = false
  const rules = loadSavedRules()
  list.innerHTML = ''

  for (const c of state.clusters) {
    const groupTrips = state.trips.filter((t) => t.is_business && t.work_group_key === c.key)
    const missing = groupTrips.filter((t) => !String(t.purpose || '').trim()).length
    const samplePurpose = groupTrips.find((t) => t.purpose)?.purpose || rules[c.key]?.purpose || ''
    const sampleVisited = groupTrips.find((t) => t.visited)?.visited || rules[c.key]?.visited || ''

    const row = document.createElement('div')
    row.className = 'cluster-row'
    const resaWord = c.trip_count === 1 ? 'resa' : 'resor'
    row.innerHTML = `
      <div>
        <div class="cluster-title">${escapeHtml(c.label)}</div>
        <div class="cluster-meta tabular">${c.trip_count} ${resaWord} · ${fmtNum(c.total_km, 1)} km${missing > 0 ? ` · ${missing} saknar ärende` : ' · alla ifyllda'}</div>
      </div>
      <input
        type="text"
        class="cluster-input"
        data-role="purpose"
        placeholder="Ärende (t.ex. Kunduppdrag)"
        value="${escapeHtml(samplePurpose)}"
      />
      <input
        type="text"
        class="cluster-input"
        data-role="visited"
        placeholder="Besökt kund / plats (valfritt)"
        value="${escapeHtml(sampleVisited)}"
      />
      <button type="button" class="btn btn-secondary btn-sm">Fyll ${c.trip_count} ${resaWord}</button>
    `

    const purposeInp = row.querySelector('[data-role="purpose"]')
    const visitedInp = row.querySelector('[data-role="visited"]')
    const applyBtn = row.querySelector('button')

    const applyCluster = () => {
      const p = purposeInp.value.trim()
      const v = visitedInp.value.trim()
      if (!p) {
        purposeInp.focus()
        return
      }
      for (const trip of state.trips) {
        if (trip.is_business && trip.work_group_key === c.key) {
          trip.purpose = p
          if (v) trip.visited = v
        }
      }
      saveAddressRule(c.key, p, v)
      renderWorkspace()
    }

    applyBtn.addEventListener('click', applyCluster)
    purposeInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') applyCluster()
    })
    visitedInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') applyCluster()
    })

    list.appendChild(row)
  }
}

function renderTable() {
  const tbody = $('trips-tbody')
  const visible = getVisibleTrips()
  tbody.innerHTML = ''

  if (visible.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--ink-muted);padding:28px;">Inga resor matchar valt filter.</td></tr>`
    $('check-all').checked = false
    return
  }

  for (const trip of visible) {
    const tr = document.createElement('tr')
    if (!trip.is_business) tr.classList.add('is-private')
    if (trip.is_duplicate) tr.classList.add('is-duplicate')

    const odoText =
      trip.odometer_start != null && trip.odometer_end != null
        ? `${trip.odometer_start} -> ${trip.odometer_end}`
        : '-'

    const chips = []
    if (trip.is_duplicate) chips.push('<span class="chip chip-muted">Redan i Accounted</span>')
    if (!trip.is_business) chips.push('<span class="chip chip-muted">Privat</span>')
    if (trip.selected && !trip.is_duplicate && !String(trip.purpose || '').trim()) {
      chips.push('<span class="chip chip-warning">Saknar ärende</span>')
    }
    if (trip.warnings && trip.warnings.length > 0) {
      const tip = escapeHtml(trip.warnings.map((w) => w.message).join(' '))
      chips.push(`<span class="chip chip-warning" title="${tip}">Mätarglapp</span>`)
    }

    const statusHtml =
      chips.length > 0 ? `<div class="status-stack">${chips.join('')}</div>` : '<span class="status-ok">Klar</span>'

    const routeFull = `${trip.from_location} -> ${trip.to_location}`

    tr.innerHTML = `
      <td class="col-check">
        <input
          type="checkbox"
          data-act="toggle"
          aria-label="Välj resa ${escapeHtml(trip.trip_date)}"
          ${trip.selected ? 'checked' : ''}
          ${trip.is_duplicate ? 'disabled' : ''}
        />
      </td>
      <td class="tabular" data-label="Datum">${escapeHtml(trip.trip_date)}</td>
      <td class="route-cell" data-label="Sträcka" title="${escapeHtml(routeFull)}">${escapeHtml(routeFull)}</td>
      <td class="num tabular" data-label="Mätare">${escapeHtml(odoText)}</td>
      <td class="num tabular" data-label="Km">${fmtNum(trip.distance_km, 1)}</td>
      <td data-label="Ärende">
        <input
          type="text"
          class="cell-input ${trip.selected && !trip.is_duplicate && !trip.purpose ? 'missing' : ''}"
          data-act="purpose"
          value="${escapeHtml(trip.purpose)}"
          placeholder="Ange ärende..."
        />
      </td>
      <td data-label="Besökt">
        <input
          type="text"
          class="cell-input"
          data-act="visited"
          value="${escapeHtml(trip.visited)}"
          placeholder="Kund / plats"
        />
      </td>
      <td data-label="Status">${statusHtml}</td>
    `

    tr.querySelector('[data-act="toggle"]').addEventListener('change', (e) => {
      trip.selected = e.target.checked
      if (trip.selected && !trip.is_business) trip.is_business = true
      renderKpisAndAttn()
      renderTable()
    })

    const purposeInput = tr.querySelector('[data-act="purpose"]')
    purposeInput.addEventListener('input', (e) => {
      trip.purpose = e.target.value
      purposeInput.classList.toggle('missing', trip.selected && !trip.is_duplicate && !trip.purpose.trim())
      renderKpisAndAttn()
    })

    tr.querySelector('[data-act="visited"]').addEventListener('input', (e) => {
      trip.visited = e.target.value
    })

    tbody.appendChild(tr)
  }

  const selectable = visible.filter((t) => !t.is_duplicate)
  $('check-all').checked = selectable.length > 0 && selectable.every((t) => t.selected)
}

function renderWorkspace() {
  $('upload-section').hidden = true
  $('workspace').hidden = false

  $('meta-provider').textContent = state.provider || 'Körjournal'
  $('meta-filename').textContent = state.fileName
  $('meta-period').textContent =
    state.meta?.date_from && state.meta?.date_to
      ? `${state.meta.date_from} till ${state.meta.date_to}`
      : ''

  $('cfg-vehicle-type').value = state.vehicleType
  $('cfg-regnr').value = state.vehicleRegistration

  renderKpisAndAttn()
  renderClusters()
  renderTable()
}

async function loadParsedResult(data, rawBase64) {
  state.fileName = data.fileName || 'korjournal.csv'
  state.sourceFormat = data.sourceFormat || 'csv'
  state.rawBase64 = rawBase64
  state.headers = data.headers || []
  state.mapping = data.mapping || {}
  state.provider = data.provider || 'Körjournal'
  state.meta = data.meta || {}
  state.trips = data.trips || []
  state.clusters = data.clusters || []
  state.vehicleRegistration = data.meta?.vehicles?.[0] || state.vehicleRegistration || ''

  applySavedRulesToTrips()

  // Auto-match driver against connected Accounted employees
  if (state.employees.length > 0 && data.meta?.drivers?.length > 0) {
    const driverLower = data.meta.drivers[0].toLowerCase()
    const matched = state.employees.find(
      (e) => `${e.first_name || ''} ${e.last_name || ''}`.trim().toLowerCase() === driverLower
    )
    if (matched) {
      state.employeeId = matched.id
      $('cfg-employee').value = matched.id
    }
  }

  // If already connected to Accounted, run duplicate check immediately
  if (state.connected && !state.demoMode && state.meta?.date_from && state.meta?.date_to) {
    await runDuplicateCheck()
  }

  renderWorkspace()
}

async function handleFileUpload(file) {
  if (!file) return
  const buf = await file.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  const base64 = btoa(binary)

  const res = await fetch('/api/parse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: file.name, contentBase64: base64 }),
  })
  const data = await res.json()
  if (!res.ok) {
    alert(data.error || 'Kunde inte läsa filen')
    return
  }
  if (!data.trips || data.trips.length === 0) {
    alert('Hittade inga rader med datum och sträcka i filen. Prova kolumnmappning eller kontrollera formatet.')
  }
  await loadParsedResult(data, base64)
}

async function runDuplicateCheck() {
  try {
    const res = await fetch('/api/accounted/check-duplicates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: state.apiKey,
        baseUrl: state.baseUrl,
        from: state.meta.date_from,
        to: state.meta.date_to,
        trips: state.trips,
      }),
    })
    if (!res.ok) return
    const data = await res.json()
    if (Array.isArray(data.trips)) {
      state.trips = data.trips
    }
  } catch {
    // Non-fatal if duplicate check fails.
  }
}

function populateEmployees(employees) {
  state.employees = employees || []
  const sel = $('cfg-employee')
  sel.innerHTML = '<option value="">Ej kopplad (ägare / standard)</option>'
  for (const emp of state.employees) {
    const opt = document.createElement('option')
    opt.value = emp.id
    opt.textContent = `${emp.first_name || ''} ${emp.last_name || ''}`.trim() || emp.email || emp.id
    sel.appendChild(opt)
  }

  if (state.meta?.drivers?.length > 0) {
    const driverLower = state.meta.drivers[0].toLowerCase()
    const match = state.employees.find(
      (e) => `${e.first_name || ''} ${e.last_name || ''}`.trim().toLowerCase() === driverLower
    )
    if (match) {
      state.employeeId = match.id
      sel.value = match.id
    }
  }
}

// Dialog helpers + closedby="any" fallback for Safari (Modern Web Guidance)
function wireDialogFallbacks() {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect()
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
    }
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dialog)
      })
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close()
      })
    }
  }

  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', () => {
      dialog.returnValue = ''
    })
  }

  for (const btn of document.querySelectorAll('[data-close-dialog]')) {
    btn.addEventListener('click', () => {
      btn.closest('dialog')?.close()
    })
  }
}

function wireEvents() {
  wireDialogFallbacks()

  // Help dialog
  $('btn-help').addEventListener('click', () => $('dlg-help').showModal())

  // Dropzone & file input
  const dropzone = $('dropzone')
  const fileInput = $('file-input')

  $('btn-pick-file').addEventListener('click', (e) => {
    e.stopPropagation()
    fileInput.click()
  })

  dropzone.addEventListener('click', (e) => {
    if (e.target.closest('button')) return
    fileInput.click()
  })

  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      fileInput.click()
    }
  })

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault()
    dropzone.classList.add('dragover')
  })

  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'))

  dropzone.addEventListener('drop', (e) => {
    e.preventDefault()
    dropzone.classList.remove('dragover')
    const file = e.dataTransfer?.files?.[0]
    if (file) handleFileUpload(file)
  })

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0]
    if (file) handleFileUpload(file)
    fileInput.value = ''
  })

  // Load bundled WorkMirror sample
  $('btn-load-sample').addEventListener('click', async (e) => {
    e.stopPropagation()
    const res = await fetch('/api/sample')
    const data = await res.json()
    if (!res.ok) {
      alert(data.error || 'Kunde inte ladda exempelfilen')
      return
    }
    await loadParsedResult(data, data.sampleBase64 || '')
  })

  // Reset file
  $('btn-reset-file').addEventListener('click', () => {
    state.trips = []
    state.clusters = []
    $('workspace').hidden = true
    $('upload-section').hidden = false
    $('attn-line').hidden = true
    $('btn-open-import').disabled = true
  })

  // Config inputs
  $('cfg-vehicle-type').addEventListener('change', (e) => {
    state.vehicleType = e.target.value
    renderKpisAndAttn()
  })

  $('cfg-regnr').addEventListener('input', (e) => {
    state.vehicleRegistration = e.target.value.toUpperCase()
    renderKpisAndAttn()
  })

  $('cfg-employee').addEventListener('change', (e) => {
    state.employeeId = e.target.value
  })

  // Clear saved local address rules
  $('btn-clear-rules').addEventListener('click', () => {
    localStorage.removeItem(RULES_STORAGE_KEY)
    renderClusters()
  })

  // Filter tabs
  for (const btn of document.querySelectorAll('.seg-btn')) {
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter
      for (const b of document.querySelectorAll('.seg-btn')) {
        const active = b === btn
        b.classList.toggle('active', active)
        b.setAttribute('aria-selected', String(active))
      }
      renderTable()
    })
  }

  // Search
  $('search-input').addEventListener('input', (e) => {
    state.search = e.target.value
    renderTable()
  })

  // Select all visible
  const toggleVisibleSelection = (checked) => {
    for (const trip of getVisibleTrips()) {
      if (trip.is_duplicate) continue
      trip.selected = checked
      if (checked && !trip.is_business) trip.is_business = true
    }
    renderKpisAndAttn()
    renderTable()
  }

  $('check-all').addEventListener('change', (e) => toggleVisibleSelection(e.target.checked))
  $('btn-select-visible').addEventListener('click', () => toggleVisibleSelection(true))

  // Connect Accounted modal
  $('btn-connect-modal').addEventListener('click', () => {
    $('inp-api-key').value = state.apiKey
    $('inp-base-url').value = state.baseUrl
    $('connect-status').textContent = ''
    $('connect-status').className = 'dialog-status'
    $('dlg-connect').showModal()
  })

  $('btn-enable-demo').addEventListener('click', () => {
    state.demoMode = true
    state.connected = false
    updateConnectionBadge()
    $('dlg-connect').close()
  })

  $('btn-do-connect').addEventListener('click', async () => {
    const apiKey = $('inp-api-key').value.trim()
    const baseUrl = $('inp-base-url').value.trim() || 'https://app.accounted.se'
    const statusEl = $('connect-status')

    if (!apiKey) {
      statusEl.textContent = 'Klistra in din Accounted API-nyckel först.'
      statusEl.className = 'dialog-status err'
      return
    }

    statusEl.textContent = 'Ansluter till Accounted MCP...'
    statusEl.className = 'dialog-status'

    try {
      const res = await fetch('/api/accounted/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey,
          baseUrl,
          from: state.meta?.date_from,
          to: state.meta?.date_to,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Anslutningen misslyckades')

      state.apiKey = apiKey
      state.baseUrl = baseUrl
      state.demoMode = false
      state.connected = true
      state.isTestKey = Boolean(data.isTestKey)
      state.company = data.company
      populateEmployees(data.employees || [])

      if (state.trips.length > 0 && Array.isArray(data.existingTrips)) {
        await runDuplicateCheck()
        renderWorkspace()
      }

      updateConnectionBadge()
      statusEl.textContent = `Ansluten till ${data.company?.name || 'Accounted'} (${(data.employees || []).length} anställda, ${(data.existingTrips || []).length} befintliga resor i perioden).`
      statusEl.className = 'dialog-status ok'

      setTimeout(() => $('dlg-connect').close(), 700)
    } catch (err) {
      statusEl.textContent = err.message
      statusEl.className = 'dialog-status err'
    }
  })

  // Column mapping modal
  $('btn-open-mapping').addEventListener('click', () => {
    const grid = $('mapping-grid')
    grid.innerHTML = ''
    for (const [fieldKey, label] of MAPPING_FIELDS) {
      const wrap = document.createElement('label')
      wrap.className = 'field'
      const options = [
        '<option value="">(ej mappad)</option>',
        ...state.headers.map(
          (h) => `<option value="${escapeHtml(h)}" ${state.mapping[fieldKey] === h ? 'selected' : ''}>${escapeHtml(h)}</option>`
        ),
      ].join('')
      wrap.innerHTML = `<span>${escapeHtml(label)}</span><select data-map-field="${fieldKey}">${options}</select>`
      grid.appendChild(wrap)
    }
    $('dlg-mapping').showModal()
  })

  $('btn-apply-mapping').addEventListener('click', async () => {
    const override = {}
    for (const sel of $('mapping-grid').querySelectorAll('select[data-map-field]')) {
      override[sel.dataset.mapField] = sel.value
    }
    const res = await fetch('/api/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: state.fileName,
        contentBase64: state.rawBase64,
        mappingOverride: override,
      }),
    })
    const data = await res.json()
    if (!res.ok) {
      alert(data.error || 'Kunde inte mappa om filen')
      return
    }
    $('dlg-mapping').close()
    await loadParsedResult(data, state.rawBase64)
  })

  // Download standalone Skatteverket PDF
  $('btn-export-pdf').addEventListener('click', async () => {
    const s = summarize()
    if (s.active.length === 0) return
    const res = await fetch('/api/export-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: state.company?.name || '',
        driverName: state.meta?.drivers?.[0] || '',
        from: state.meta?.date_from || '',
        to: state.meta?.date_to || '',
        vehicleType: state.vehicleType,
        vehicleRegistration: state.vehicleRegistration,
        sourceFileName: state.fileName,
        trips: s.active,
      }),
    })
    if (!res.ok) return
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `korjournal-${state.meta?.date_from || 'underlag'}.pdf`
    a.click()
    URL.revokeObjectURL(url)
  })

  // Open import confirmation dialog
  $('btn-open-import').addEventListener('click', () => {
    if (!state.connected && !state.demoMode) {
      $('dlg-connect').showModal()
      return
    }

    const s = summarize()
    const dates = s.active.map((t) => t.trip_date).sort()

    $('import-summary-box').innerHTML = `
      <div class="summary-item"><span>Antal tjänsteresor</span><strong class="tabular">${s.tripCount} st</strong></div>
      <div class="summary-item"><span>Period</span><strong class="tabular">${dates[0]} till ${dates[dates.length - 1]}</strong></div>
      <div class="summary-item"><span>Total sträcka</span><strong class="tabular">${fmtNum(s.totalKm, 1)} km (${fmtNum(s.totalMil, 2)} mil)</strong></div>
      <div class="summary-item"><span>Skattefri ersättning</span><strong class="tabular">${fmtNum(s.totalAmount, 2)} kr</strong></div>
    `

    $('import-mode-note').textContent = state.demoMode
      ? 'Demo-läge: simulerar hela importen lokalt utan att skriva till Accounted.'
      : state.isTestKey
        ? 'Testnyckel: anropar Accounted i torrkörningsläge (inget sparas permanent).'
        : `Skickas till ${state.company?.name || 'ditt aktiva bolag i Accounted'} via MCP.`

    $('import-phase-confirm').hidden = false
    $('import-phase-progress').hidden = true
    $('import-phase-done').hidden = true
    $('btn-start-import').hidden = false
    $('btn-book-period').hidden = true
    $('book-status').textContent = ''
    $('book-entry-date').value = dates[dates.length - 1] || new Date().toISOString().slice(0, 10)

    $('dlg-import').showModal()
  })

  // Execute streamed import
  $('btn-start-import').addEventListener('click', async () => {
    const s = summarize()
    const autoApprove = $('chk-auto-approve').checked

    $('import-phase-confirm').hidden = true
    $('import-phase-progress').hidden = false
    $('btn-start-import').hidden = true
    $('progress-log').innerHTML = ''
    $('import-progress').max = s.active.length
    $('import-progress').value = 0
    $('progress-counter').textContent = `0 / ${s.active.length}`
    $('progress-label').textContent = state.demoMode ? 'Simulerar import...' : 'Importerar resor till Accounted...'

    try {
      const res = await fetch('/api/accounted/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: state.apiKey,
          baseUrl: state.baseUrl,
          demoMode: state.demoMode,
          autoApprove,
          vehicleType: state.vehicleType,
          vehicleRegistration: state.vehicleRegistration,
          employeeId: state.employeeId || undefined,
          trips: s.active,
        }),
      })

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let doneStats = null

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          if (!line.trim()) continue
          const evt = JSON.parse(line)
          if (evt.type === 'progress') {
            $('import-progress').value = evt.index
            $('progress-counter').textContent = `${evt.index} / ${evt.total}`
            const row = document.createElement('div')
            if (evt.status === 'error') {
              row.className = 'log-err'
              row.textContent = `FEL ${evt.trip_date} (${evt.route}): ${evt.error}`
            } else if (evt.status === 'staged' || evt.status === 'staged_needs_web_approval') {
              row.className = 'log-warn'
              row.textContent = `STAGAD ${evt.trip_date} (${evt.route}) - godkänn i /pending`
            } else {
              row.className = 'log-ok'
              row.textContent = `OK ${evt.trip_date} (${evt.route})`
            }
            $('progress-log').appendChild(row)
            $('progress-log').scrollTop = $('progress-log').scrollHeight
          } else if (evt.type === 'done') {
            doneStats = evt
          }
        }
      }

      $('import-phase-progress').hidden = true
      $('import-phase-done').hidden = false

      if (doneStats) {
        const parts = []
        if (doneStats.imported > 0) parts.push(`${doneStats.imported} resor importerade`)
        if (doneStats.stagedOnly > 0) parts.push(`${doneStats.stagedOnly} stagade i /pending`)
        if (doneStats.failed > 0) parts.push(`${doneStats.failed} misslyckades`)
        $('done-banner').textContent =
          (doneStats.demoMode ? 'Demo klar: ' : 'Import klar: ') + parts.join(' · ') + '.'

        // Only offer direct booking when trips were actually committed (or demo mode)
        const canBook = doneStats.demoMode || (doneStats.imported > 0 && !state.isTestKey)
        $('book-box').hidden = !canBook
        $('btn-book-period').hidden = !canBook
      }
    } catch (err) {
      $('progress-label').textContent = `Fel vid import: ${err.message}`
    }
  })

  // Optional final step: book period + attach PDF underlag
  $('btn-book-period').addEventListener('click', async () => {
    const s = summarize()
    const dates = s.active.map((t) => t.trip_date).sort()
    const statusEl = $('book-status')
    const btn = $('btn-book-period')

    btn.disabled = true
    statusEl.textContent = 'Bokför milersättning och kopplar underlag...'
    statusEl.className = 'dialog-status'

    try {
      const res = await fetch('/api/accounted/book', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: state.apiKey,
          baseUrl: state.baseUrl,
          demoMode: state.demoMode,
          from: dates[0],
          to: dates[dates.length - 1],
          entryDate: $('book-entry-date').value,
          counterAccount: $('book-counter-account').value,
          employeeId: state.employeeId || undefined,
          attachPdf: $('chk-attach-pdf').checked,
          originalPdfBase64: state.sourceFormat === 'pdf' ? state.rawBase64 : null,
          sourceFileName: state.fileName,
          companyName: state.company?.name || '',
          driverName: state.meta?.drivers?.[0] || '',
          vehicleType: state.vehicleType,
          vehicleRegistration: state.vehicleRegistration,
          trips: s.active,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Kunde inte bokföra perioden')

      let msg = data.voucher
        ? `Bokförd som verifikat ${data.voucher}!`
        : 'Bokföring stagad i Accounted (/pending).'
      if (data.attachedDocumentId || data.attachedPdf) {
        msg += ' Körjournal-PDF bifogad som verifikatunderlag.'
      } else if (data.attachError) {
        msg += ` (OBS: bilagan kunde inte kopplas automatiskt: ${data.attachError})`
      }

      statusEl.textContent = msg
      statusEl.className = 'dialog-status ok'
      btn.hidden = true
    } catch (err) {
      statusEl.textContent = err.message
      statusEl.className = 'dialog-status err'
      btn.disabled = false
    }
  })
}

wireEvents()
updateConnectionBadge()
