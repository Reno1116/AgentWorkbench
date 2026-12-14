import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  base: '/',
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'trim-scrollbar-css-blank-lines',
      apply: 'build',
      transform(code, id) {
        // Vite 会把这段内联 CSS 的转义换行输出为真实换行，空行缩进会触发 git diff --check。
        if (id.endsWith('/react-remove-scroll-bar/dist/es2015/component.js')) {
          return code.replaceAll('\\n  \\n', '\\n\\n')
        }
      },
    },
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    outDir: '../public/workbench',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    sourcemap: false,
  },
})
