import React from 'react'
import ReactDOM from 'react-dom/client'

const demo = import.meta.env.VITE_COURIER_DEMO_ENABLED !== 'false' && new URLSearchParams(window.location.search).get('demo') === '1'
const root = ReactDOM.createRoot(document.getElementById('root')!)

async function start() {
  if (demo) {
    const [{ default: DemoApp }] = await Promise.all([import('./DemoApp'), import('./demo-styles.css')])
    root.render(<React.StrictMode><div role="note" style={{ background: '#fff4d8', color: '#624819', padding: '8px', textAlign: 'center', fontSize: '12px' }} dir="rtl">فقط پیش‌نمایش فیگما · داده‌ها و عملیات نمایشی هستند؛ اتصال API وجود ندارد.</div><DemoApp /></React.StrictMode>)
    return
  }
  const [{ default: App }] = await Promise.all([import('./App'), import('./styles.css')])
  root.render(<React.StrictMode><App /></React.StrictMode>)
}

void start()

if (!demo && import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL }).catch(error => {
      console.error('Mono Courier service worker registration failed', error)
    })
  }, { once: true })
}
