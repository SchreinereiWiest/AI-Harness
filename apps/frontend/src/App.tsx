import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom'
import { AuthProvider } from './auth/AuthProvider'
import { useAuth } from './auth/context'
import { AppShell } from './components/AppShell'
import { EmptyState, ErrorState, LoadingState } from './components/States'
import { placeholders } from './navigation'
import { Assistant } from './pages/Assistant'
import { Tasks } from './pages/Tasks'
import { Compute } from './pages/Compute'
import { Integrations } from './pages/Integrations'
import { Login } from './pages/Login'
import { Models } from './pages/Models'
import { Overview } from './pages/Overview'
import { Settings } from './pages/Settings'

function ProtectedRoutes() {
  const { session, reload } = useAuth()
  const { pathname, search, hash } = useLocation()
  if (session.status === 'guest') {
    return <Navigate to="/anmelden" replace state={{ from: pathname + search + hash }} />
  }
  if (session.status === 'authenticated') return <Outlet />
  return (
    <main className="login-page">
      <section className="panel login-panel">
        {session.status === 'loading'
          ? <LoadingState label="Sitzung wird geprüft …" />
          : <ErrorState error={session.error} retry={reload} />}
      </section>
    </main>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path="/anmelden" element={<Login />} />
          <Route element={<ProtectedRoutes />}>
            <Route element={<AppShell />}>
              <Route index element={<Overview />} />
              <Route path="/assistant" element={<Assistant />} />
              <Route path="/aufgaben" element={<Tasks />} />
              <Route path="/compute" element={<Compute />} />
              <Route path="/modelle" element={<Models />} />
              <Route path="/integrationen" element={<Integrations />} />
              <Route path="/einstellungen" element={<Settings />} />
              {placeholders.map(({ to, label }) => (
                <Route key={to} path={to} element={
                  <>
                    <div className="page-heading"><h1>{label}</h1></div>
                    <EmptyState title="Noch nicht implementiert">
                      Dieser Bereich wird in einem späteren Meilenstein ergänzt.
                    </EmptyState>
                  </>
                } />
              ))}
              <Route path="*" element={<EmptyState title="Seite nicht gefunden">Wähle einen Bereich in der Navigation.</EmptyState>} />
            </Route>
          </Route>
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  )
}
