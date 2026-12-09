import React, { useCallback, useEffect, useState } from 'react';
import {
  getHostContext,
  HOST_CONNECTION_ERROR_MESSAGE,
  HostConnectionError,
  ISSUE_PANEL_MODULE_KEY,
  type HostContext
} from './api/bridgeClient';
import { PrrIcon } from './components/Icons';
import { IssuePanelView } from './components/IssuePanelView';
import { WorkbenchPage } from './components/WorkbenchPage';

interface ConnectionErrorState {
  message: string;
  detail: string;
}

export default function App(): React.ReactElement {
  const [hostContext, setHostContext] = useState<HostContext | null>(null);
  const [connectionError, setConnectionError] = useState<ConnectionErrorState | null>(null);
  const [connecting, setConnecting] = useState(true);

  const connectToHost = useCallback(async (): Promise<void> => {
    setConnecting(true);
    setConnectionError(null);
    try {
      const ctx = await getHostContext();
      setHostContext(ctx);
    } catch (err) {
      setHostContext(null);
      if (err instanceof HostConnectionError) {
        setConnectionError({ message: err.message, detail: err.detail });
      } else {
        setConnectionError({
          message: HOST_CONNECTION_ERROR_MESSAGE,
          detail: err instanceof Error ? err.message : ''
        });
      }
    } finally {
      setConnecting(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    setConnecting(true);
    setConnectionError(null);

    void getHostContext().then(
      (ctx) => {
        if (active) {
          setHostContext(ctx);
          setConnecting(false);
        }
      },
      (err: unknown) => {
        if (active) {
          setHostContext(null);
          if (err instanceof HostConnectionError) {
            setConnectionError({ message: err.message, detail: err.detail });
          } else {
            setConnectionError({
              message: HOST_CONNECTION_ERROR_MESSAGE,
              detail: err instanceof Error ? err.message : ''
            });
          }
          setConnecting(false);
        }
      }
    );

    return () => {
      active = false;
    };
  }, []);

  if (connectionError) {
    return (
      <main className="prr-main">
        <section
          className="prr-onboarding prr-host-error-card"
          role="alert"
          data-testid="host-connection-error"
        >
          <div className="prr-host-error-header">
            <PrrIcon name="error" label="" />
            <h1>Public Records Requests for Jira</h1>
          </div>
          <p className="prr-host-error-message">{connectionError.message}</p>
          {connectionError.detail ? (
            <p className="prr-host-error-detail">{connectionError.detail}</p>
          ) : null}
          <div className="prr-host-error-actions">
            <button
              type="button"
              className="prr-btn prr-btn-primary"
              disabled={connecting}
              onClick={() => void connectToHost()}
            >
              <PrrIcon name="refresh" label="" />
              {connecting ? 'Retrying...' : 'Retry Connection'}
            </button>
            <button
              type="button"
              className="prr-btn"
              onClick={() => window.location.reload()}
            >
              Reload Page
            </button>
          </div>
        </section>
      </main>
    );
  }

  if (!hostContext) {
    return (
      <main className="prr-main">
        <div className="prr-onboarding">
          <h1>Public Records Requests for Jira</h1>
          <p>Connecting to Jira workspace context...</p>
        </div>
      </main>
    );
  }

  const standaloneBadge =
    hostContext.mode === 'standalone' ? (
      <div
        className="prr-standalone-banner"
        role="status"
        data-testid="standalone-preview-badge"
      >
        <PrrIcon name="information" label="" />
        <span>Standalone preview: sample data</span>
      </div>
    ) : null;

  if (hostContext.moduleKey === ISSUE_PANEL_MODULE_KEY) {
    return (
      <>
        {standaloneBadge}
        <IssuePanelView hostContext={hostContext} />
      </>
    );
  }

  return (
    <>
      {standaloneBadge}
      <WorkbenchPage hostContext={hostContext} />
    </>
  );
}
