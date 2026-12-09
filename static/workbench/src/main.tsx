import React from 'react';
import ReactDOM from 'react-dom/client';
import '@atlaskit/css-reset';
import App from './App';
import './styles/tokens.css';

function isEmbeddedIframe(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

async function bootstrap(): Promise<void> {
  if (isEmbeddedIframe()) {
    try {
      const { view } = await import('@forge/bridge');
      await view.theme.enable();
    } catch {
      // Running outside a Forge host iframe (e.g., local preview or automated browser tests).
    }
  }

  const rootElement = document.getElementById('root');
  if (!rootElement) {
    return;
  }

  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}

void bootstrap();
