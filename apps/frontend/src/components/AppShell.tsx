import { LogOut, Menu, X } from 'lucide-react'
import { useState } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
import { useAuth } from '../auth/context'
import { navigation } from '../navigation'
import { Brand } from './Brand'
import { ErrorState } from './States'
import { ThemeToggle } from './Theme'

export function AppShell() {
  const location = useLocation()
  const { session, signOut } = useAuth()
  const [menuLocation, setMenuLocation] = useState<string>()
  const [signingOut, setSigningOut] = useState(false)
  const [error, setError] = useState<{ cause: unknown }>()
  const menuOpen = menuLocation === location.key
  const page = navigation.find(({ to }) => to === location.pathname)

  if (session.status !== 'authenticated') return null

  async function logout() {
    setSigningOut(true)
    setError(undefined)
    try {
      await signOut()
    } catch (cause) {
      setError({ cause })
    } finally {
      setSigningOut(false)
    }
  }

  return (
    <div className="app-shell">
      <aside className={menuOpen ? 'sidebar sidebar-open' : 'sidebar'} id="sidebar">
        <Brand />
        <nav aria-label="Hauptnavigation">
          {navigation.map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to} end onClick={() => setMenuLocation(undefined)}>
              <Icon size={18} aria-hidden />
              {label}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-account">
          <span className="avatar" aria-hidden>{session.user.email[0].toUpperCase()}</span>
          <div className="account-details">
            <span title={session.user.email}>{session.user.email}</span>
            <small>{session.user.role === 'ADMIN' ? 'Administrator' : 'Benutzer'}</small>
          </div>
          <button className="button icon-button" type="button" title="Abmelden" aria-label="Abmelden"
            disabled={signingOut} onClick={() => void logout()}>
            <LogOut size={17} aria-hidden />
          </button>
        </div>
      </aside>

      <div className="main-column">
        <header className="topbar">
          <button className="button icon-button mobile-menu" type="button"
            aria-label={menuOpen ? 'Menü schließen' : 'Menü öffnen'}
            aria-controls="sidebar" aria-expanded={menuOpen}
            onClick={() => setMenuLocation(menuOpen ? undefined : location.key)}>
            {menuOpen ? <X size={20} aria-hidden /> : <Menu size={20} aria-hidden />}
          </button>
          <div className="topbar-title">{page?.label ?? 'AI Harness'}</div>
          <ThemeToggle />
        </header>
        <main className="main-content" id="main">
          {error && <ErrorState error={error.cause} retry={() => void logout()} />}
          <Outlet />
        </main>
      </div>
    </div>
  )
}
