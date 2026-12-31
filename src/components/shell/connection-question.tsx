'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { fetchJson } from '@/lib/client/fetch-json';
import { keepIfUnchanged } from '@/lib/utils';
import type { ConnectionState } from '@root/services/paperlessConnection';

type Answer = 'same' | 'different';

/** Asked on every page while the configured Paperless is not the one the records belong to. */
export function ConnectionQuestion({ initial, canAnswer }: { initial: ConnectionState; canAnswer: boolean }) {
  const [state, setState] = useState(initial);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copy, setCopy] = useState('');
  const pathname = usePathname();

  useEffect(() => {
    const refresh = () => {
      fetchJson<ConnectionState>('/api/paperless-connection').then((next) => setState(keepIfUnchanged(next)), () => {});
    };
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener('tagvico:navigation-refresh', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('tagvico:navigation-refresh', refresh);
    };
  }, [pathname]);

  const send = async (answer: Answer) => {
    setBusy(true);
    setError('');
    try {
      const result = await fetchJson<{ copy: string | null }>('/api/paperless-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer, address: state.configured })
      });
      if (result.copy) setCopy(result.copy); else window.location.reload();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The answer could not be saved.');
    } finally {
      setBusy(false);
    }
  };

  if (copy) return <section className="connection-question alert" role="status">
    <p className="alert-title">Tagvico starts fresh with this Paperless</p>
    <p>The records so far are in <code>{copy}</code> in the data folder. To go back: stop Tagvico, delete <code>documents.db</code>, <code>documents.db-wal</code> and <code>documents.db-shm</code>, rename the copy to <code>documents.db</code>, set the old Paperless address and start Tagvico again.</p>
    <div className="connection-question-actions"><button className="btn btn-primary btn-32" type="button" onClick={() => window.location.reload()}>Continue</button></div>
  </section>;

  if (state.status === 'unreadable') return <section className="connection-question alert is-danger" role="alert">
    <p className="alert-title">Tagvico cannot read which Paperless its records belong to</p>
    <p>Nothing is processed or written. Restore <code>documents.db</code> from a backup and restart Tagvico.</p>
  </section>;

  if (state.status !== 'changed') return null;

  return <section className="connection-question alert is-warning" aria-labelledby="connection-question-title">
    <p className="alert-title" id="connection-question-title">Is this the same Paperless as before?</p>
    <p>Tagvico is set to <code>{state.configured}</code> now. Its records belong to <code>{state.stored}</code>. Until this is answered, nothing is processed or written.</p>
    {!canAnswer ? <p>Ask the owner of this Tagvico to answer.</p> : confirming ? <>
      <p>Tagvico first saves a copy of its database. Then history, reviews, actions, chats, tag merges and queues start empty, and household members enter their Paperless token again. Users, settings and prompts stay.</p>
      <div className="connection-question-actions">
        <button className="btn btn-primary btn-32" type="button" disabled={busy} onClick={() => void send('different')}>{busy ? 'Saving the copy…' : 'Save a copy and start fresh'}</button>
        <button className="btn btn-secondary btn-32" type="button" disabled={busy} onClick={() => setConfirming(false)}>Back</button>
      </div>
    </> : <div className="connection-question-actions">
      <button className="btn btn-secondary btn-32" type="button" disabled={busy} onClick={() => void send('same')}>Same Paperless, new address</button>
      <button className="btn btn-secondary btn-32" type="button" disabled={busy} onClick={() => setConfirming(true)}>A different Paperless</button>
    </div>}
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}
