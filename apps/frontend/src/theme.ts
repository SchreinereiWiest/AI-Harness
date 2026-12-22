export type Theme = 'light' | 'dark'
export const themeKey = 'harness-theme'

export function initTheme() {
  const stored = localStorage.getItem(themeKey)
  const theme = stored === 'light' || stored === 'dark'
    ? stored
    : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  document.documentElement.dataset.theme = theme
}

