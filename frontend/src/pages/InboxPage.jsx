import { useCallback, useEffect, useRef, useState } from 'react'
import { MessageCircle, Wifi, WifiOff, X, ExternalLink, Bell, BellOff, Check } from 'lucide-react'
import ConversationList from '../components/inbox/ConversationList'
import ChatThread from '../components/inbox/ChatThread'
import ContactPanel from '../components/inbox/ContactPanel'
import LeadModal from '../components/LeadModal'
import {
  getInbox, getLead, getConversation, toggleAi, updateStage, getMediaList,
  sendManualMessage, sendManualMedia, sendManualAudio, sendInboxFile, markConversationRead,
} from '../services/api'
import { getSocket, setOpenInboxLead } from '../utils/realtime'
import { SOUND_OPTIONS, getSoundPref, setSoundPref, playNotify } from '../utils/notifySound'
import { COLUMNS as columns } from '../data/mockData'
import { mapMessage, blobToBase64 } from '../utils/chatMessages'

const PAGE_SIZE = 40
const MAX_FILE_BYTES = 7 * 1024 * 1024

// Inbox estilo WhatsApp Web: lista de conversas | conversa | dados do contato.
// Usa os mesmos endpoints do chat do card do Kanban; o Kanban continua igual.
export default function InboxPage() {
  const [rows, setRows] = useState([])
  const [hasMore, setHasMore] = useState(false)
  const [loadingList, setLoadingList] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [stage, setStage] = useState('')

  const [selected, setSelected] = useState(null) // linha da lista + dados completos do lead
  const [messages, setMessages] = useState([])
  const [aiEnabled, setAiEnabled] = useState(true)
  const [loadingThread, setLoadingThread] = useState(false)
  const [panelOpen, setPanelOpen] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 1280)
  const [detailsLead, setDetailsLead] = useState(null)

  const [pendingFile, setPendingFile] = useState(null)
  const [composerError, setComposerError] = useState('')
  const [mediaList, setMediaList] = useState([])
  const [preview, setPreview] = useState(null)
  const [connected, setConnected] = useState(() => getSocket().connected)
  const [soundPref, setSoundPrefState] = useState(getSoundPref)
  const [soundMenuOpen, setSoundMenuOpen] = useState(false)

  const selectedRef = useRef(null)
  selectedRef.current = selected
  const rowsRef = useRef([])
  rowsRef.current = rows
  const listQueryRef = useRef({ search: '', filter: 'all', stage: '' })
  listQueryRef.current = { search: debouncedSearch, filter, stage }

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 300)
    return () => clearTimeout(t)
  }, [search])

  const loadList = useCallback(async (offset = 0) => {
    offset === 0 ? setLoadingList(true) : setLoadingMore(true)
    try {
      const res = await getInbox({ search: debouncedSearch, filter, stage, offset, limit: PAGE_SIZE })
      setRows(prev => (offset === 0 ? res.data : [...prev, ...res.data.filter(r => !prev.some(p => p.id === r.id))]))
      setHasMore(res.hasMore)
    } catch {
      if (offset === 0) setRows([])
    } finally {
      setLoadingList(false)
      setLoadingMore(false)
    }
  }, [debouncedSearch, filter, stage])

  useEffect(() => { loadList(0) }, [loadList])

  // Mensagens antigas só têm "[mídia: nome]" no texto — a URL vem do catálogo.
  useEffect(() => {
    if (mediaList.length > 0) return
    if (!messages.some(m => !m.mediaUrl && /^\[mídia: /.test(m.content || ''))) return
    getMediaList().then(setMediaList).catch(() => {})
  }, [messages, mediaList.length])

  function patchRow(id, patch) {
    setRows(prev => prev.map(r => (r.id === id ? { ...r, ...patch } : r)))
  }

  async function openConversation(row) {
    if (selectedRef.current?.id === row.id) return
    setSelected(row)
    setMessages([])
    setPendingFile(null)
    setComposerError('')
    setLoadingThread(true)
    setAiEnabled(row.aiEnabled ?? true)
    if (row.unread) markRead(row.id)
    try {
      const [conv, lead] = await Promise.all([getConversation(row.id), getLead(row.id).catch(() => null)])
      if (selectedRef.current?.id !== row.id) return
      setMessages((conv?.messages ?? []).map(mapMessage))
      setAiEnabled(conv?.aiEnabled ?? true)
      patchRow(row.id, { aiEnabled: conv?.aiEnabled ?? true })
      if (lead) setSelected(s => (s?.id === row.id ? { ...s, ...lead } : s))
    } finally {
      if (selectedRef.current?.id === row.id) setLoadingThread(false)
    }
  }

  function markRead(id) {
    patchRow(id, { unread: false, unreadCount: 0 })
    markConversationRead(id).catch(() => {})
  }

  // Conversa aberta com a aba visível não fica "não lida"; ao voltar pra aba, marca como lida.
  useEffect(() => {
    const id = selected?.id ?? null
    setOpenInboxLead(id)
    if (!id) return
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      const row = rowsRef.current.find(r => r.id === id)
      if (row?.unread) markRead(id)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      setOpenInboxLead(null)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [selected?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  function rowFitsList(row) {
    const q = listQueryRef.current
    if (q.search) return false
    if (q.stage && row.stage !== q.stage) return false
    if (q.filter === 'awaiting') return row.lastMessageDirection === 'inbound'
    if (q.filter === 'unread') return !!row.unread
    if (q.filter === 'ai_off') return row.aiEnabled === false
    if (q.filter === 'ai_on') return row.aiEnabled !== false
    return true
  }

  // --- Tempo real ---
  useEffect(() => {
    const socket = getSocket()
    const onConnect = () => setConnected(true)
    const onDisconnect = () => setConnected(false)
    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)

    const onMessage = ({ leadId, message, aiEnabled: convAi }) => {
      const m = mapMessage(message)
      const inbound = message.direction === 'inbound'
      const openHere = selectedRef.current?.id === leadId && document.visibilityState === 'visible'
      if (inbound && openHere) markConversationRead(leadId).catch(() => {})
      if (selectedRef.current?.id === leadId) {
        setMessages(prev => {
          if (prev.some(x => x.id === m.id)) return prev
          // Troca a mensagem otimista (enviada daqui) pela gravada no banco.
          const tempIdx = m.sender === 'operator' ? prev.findIndex(x => x.temp && x.content === m.content) : -1
          if (tempIdx >= 0) return prev.map((x, i) => (i === tempIdx ? m : x))
          return [...prev, m]
        })
      }
      const summary = {
        lastContent: m.content?.slice(0, 200), lastType: m.mediaType, lastSender: message.sender,
        lastMessageAt: message.createdAt, lastMessageDirection: message.direction,
        ...(typeof convAi === 'boolean' ? { aiEnabled: convAi } : {}),
      }
      setRows(prev => {
        const existing = prev.find(r => r.id === leadId)
        if (!existing) {
          getLead(leadId).then(lead => {
            const row = {
              id: lead.id, name: lead.name, phone: lead.phone, stage: lead.stage, labels: lead.labels,
              ...summary, unread: inbound, unreadCount: inbound ? 1 : 0,
            }
            if (!rowFitsList(row)) return
            setRows(p => (p.some(r => r.id === leadId) ? p : [row, ...p]))
          }).catch(() => {})
          return prev
        }
        // Mensagem do cliente soma no "não lida" (a não ser que a conversa esteja aberta na tela);
        // resposta da IA/operador zera.
        const unreadPatch = inbound
          ? (openHere ? { unread: false, unreadCount: 0 } : { unread: true, unreadCount: (existing.unreadCount || 0) + 1 })
          : { unread: false, unreadCount: 0 }
        const updated = { ...existing, ...summary, ...unreadPatch }
        const rest = prev.filter(r => r.id !== leadId)
        // Respondeu uma conversa no filtro "Aguardando": ela sai da lista.
        const q = listQueryRef.current
        if (q.filter === 'awaiting' && updated.lastMessageDirection !== 'inbound' && selectedRef.current?.id !== leadId) return rest
        return [updated, ...rest]
      })
    }
    socket.on('message:new', onMessage)

    const onRead = ({ leadId }) => patchRow(leadId, { unread: false, unreadCount: 0 })
    socket.on('conversation:read', onRead)

    const onLeadUpdated = (lead) => {
      const patch = { name: lead.name, stage: lead.stage, labels: lead.labels }
      setRows(prev => prev.map(r => (r.id === lead.id ? { ...r, ...patch } : r)))
      if (selectedRef.current?.id === lead.id) setSelected(s => ({ ...s, ...lead }))
    }
    socket.on('lead:updated', onLeadUpdated)

    const onLeadDeleted = (leadId) => {
      setRows(prev => prev.filter(r => r.id !== leadId))
      if (selectedRef.current?.id === leadId) setSelected(null)
    }
    socket.on('lead:deleted', onLeadDeleted)

    return () => {
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
      socket.off('message:new', onMessage)
      socket.off('conversation:read', onRead)
      socket.off('lead:updated', onLeadUpdated)
      socket.off('lead:deleted', onLeadDeleted)
    }
  }, [])

  function chooseSound(key) {
    setSoundPref(key)
    setSoundPrefState(key)
    setSoundMenuOpen(false)
    if (key !== 'off') playNotify() // toca uma vez pra pessoa ouvir como fica
  }

  // --- Ações ---
  async function handleToggleAi(next) {
    if (!selected) return
    const id = selected.id
    setAiEnabled(next)
    patchRow(id, { aiEnabled: next })
    try {
      await toggleAi(id, next)
    } catch {
      setAiEnabled(!next)
      patchRow(id, { aiEnabled: !next })
    }
  }

  async function handleStageChange(nextStage) {
    if (!selected) return
    const before = selected.stage
    setSelected(s => ({ ...s, stage: nextStage }))
    patchRow(selected.id, { stage: nextStage })
    try {
      await updateStage(selected.id, nextStage)
    } catch {
      setSelected(s => ({ ...s, stage: before }))
      patchRow(selected.id, { stage: before })
    }
  }

  function handleLeadChange(lead) {
    setSelected(s => ({ ...s, ...lead }))
    patchRow(lead.id, { name: lead.name, labels: lead.labels })
  }

  // Mensagem otimista: aparece na hora; o evento message:new troca pela gravada no banco.
  async function sendOptimistic(temp, send) {
    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const leadId = selected.id
    setMessages(prev => [...prev, { id: tempId, sender: 'operator', temp: true, pending: true, createdAt: new Date().toISOString(), ...temp }])
    setComposerError('')
    try {
      const res = await send()
      if (selectedRef.current?.id !== leadId) return
      setMessages(prev => {
        if (res?.message) {
          const real = mapMessage(res.message)
          if (prev.some(x => x.id === real.id)) return prev.filter(x => x.id !== tempId)
          return prev.map(x => (x.id === tempId ? real : x))
        }
        return prev.map(x => (x.id === tempId ? { ...x, pending: false } : x))
      })
    } catch (err) {
      setMessages(prev => prev.map(x => (x.id === tempId ? { ...x, pending: false, failed: true } : x)))
      setComposerError(err?.message || 'Não foi possível enviar.')
    }
  }

  function handleSendText(text) {
    const phone = selected.phone
    sendOptimistic({ content: text }, () => sendManualMessage(phone, text))
  }

  function handleSendCatalog(media) {
    const phone = selected.phone
    const isVideo = media.mimeType?.startsWith('video/')
    const isPdf = media.mimeType === 'application/pdf'
    sendOptimistic(
      { content: isPdf ? `[documento: ${media.name}.pdf]` : `[mídia: ${media.name}]`, mediaType: isPdf ? 'document' : isVideo ? 'video' : 'image', mediaUrl: media.url },
      () => sendManualMedia(phone, media.id),
    )
  }

  function handleSendAudio(blob, mimeType) {
    const phone = selected.phone
    sendOptimistic(
      { content: '[áudio]', mediaType: 'audio', mediaUrl: URL.createObjectURL(blob) },
      async () => sendManualAudio(phone, await blobToBase64(blob), mimeType),
    )
  }

  function handlePickFile(file) {
    if (!file) return
    if (file.size > MAX_FILE_BYTES) { setComposerError('Arquivo muito grande (máx. 7 MB)'); return }
    setComposerError('')
    const visual = file.type.startsWith('image/') || file.type.startsWith('video/')
    setPendingFile({ file, previewUrl: visual ? URL.createObjectURL(file) : null })
  }

  function handleSendFile(file, caption) {
    const leadId = selected.id
    const type = file.type.startsWith('image/') ? 'image' : file.type.startsWith('video/') ? 'video' : 'document'
    const marker = type === 'image' ? '[imagem]' : type === 'video' ? '[vídeo]' : `[documento: ${file.name}]`
    setPendingFile(null)
    sendOptimistic(
      { content: caption ? `${marker} ${caption}` : marker, mediaType: type, mediaUrl: URL.createObjectURL(file) },
      async () => sendInboxFile(leadId, await blobToBase64(file), file.type || 'application/octet-stream', file.name, caption),
    )
  }

  return (
    <div className="h-[100dvh] flex flex-col overflow-hidden bg-white">
      <div className="h-12 shrink-0 px-4 border-b border-gray-200 flex items-center gap-2">
        <MessageCircle className="w-5 h-5 text-zelar-brown" />
        <span className="text-sm font-semibold text-gray-800">Inbox</span>
        <div className="ml-auto relative">
          <button
            onClick={() => setSoundMenuOpen(v => !v)}
            title="Som de mensagem nova"
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium transition ${
              soundPref === 'off' ? 'bg-gray-100 text-gray-500 hover:bg-gray-200' : 'bg-zelar-brown-50 text-zelar-brown-800 hover:bg-zelar-brown-100'
            }`}
          >
            {soundPref === 'off' ? <BellOff className="w-3.5 h-3.5" /> : <Bell className="w-3.5 h-3.5" />}
            <span className="hidden sm:inline">{soundPref === 'off' ? 'Som desligado' : soundPref === 'ai_off' ? 'Som: IA desligada' : 'Som ligado'}</span>
          </button>
          {soundMenuOpen && (
            <div className="absolute right-0 top-full mt-1.5 w-64 bg-white border border-gray-200 rounded-xl shadow-xl py-1.5 z-30">
              <p className="px-3 pt-1 pb-1.5 text-[11px] text-gray-400">Tocar som quando chegar mensagem de cliente:</p>
              {SOUND_OPTIONS.map(o => (
                <button key={o.key} onClick={() => chooseSound(o.key)} className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 text-left">
                  <span className="w-4">{soundPref === o.key && <Check className="w-4 h-4 text-zelar-brown" />}</span>
                  {o.label}
                </button>
              ))}
              <p className="px-3 pt-1.5 pb-1 text-[11px] text-gray-400 border-t border-gray-100 mt-1">Vale para este navegador e toca em qualquer tela do sistema.</p>
            </div>
          )}
        </div>
        <span
          title={connected ? 'Mensagens chegando ao vivo' : 'Reconectando…'}
          className={`flex items-center gap-1 text-[11px] font-medium ${connected ? 'text-emerald-600' : 'text-gray-400'}`}
        >
          {connected ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
          {connected ? 'Ao vivo' : 'Offline'}
        </span>
      </div>

      <div className="flex-1 flex min-h-0">
        <ConversationList
          className={selected ? 'hidden md:flex' : 'flex'}
          rows={rows}
          selectedId={selected?.id}
          onSelect={openConversation}
          search={search}
          onSearch={setSearch}
          filter={filter}
          onFilter={setFilter}
          stage={stage}
          onStage={setStage}
          columns={columns}
          loading={loadingList}
          hasMore={hasMore}
          loadingMore={loadingMore}
          onLoadMore={() => loadList(rows.length)}
         
        />

        {selected ? (
          <>
            <ChatThread
              key={selected.id}
              className={panelOpen ? 'hidden lg:flex' : 'flex'}
              contact={selected}
              messages={messages}
              loading={loadingThread}
              aiEnabled={aiEnabled}
              onToggleAi={handleToggleAi}
              onBack={() => setSelected(null)}
              panelOpen={panelOpen}
              onTogglePanel={() => setPanelOpen(v => !v)}
              mediaList={mediaList}
              onPreview={setPreview}
             
              columns={columns}
              composerProps={{
                onSendText: handleSendText,
                onSendCatalog: handleSendCatalog,
                onSendAudio: handleSendAudio,
                onSendFile: handleSendFile,
                onPickFile: handlePickFile,
                pendingFile,
                setPendingFile,
                error: composerError,
              }}
            />
            {panelOpen && (
              <ContactPanel
                key={`panel-${selected.id}`}
                lead={selected}
                aiEnabled={aiEnabled}
                onToggleAi={handleToggleAi}
                onStageChange={handleStageChange}
                onLeadChange={handleLeadChange}
                onOpenDetails={() => setDetailsLead(selected)}
                onClose={() => setPanelOpen(false)}
                columns={columns}
               
              />
            )}
          </>
        ) : (
          <section className="hidden md:flex flex-1 flex-col items-center justify-center bg-[#f0f2f5] text-gray-500 gap-3 border-b-4 border-zelar-brown-400">
            <div className="w-16 h-16 rounded-2xl bg-white flex items-center justify-center shadow-sm">
              <MessageCircle className="w-8 h-8 text-zelar-brown-400" />
            </div>
            <p className="text-base font-medium text-gray-600">Selecione uma conversa</p>
            <p className="text-sm">Escolha um contato à esquerda para ler e responder.</p>
          </section>
        )}
      </div>

      {detailsLead && <LeadModal lead={detailsLead} onClose={() => setDetailsLead(null)} />}

      {preview && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/80" onClick={() => setPreview(null)}>
          <button onClick={() => setPreview(null)} className="absolute top-4 right-4 p-2 rounded-full bg-white/10 hover:bg-white/20 text-white" title="Fechar">
            <X className="w-5 h-5" />
          </button>
          <a
            href={preview.url}
            target="_blank"
            rel="noreferrer"
            onClick={e => e.stopPropagation()}
            className="absolute top-4 right-16 flex items-center gap-1.5 px-3 py-2 rounded-full bg-white/10 hover:bg-white/20 text-white text-sm"
          >
            <ExternalLink className="w-4 h-4" /> Abrir original
          </a>
          <img src={preview.url} alt="Foto ampliada" onClick={e => e.stopPropagation()} className="max-h-[90vh] max-w-[95vw] rounded-lg object-contain" />
        </div>
      )}
    </div>
  )
}
