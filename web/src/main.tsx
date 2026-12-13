import { createRoot } from 'react-dom/client'
import App from './App'
import { initAppearance } from './theme/appearance'
import './styles/tokens.css'
import './styles/app.css'

initAppearance()
const root = createRoot(document.getElementById('root')!)
if (import.meta.env.DEV && new URLSearchParams(window.location.search).get('gallery') === '1') {
  void import('./dev/Gallery').then(({ Gallery }) => root.render(<Gallery />))
} else {
  root.render(<App />)
  const build = document.querySelector<HTMLMetaElement>('meta[name="workbench-build"]')?.content
  if (build && !new URLSearchParams(location.search).has('desktop')) {
    const original = document.title
    const check = async () => {
      try {
        const response = await fetch('/api/health', { cache: 'no-store' })
        const next = await response.json()
        if (next.app === 'agent-dialogue') document.title = next.build && next.build !== build
          ? '新版可用，请保存后刷新 · AgentWorkbench' : original
      } catch { /* A version switch briefly releases the listener. */ }
    }
    window.addEventListener('focus', check)
    window.setInterval(check, 30000)
  }
}
