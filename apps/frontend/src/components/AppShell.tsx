import { Activity, ArrowLeftRight, ChevronLeft, LogOut, Menu, PanelsTopLeft, Settings } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth/context'
import { usePolling } from '../hooks/usePolling'
import { adminNavigation, rememberWorkspace, userNavigation } from '../navigation'
import { Brand } from './Brand'
import { Drawer } from './Drawer'
import { ErrorState } from './States'
import { Notifications } from './Notifications'
import { ThemeToggle } from './Theme'

export function AppShell({ admin = false }: { admin?: boolean }) {
  const location = useLocation()
  const navigate = useNavigate()
  const [online, setOnline] = useState(navigator.onLine)
  const { data: voice } = usePolling(api.voiceStatus, 12000)
  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update) }
  }, [])
  useEffect(() => {
    if (admin) return
    const keys = (event: KeyboardEvent) => {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.isComposing) return
      if (event.code === 'KeyT') { event.preventDefault(); void navigate('/aufgaben') }
      if (event.code === 'KeyV' && voice && (voice.stt || voice.tts)) {
        event.preventDefault()
        const query = new URLSearchParams(location.pathname === '/assistant' ? location.search : '')
        query.set('voice', '1')
        void navigate('/assistant?' + query)
      }
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [admin, location.pathname, location.search, navigate, voice])
  const { session, signOut } = useAuth()
  const [menuLocation, setMenuLocation] = useState<string>()
  const [collapsed, setCollapsed] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [error, setError] = useState<{ cause: unknown }>()
  const menuOpen = menuLocation === location.key
  const areas = admin ? adminNavigation : userNavigation
  const title = admin ? 'Administration' : 'Arbeitsplatz'
  const page = areas.find(({ to }) => to === location.pathname)
  const closeMenu = () => setMenuLocation(undefined)
  const loadActivity = useCallback((signal: AbortSignal) => api.activity(admin ? 'global' : 'own', signal), [admin])
  const { data: activity } = usePolling(loadActivity, 6000)
  const user = session.status === 'authenticated' ? session.user : undefined
  useEffect(() => { if (user) rememberWorkspace(user.id, admin) }, [user, admin])
  if (!user) return null

  async function logout() {
    setSigningOut(true)
    setError(undefined)
    try { await signOut() } catch (cause) { setError({ cause }) } finally { setSigningOut(false) }
  }

  const nav = <nav aria-label={admin ? 'Administration' : 'Arbeitsplatz'}>
    {areas.map(({ to, label, icon: Icon }) => <NavLink key={to} to={to} end onClick={closeMenu} title={label} aria-label={label}>
      <Icon size={19} aria-hidden /><span>{label}</span>
    </NavLink>)}
  </nav>
  const switcher = user.role === 'ADMIN' && <Link className="workspace-switch" to={admin ? '/assistant' : '/admin'}
    onClick={closeMenu} aria-label={admin ? 'Zum Arbeitsplatz wechseln' : 'Zur Administration wechseln'} title={admin ? 'Arbeitsplatz' : 'Administration'}>
    <ArrowLeftRight size={17} aria-hidden /><span>{admin ? 'Zum Arbeitsplatz' : 'Zur Administration'}</span>
  </Link>
  const account = <div className="sidebar-account">
    <span className="avatar" aria-hidden>{user.email[0].toUpperCase()}</span>
    <div className="account-details"><span title={user.email}>{user.email}</span><small>{admin ? 'Administration' : 'Persönlich'}</small></div>
    <button className="button icon-button" type="button" title="Abmelden" aria-label="Abmelden"
      disabled={signingOut} onClick={() => void logout()}><LogOut size={18} aria-hidden /></button>
  </div>
  const workView = !admin && location.pathname === '/assistant'

  return <div className={`app-shell ${admin ? 'admin-shell' : 'user-shell'} ${collapsed ? 'sidebar-collapsed' : ''} ${workView ? 'shell-chat' : ''}`}>
    <a className="skip-link" href="#main">Zum Inhalt</a>
    <aside className="sidebar">
      <div className="sidebar-brand"><Brand /><button type="button" className="button icon-button collapse-sidebar"
        aria-label={collapsed ? 'Navigation ausklappen' : 'Navigation einklappen'} onClick={() => setCollapsed(!collapsed)}>
        <ChevronLeft size={17} aria-hidden /></button></div>
      {nav}
      <div className="sidebar-bottom">{switcher}{account}</div>
    </aside>
    <Drawer title={title} open={menuOpen} onClose={closeMenu}>{nav}{switcher}{account}</Drawer>
    <div className="main-column">
      <header className="topbar">
        <button className="button icon-button mobile-menu" type="button" aria-label="Menü öffnen" aria-haspopup="dialog"
          aria-expanded={menuOpen} onClick={() => setMenuLocation(location.key)}><Menu size={21} aria-hidden /></button>
        <div className="topbar-title"><PanelsTopLeft size={16} aria-hidden /><span>{title}</span>{page && <span className="topbar-section">{page.label}</span>}</div>
        {activity && <Link className="activity-link" to={admin ? '/admin/aufgaben' : '/aufgaben'}
          aria-label={`${activity.active} aktiv, ${activity.waiting} wartend, ${activity.approval} zur Freigabe`}>
          <Activity size={17} aria-hidden /><span>{activity.approval ? `${activity.approval} ${activity.approval === 1 ? 'Freigabe' : 'Freigaben'}` :
            activity.active ? `${activity.active} aktiv` : activity.waiting ? `${activity.waiting} wartend` : 'Keine laufenden Aufgaben'}</span>
        </Link>}
        {!online && <span className="offline-indicator" role="status">Offline</span>}
        {!admin && <Notifications />}
        <ThemeToggle />
      </header>
      <main className={workView ? 'workspace-content chat-content' : 'workspace-content main-content'} id="main" tabIndex={-1}>
        {error && <ErrorState error={error.cause} retry={() => void logout()} />}
        <Outlet />
      </main>
      {!admin && <nav className="mobile-tabs" aria-label="Schnellnavigation">
        {userNavigation.slice(0, 2).map(({ to, label, icon: Icon }) =>
          <NavLink key={to} to={to}><Icon size={20} aria-hidden />{label}</NavLink>)}
        <NavLink to="/einstellungen"><Settings size={20} aria-hidden />Konto</NavLink>
      </nav>}
    </div>
  </div>
}
