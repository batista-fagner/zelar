const BASE = import.meta.env.VITE_API_URL ?? 'http://localhost:3000'

const json = async (r) => {
  const data = await r.json()
  if (!r.ok) throw new Error(data?.message || `HTTP ${r.status}`)
  return data
}

export const getLeads = () =>
  fetch(`${BASE}/leads`).then(json)

export const getConversation = (id) =>
  fetch(`${BASE}/leads/${id}/conversation`).then(json)

// ── Inbox ──
// Contatos que já conversaram, mais recente primeiro (paginado).
export const getInbox = ({ search = '', filter = 'all', stage = '', offset = 0, limit = 40 } = {}) => {
  const q = new URLSearchParams({ offset: String(offset), limit: String(limit) })
  if (search) q.set('search', search)
  if (filter && filter !== 'all') q.set('filter', filter)
  if (stage) q.set('stage', stage)
  return fetch(`${BASE}/leads/inbox?${q}`).then(json)
}

export const getInboxUnreadCount = () =>
  fetch(`${BASE}/leads/inbox/unread-count`).then(json)

export const markConversationRead = (id) =>
  fetch(`${BASE}/leads/${id}/read`, { method: 'POST' }).then(json)

export const getLead = (id) =>
  fetch(`${BASE}/leads/${id}`).then(json)

export const getMediaList = () =>
  fetch(`${BASE}/media`).then(json)

export const sendManualMedia = (phone, mediaId, caption) =>
  fetch(`${BASE}/webhooks/manual-media`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, mediaId, caption }),
  }).then(json)

export const sendManualAudio = (phone, base64, mimeType) =>
  fetch(`${BASE}/webhooks/manual-audio`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, base64, mimeType }),
  }).then(json)

// Arquivo do computador (foto, vídeo, PDF…) enviado pela Inbox.
export const sendInboxFile = (leadId, base64, mimeType, fileName, caption) =>
  fetch(`${BASE}/inbox/send-file`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ leadId, base64, mimeType, fileName, caption }),
  }).then(json)

export const getHistory = (id) =>
  fetch(`${BASE}/leads/${id}/history`).then(json)

export const updateStage = (id, stage) =>
  fetch(`${BASE}/leads/${id}/stage`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage }),
  }).then(json)

export const updateName = (id, name) =>
  fetch(`${BASE}/leads/${id}/name`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  }).then(json)

export const toggleAi = (id, enabled) =>
  fetch(`${BASE}/leads/${id}/ai`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  }).then(json)

export const updateObservations = (id, observations) =>
  fetch(`${BASE}/leads/${id}/observations`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ observations }),
  }).then(json)

export const sendManualMessage = (phone, text) =>
  fetch(`${BASE}/webhooks/manual`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, text }),
  }).then(json)

export const deleteLead = (id, reason) =>
  fetch(`${BASE}/leads/${id}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  }).then(json)

export const getDeletedLeads = () =>
  fetch(`${BASE}/leads/deleted`).then(json)

export const getDeletedLead = (id) =>
  fetch(`${BASE}/leads/deleted/${id}`).then(json)

export const getDashboard = (period = 'all') =>
  fetch(`${BASE}/leads/dashboard?period=${period}`).then(json)

export const removeLabel = (id, label) =>
  fetch(`${BASE}/leads/${id}/labels/${encodeURIComponent(label)}`, { method: 'DELETE' }).then(json)

export const sendBulkMessage = (payload) =>
  fetch(`${BASE}/bulk-message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(json)

export const getCampaigns = () =>
  fetch(`${BASE}/bulk-message/campaigns`).then(json)

export const getCampaignMessages = (id) =>
  fetch(`${BASE}/bulk-message/campaigns/${id}/messages`).then(json)

export const controlCampaign = (id, action) =>
  fetch(`${BASE}/bulk-message/campaigns/${id}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  }).then(json)

export const getAppointmentsByMonth = (year, month) =>
  fetch(`${BASE}/appointments?year=${year}&month=${month}`).then(json)

export const createAppointment = (data) =>
  fetch(`${BASE}/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

export const updateAppointment = (id, data) =>
  fetch(`${BASE}/appointments/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

export const deleteAppointment = (id) =>
  fetch(`${BASE}/appointments/${id}`, { method: 'DELETE' }).then(json)

// ── Cuidadores (Fluxo 1) ──
export const getCaregivers = () =>
  fetch(`${BASE}/caregivers`).then(json)

export const createCaregiver = (data) =>
  fetch(`${BASE}/caregivers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

export const updateCaregiver = (id, data) =>
  fetch(`${BASE}/caregivers/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

export const deleteCaregiver = (id) =>
  fetch(`${BASE}/caregivers/${id}`, { method: 'DELETE' }).then(json)
