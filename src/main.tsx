
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

import { ErrorBoundary } from './components/ErrorBoundary'
import { cleanStartLocalDataOnce } from './db/localDb'

async function bootstrap() {
  // Complete local cleanup BEFORE mounting the app and starting Firebase sync.
  await cleanStartLocalDataOnce()

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  )
}

bootstrap().catch((error) => {
  console.error('POS startup failed:', error)

  const root = document.getElementById('root')

  if (root) {
    root.innerText =
      'POS startup failed. Please check the browser console and contact support.'
  }
})
