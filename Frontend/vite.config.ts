import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
export default defineConfig({
  plugins: [vue()],
  server: { proxy: { '/api': process.env.ETHVIS_API_ORIGIN || 'http://127.0.0.1:3001' } },
  preview: { proxy: { '/api': process.env.ETHVIS_API_ORIGIN || 'http://127.0.0.1:3001' } },
})
