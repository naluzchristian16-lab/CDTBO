import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

import { ErrorBoundary } from './components/ErrorBoundary'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* ✅ FIX: Wrap entire app in ErrorBoundary to catch errors gracefully */}
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
