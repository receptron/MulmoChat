import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  build: {
    outDir: 'dist/client',
  },
  server: {
    host: true,
    allowedHosts: ['.local'],
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        // Overwrite any supplied value with the actual client of this proxy.
        configure(proxy) {
          proxy.on('proxyReq', (outgoing, incoming) => {
            outgoing.setHeader('x-mulmo-vite-client', incoming.socket.remoteAddress ?? 'unknown')
          })
        },
        changeOrigin: true
      },
      // presentHtml pages, served by the API server for the View's iframe
      '/artifacts/html': {
        target: 'http://localhost:3001',
        changeOrigin: true
      }
    }
  }
})
