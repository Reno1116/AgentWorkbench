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
}
