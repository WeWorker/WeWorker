import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import { initializeBackendConnection } from './api/http.js'
import './index.css'
import './workspace-refresh.css'

import { applyTheme, initialTheme } from './hooks/useThemePreference.js'

// Apply the resolved palette before waiting for the backend or mounting React.
applyTheme(initialTheme())

initializeBackendConnection().then(() => {
  ReactDOM.createRoot(document.getElementById('root')).render(<App />)
}).catch(error => {
  console.error(error)
  document.getElementById('root').textContent = '无法连接本地服务，请重启 WeWorker。'
})
