import { useEffect, useState } from 'react'

type InstallPrompt = Event & { prompt(): Promise<unknown> }
let prompt: InstallPrompt | undefined

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    prompt = event as InstallPrompt
    window.dispatchEvent(new Event('harness-install-ready'))
  })
  window.addEventListener('appinstalled', () => {
    prompt = undefined
    window.dispatchEvent(new Event('harness-install-ready'))
  })
}

export function InstallApp() {
  const [available, setAvailable] = useState(Boolean(prompt))
  useEffect(() => {
    const refresh = () => setAvailable(Boolean(prompt))
    window.addEventListener('harness-install-ready', refresh)
    return () => window.removeEventListener('harness-install-ready', refresh)
  }, [])
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  if (matchMedia('(display-mode: standalone)').matches || (!available && !ios)) return null
  return <section className="panel settings-panel"><h2>App installieren</h2>
    {available ? <button className="button primary" onClick={() => {
      const current = prompt
      prompt = undefined
      setAvailable(false)
      void current?.prompt().catch(() => undefined)
    }}>AI Harness installieren</button> : <p>Öffne in Safari das Teilen-Menü und wähle „Zum Home-Bildschirm“.</p>}
  </section>
}
