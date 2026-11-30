import { useState, useEffect } from 'react'
import { Link, useLocation, Outlet } from 'react-router-dom'
import { ChevronLeft, ChevronRight, LayoutDashboard, Send, LogOut, Settings, Image, Calendar, Trash2, BarChart2, Bell, MessageCircle } from 'lucide-react'
import zelarLogo from '../assets/zelar-logo.jpg'
import { getInboxUnreadCount } from '../services/api'
import { getSocket, closeSocket, isLeadOpenOnScreen } from '../utils/realtime'
import { getSoundPref, playNotify } from '../utils/notifySound'

// Número de conversas não lidas + som de mensagem nova, em qualquer tela do CRM.
// O número também vai pro título da aba: "(3) Zelar".
function useInboxNotifications() {
  const [unread, setUnread] = useState(0)

  useEffect(() => {
    let timer = null
    const refresh = () => getInboxUnreadCount().then(r => setUnread(r?.count ?? 0)).catch(() => {})
    const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(refresh, 1200) }
    refresh()
    const socket = getSocket()
    const onMessage = ({ leadId, message, aiEnabled }) => {
      refreshSoon()
      if (message?.direction !== 'inbound' || isLeadOpenOnScreen(leadId)) return
      const pref = getSoundPref()
      if (pref === 'all' || (pref === 'ai_off' && aiEnabled === false)) playNotify()
    }
    socket.on('message:new', onMessage)
    socket.on('conversation:read', refreshSoon)
    socket.on('connect', refresh)
    return () => {
      clearTimeout(timer)
      socket.off('message:new', onMessage)
      socket.off('conversation:read', refreshSoon)
      socket.off('connect', refresh)
    }
  }, [])

  useEffect(() => {
    const base = document.title.replace(/^\(\d+\+?\) /, '')
    document.title = unread > 0 ? `(${unread > 99 ? '99+' : unread}) ${base}` : base
  }, [unread])

  // Sair da conta derruba a conexão compartilhada.
  useEffect(() => () => closeSocket(), [])

  return unread
}

export default function Layout({ onLogout }) {
  const [collapsed, setCollapsed] = useState(false)
  const inboxUnread = useInboxNotifications()
  const location = useLocation()

  const navItems = [
    { icon: LayoutDashboard, label: 'Kanban', path: '/' },
    { icon: MessageCircle, label: 'Inbox', path: '/inbox', badge: inboxUnread },
    { icon: BarChart2, label: 'Dashboard', path: '/dashboard' },
    { icon: Calendar, label: 'Calendário', path: '/calendar' },
    { icon: Send, label: 'Envio em Massa', path: '/mass-message' },
    { icon: Image, label: 'Mídias', path: '/media' },
    { icon: Trash2, label: 'Leads Excluídos', path: '/deleted-leads' },
    { icon: Settings, label: 'Configurações', path: '/settings' },
  ]

  const isActive = (path) => location.pathname === path

  return (
    <div className="flex min-h-screen bg-zelar-cream">
      {/* Sidebar */}
      <aside className={`${
        collapsed ? 'w-16' : 'w-56'
      } bg-white border-r border-gray-100 flex flex-col transition-all duration-200 sticky top-0 h-screen z-40`}>

        {/* Header do Sidebar */}
        <div className="p-4 border-b border-gray-100 flex items-center justify-between">
          {!collapsed && (
            <div className="flex items-center gap-2">
              <img src={zelarLogo} alt="Zelar" className="h-10 w-auto object-contain" />
            </div>
          )}
          <button
            onClick={() => setCollapsed(!collapsed)}
            className="p-1 hover:bg-gray-100 rounded transition text-gray-400"
            title={collapsed ? 'Expandir' : 'Recolher'}
          >
            {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
          </button>
        </div>

        {/* Navigation */}
        <nav className="flex-1 p-3 space-y-2">
          {navItems.map(item => {
            const Icon = item.icon
            const badge = item.badge > 0 ? (item.badge > 99 ? '99+' : String(item.badge)) : null
            return (
              <Link
                key={item.path}
                to={item.path}
                className={`flex items-center gap-3 px-3 py-2 rounded transition ${
                  isActive(item.path)
                    ? 'bg-zelar-brown text-white'
                    : 'text-gray-600 hover:bg-gray-100'
                }`}
                title={collapsed ? item.label : ''}
              >
                <span className="relative flex-shrink-0">
                  <Icon className="w-5 h-5" />
                  {badge && collapsed && <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-green-500 ring-2 ring-white" />}
                </span>
                {!collapsed && <span className="text-sm font-medium flex-1">{item.label}</span>}
                {!collapsed && badge && (
                  <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-green-500 text-white text-[11px] font-bold flex items-center justify-center">{badge}</span>
                )}
              </Link>
            )
          })}
        </nav>

        {/* Footer */}
        <div className="p-3 border-t border-gray-100 space-y-1">
          <Link
            to="/alert-rules"
            className={`flex items-center gap-3 px-3 py-2 rounded transition ${
              location.pathname === '/alert-rules'
                ? 'bg-zelar-brown text-white'
                : 'text-gray-500 hover:bg-gray-100'
            }`}
            title={collapsed ? 'Regras de Alertas' : ''}
          >
            <Bell className="w-5 h-5 flex-shrink-0" />
            {!collapsed && <span className="text-sm font-medium">Regras de Alertas</span>}
          </Link>
          <button
            onClick={onLogout}
            className="w-full flex items-center gap-3 px-3 py-2 text-red-600 hover:bg-red-50 rounded transition text-sm font-medium"
            title={collapsed ? 'Sair' : ''}
          >
            <LogOut className="w-5 h-5 flex-shrink-0" />
            {!collapsed && <span>Sair</span>}
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 overflow-auto">
        <Outlet />
      </main>
    </div>
  )
}
