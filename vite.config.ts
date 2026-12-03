import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  base: './',
  build: {
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        // Keep the UI kit in its own chunk so app updates do not invalidate it
        manualChunks(id: string) {
          if (/node_modules[\\/](antd|@ant-design[\\/]icons)[\\/]/.test(id)) return 'antd'
        },
      },
    },
  },
  plugins: [
    react(),
  ],
})
