import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';

declare global {
  interface Window {
    BentoVaultBars?: { postMessage(theme: 'light' | 'dark'): void };
  }
}

// The patched Android host already sizes the WebView inside all four safe edges.
if (window.BentoVaultBars) {
  document.documentElement.classList.add('native-insets');
  window.BentoVaultBars.postMessage('light'); // Initial loading and onboarding surface.
}

createRoot(document.getElementById('root')!).render(<App />);
