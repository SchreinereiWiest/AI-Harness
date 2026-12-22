import { Moon, Sun } from 'lucide-react'
import { useState } from 'react'

import { themeKey, type Theme } from '../theme'

export function ThemeToggle() {
  const [theme, setTheme] = useState(document.documentElement.dataset.theme as Theme)
  const target = theme === 'dark' ? 'light' : 'dark'
  const label = target === 'dark' ? 'Dunkles Design aktivieren' : 'Helles Design aktivieren'
  return (
    <button className="button icon-button" type="button" onClick={() => {
      document.documentElement.dataset.theme = target
      localStorage.setItem(themeKey, target)
      setTheme(target)
    }} aria-label={label} title={label}>
      {theme === 'dark' ? <Sun size={18} aria-hidden /> : <Moon size={18} aria-hidden />}
    </button>
  )
}
