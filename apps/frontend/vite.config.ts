import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const workspace = fileURLToPath(new URL('../../', import.meta.url))

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, workspace, ['APP_ORIGIN', 'DEV_API_TARGET', 'DEV_FRONTEND_HOST'])
  const hostname = new URL(env.APP_ORIGIN || 'http://localhost:5175').hostname

  return {
    plugins: [react(), tailwindcss()],
    envDir: false,
    envPrefix: 'HARNESS_PUBLIC_',
    server: {
      host: env.DEV_FRONTEND_HOST || '127.0.0.1',
      port: 5175,
      strictPort: true,
      allowedHosts: [hostname],
      proxy: {
        '/api': {
          target: env.DEV_API_TARGET || 'http://127.0.0.1:5100',
          changeOrigin: true,
        },
      },
    },
  }
})
