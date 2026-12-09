import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { PaneErrorBoundary } from './components/PaneErrorBoundary';
import { preloadVehicleAssets } from './scene/modelLoader';
import './styles.css';

preloadVehicleAssets();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Missing #root mount element');
}

createRoot(rootEl, {
  onUncaughtError: (error, errorInfo) => {
    console.error('[AegisQNX UncaughtError]', error, errorInfo.componentStack);
  },
  onCaughtError: (error, errorInfo) => {
    console.error('[AegisQNX CaughtError]', error, errorInfo.componentStack);
  },
}).render(
  <StrictMode>
    <PaneErrorBoundary paneName="AegisQNX Cockpit">
      <App />
    </PaneErrorBoundary>
  </StrictMode>,
);
