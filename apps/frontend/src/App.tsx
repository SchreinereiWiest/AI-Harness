import { lazy, Suspense } from 'react'
import { BrowserRouter, Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom'
import { AuthProvider } from './auth/AuthProvider'
import { useAuth } from './auth/context'
import { AppShell } from './components/AppShell'
import { EmptyState, ErrorState, LoadingState } from './components/States'
import { previousWorkspace } from './navigation'
import { Agents } from './pages/Agents'
import { Assistant } from './pages/Assistant'
import { Tasks } from './pages/Tasks'
import { Compute } from './pages/Compute'
import { Integrations } from './pages/Integrations'
import { Login } from './pages/Login'
import { Models } from './pages/Models'
import { Overview } from './pages/Overview'
import { Playground } from './pages/Playground'
import { Profiles } from './pages/Profiles'
import { Results } from './pages/Results'
import { Settings } from './pages/Settings'

const Security = lazy(() => import('./pages/Security').then(module => ({ default: module.Security })))

function ProtectedRoutes() {
  const { session, reload } = useAuth()
  const { pathname, search, hash } = useLocation()
  if (session.status === 'guest') return <Navigate to="/anmelden" replace state={{ from: pathname + search + hash }} />
  if (session.status === 'authenticated') return <Outlet key={`${session.user.id}:${session.user.role}`} />
  return <main className="login-page"><section className="panel login-panel">
    {session.status === 'loading' ? <LoadingState label="Sitzung wird geprüft …" /> : <ErrorState error={session.error} retry={reload} />}
  </section></main>
}

function AdminRoute() {
  const { session } = useAuth()
  if (session.status === 'authenticated' && session.user.role === 'ADMIN') return <AppShell key="admin" admin />
  return <main className="login-page"><section className="panel login-panel">
    <h1>Kein Zugriff</h1><p>Dieser Bereich ist für die Administration reserviert.</p>
    <Link className="button primary" to="/assistant">Zum Arbeitsplatz</Link>
  </section></main>
}

function Landing() {
  const { session } = useAuth()
  return <Navigate replace to={session.status === 'authenticated' && session.user.role === 'ADMIN' && previousWorkspace(session.user.id)
    ? '/admin' : '/assistant'} />
}

function Legacy({ to }: { to: string }) {
  const { search, hash } = useLocation()
  return <Navigate replace to={to + search + hash} />
}

function NotFound() {
  return <EmptyState title="Seite nicht gefunden"><Link className="text-link" to="/assistant">Zum Assistant</Link></EmptyState>
}

export default function App() {
  return <BrowserRouter><AuthProvider><Routes>
    <Route path="/anmelden" element={<Login />} />
    <Route element={<ProtectedRoutes />}>
      <Route index element={<Landing />} />
      <Route element={<AppShell key="user" />}>
        <Route path="assistant" element={<Assistant />} />
        <Route path="aufgaben" element={<Tasks scope="own" />} />
        <Route path="sprache" element={<Assistant voiceMode />} />
        <Route path="ergebnisse/:id" element={<Results />} />
        <Route path="einstellungen" element={<Settings />} />
      </Route>
      <Route path="admin" element={<AdminRoute />}>
        <Route index element={<Overview />} />
        <Route path="aufgaben" element={<Tasks scope="global" />} />
        <Route path="compute" element={<Compute />} />
        <Route path="modelle" element={<Models />} />
        <Route path="sicherheit" element={<Suspense fallback={<LoadingState />}><Security /></Suspense>} />
        <Route path="integrationen" element={<Integrations />} />
        <Route path="agents" element={<Agents />} />
        <Route path="einstellungen" element={<Settings admin />} />
        <Route path="profile" element={<Profiles />} />
        <Route path="playground" element={<Playground />} />
        <Route path="*" element={<NotFound />} />
      </Route>
      {['compute', 'modelle', 'integrationen', 'agents'].map((path) => <Route key={path} path={path} element={<Legacy to={`/admin/${path}`} />} />)}
      <Route element={<AppShell key="not-found" />}><Route path="*" element={<NotFound />} /></Route>
    </Route>
  </Routes></AuthProvider></BrowserRouter>
}
