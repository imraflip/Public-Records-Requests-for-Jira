import React from 'react';
import ReactDOM from 'react-dom/client';
import '@atlaskit/css-reset';
import { view } from '@forge/bridge';
import App from './App';
import './styles/tokens.css';

async function bootstrap(): Promise<void> {
  try {
    await view.theme.enable();
  } catch {
    // Running outside a Forge host iframe (e.g., local preview or automated browser tests).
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
