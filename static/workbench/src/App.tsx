import React, { useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';

interface PingResponse {
  ok: boolean;
  app: string;
}

export default function App(): React.ReactElement {
  const [status, setStatus] = useState<'loading' | 'connected' | 'standalone'>('loading');

  useEffect(() => {
    let active = true;

    invoke<PingResponse>('ping')
      .then((result) => {
        if (active && result?.ok) {
          setStatus('connected');
        }
      })
      .catch(() => {
        if (active) {
          setStatus('standalone');
        }
      });

    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="prr-shell">
      <section className="prr-shell-card" aria-label="Public Records Requests Workbench">
        <h1 className="prr-shell-title">Public Records Requests for Jira</h1>
        <p className="prr-shell-subtitle">
          Compliance workbench baseline initialized (
          {status === 'connected'
            ? 'Forge resolver connected'
            : status === 'standalone'
              ? 'standalone preview mode'
              : 'initializing'}
          ).
        </p>
      </section>
    </main>
  );
}
