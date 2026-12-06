/**
 * Minimal Streamable HTTP JSON-RPC 2.0 client for Accounted's MCP server.
 *
 * Endpoint: https://app.accounted.se/api/extensions/ext/mcp-server/mcp?tool_namespace=accounted
 * Auth: Authorization: Bearer gnubok_sk_<live|test>_...
 *
 * Handles both application/json and text/event-stream responses, respects
 * 429 Retry-After headers, and never stores API keys on disk.
 */

const DEFAULT_BASE_URL = 'https://app.accounted.se'

function normalizeMcpUrl(baseUrl) {
  const trimmed = String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  if (trimmed.includes('/api/extensions/ext/mcp-server/mcp')) {
    return trimmed.includes('tool_namespace=')
      ? trimmed
      : `${trimmed}${trimmed.includes('?') ? '&' : '?'}tool_namespace=accounted`
  }
  return `${trimmed}/api/extensions/ext/mcp-server/mcp?tool_namespace=accounted`
}

function parseRpcPayload(text, contentType) {
  if ((contentType || '').includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line && line !== '[DONE]')
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(dataLines[i])
      } catch {
        // Keep scanning backwards for the final JSON-RPC frame.
      }
    }
    throw new Error('Kunde inte tolka SSE-svar från Accounted MCP')
  }
  return JSON.parse(text)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class AccountedMcpClient {
  constructor({ apiKey, baseUrl = DEFAULT_BASE_URL, fetchImpl = fetch }) {
    if (!apiKey || typeof apiKey !== 'string') {
      throw new Error('API-nyckel saknas')
    }
    this.apiKey = apiKey.trim()
    this.url = normalizeMcpUrl(baseUrl)
    this.fetchImpl = fetchImpl
    this.rpcId = 1
    this.isTestKey = this.apiKey.startsWith('gnubok_sk_test_')
  }

  async rpc(method, params = {}, attempt = 0) {
    const id = this.rpcId++
    const res = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      }),
    })

    if (res.status === 429 && attempt < 4) {
      const retryHeader = Number(res.headers.get('retry-after'))
      const waitMs = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader * 1000 : 1500 * (attempt + 1)
      await sleep(Math.min(waitMs, 10000))
      return this.rpc(method, params, attempt + 1)
    }

    const text = await res.text()
    if (!res.ok) {
      let detail = text.slice(0, 240)
      try {
        const parsed = JSON.parse(text)
        detail = parsed?.error?.message || parsed?.error || detail
      } catch {
        // Keep text snippet.
      }
      if (res.status === 401) {
        throw new Error('Ogiltig eller utgången Accounted API-nyckel (401). Kontrollera nyckeln under Inställningar -> API.')
      }
      if (res.status === 403) {
        throw new Error(`Saknar behörighet i Accounted (403): ${detail}`)
      }
      throw new Error(`Accounted MCP svarade ${res.status}: ${detail}`)
    }

    const payload = parseRpcPayload(text, res.headers.get('content-type'))
    if (payload.error) {
      throw new Error(payload.error.message || 'MCP-fel från Accounted')
    }
    return payload.result
  }

  async callTool(name, args = {}) {
    const result = await this.rpc('tools/call', { name, arguments: args })
    if (result?.isError) {
      const errText =
        result?.content?.map((c) => c.text).filter(Boolean).join('\n') || 'Verktygsanropet misslyckades'
      throw new Error(errText)
    }
    if (result?.structuredContent != null) {
      return result.structuredContent
    }
    const textBlock = result?.content?.find((c) => c.type === 'text')?.text
    if (textBlock) {
      try {
        return JSON.parse(textBlock)
      } catch {
        return { text: textBlock }
      }
    }
    return result
  }

  async initialize() {
    return this.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'accounted-korjournal-import', version: '1.0.0' },
    })
  }

  async listCompanies() {
    return this.callTool('accounted_list_companies', {})
  }

  async listEmployees() {
    return this.callTool('accounted_list_employees', { active_only: true })
  }

  async listMileageTrips({ from, to, status, employeeId } = {}) {
    const args = {}
    if (from) args.from = from
    if (to) args.to = to
    if (status) args.status = status
    if (employeeId) args.employee_id = employeeId
    return this.callTool('accounted_list_mileage_trips', args)
  }

  async logMileageTrip(trip) {
    const args = {
      trip_date: trip.trip_date,
      vehicle_type: trip.vehicle_type || 'own_car',
      distance_km: Number(trip.distance_km),
      from_location: trip.from_location,
      to_location: trip.to_location,
      purpose: trip.purpose,
      is_round_trip: Boolean(trip.is_round_trip),
    }
    if (trip.vehicle_registration) args.vehicle_registration = trip.vehicle_registration
    if (trip.odometer_start != null) args.odometer_start = Math.round(Number(trip.odometer_start))
    if (trip.odometer_end != null) args.odometer_end = Math.round(Number(trip.odometer_end))
    if (trip.visited) args.visited = trip.visited
    if (trip.employee_id) args.employee_id = trip.employee_id
    if (trip.notes) args.notes = trip.notes
    return this.callTool('accounted_log_mileage_trip', args)
  }

  async approvePendingOperation(operationId, confirmed = false) {
    const args = { operation_id: operationId }
    if (confirmed) args.confirmed = true
    return this.callTool('accounted_approve_pending_operation', args)
  }

  async bookMileagePeriod({ from, to, entryDate, counterAccount = '2820', employeeId }) {
    const args = {
      from,
      to,
      entry_date: entryDate,
      counter_account: counterAccount,
    }
    if (employeeId) args.employee_id = employeeId
    return this.callTool('accounted_book_mileage_period', args)
  }

  async uploadDocument({ fileName, buffer, mimeType = 'application/pdf' }) {
    return this.callTool('accounted_upload_document', {
      file_name: fileName,
      file_content_base64: buffer.toString('base64'),
      mime_type: mimeType,
    })
  }

  async linkDocumentToVoucher({ documentId, journalEntryId }) {
    return this.callTool('accounted_link_document_to_voucher', {
      document_id: documentId,
      journal_entry_id: journalEntryId,
    })
  }
}
