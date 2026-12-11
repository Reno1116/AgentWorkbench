import { createRoot } from 'react-dom/client'
import App from './App'
import { initAppearance } from './theme/appearance'
import './styles/tokens.css'
import './styles/app.css'

initAppearance()
createRoot(document.getElementById('root')!).render(<App />)
