import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './theme/tokens.css';
import './theme/chrome.css';

// Default to the CS2 (2006) skin; the Window > Theme menu can switch to Modern.
document.documentElement.setAttribute('data-theme', 'cs2');

// Offline/installable (PWA): cache the app locally after first load. Production +
// http(s) only — never in dev, and irrelevant under file:// (portable/desktop builds).
if (import.meta.env.PROD && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      /* offline caching is best-effort */
    });
  });
}

// StrictMode intentionally omitted: the canvas engine / interaction controller / pointer
// listeners are imperative singletons whose double-mount under StrictMode causes
// duplicate-listener churn. Effects are written to clean up; production builds are unaffected.
ReactDOM.createRoot(document.getElementById('root')!).render(<App />);
