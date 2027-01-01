'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { pinnedConnection } from '@/lib/client/api-fetch';
import { fetchJson } from '@/lib/client/fetch-json';
import { keepIfUnchanged } from '@/lib/utils';
import type { ConnectionAnswered } from '@root/services/connectionQuestion';
import type { ConnectionState } from '@root/services/paperlessConnection';

type Answer = 'same' | 'different';
type Question = Extract<ConnectionState, { status: 'ok' | 'changed' }>;

const asQuestion = (state: ConnectionState): Question | null => state.status === 'changed' ? state : null;

/** Asked on every page while it is not certain that the records belong to the configured Paperless. */
export function ConnectionQuestion({ initial, canAnswer }: { initial: ConnectionState; canAnswer: boolean }) {
  const [state, setState] = useState(initial);
  // The question as it first appeared. It never changes under the reader's hands, so an answer is always about what they saw.
  const [question, setQuestion] = useState(asQuestion(initial));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fresh, setFresh] = useState<ConnectionAnswered | null>(null);
  const pathname = usePathname();

  useEffect(() => {
    const refresh = () => {
      fetchJson<ConnectionState>('/api/paperless-connection').then((next) => {
        setState(keepIfUnchanged(next));
        setQuestion((shown) => shown ?? asQuestion(next));
      }, () => {});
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
    if (!question) return;
    setBusy(true);
    setError('');
    try {
      const result = await fetchJson<ConnectionAnswered>('/api/paperless-connection', {
        method: 'POST',
        // Copying a large database takes a while, and the answer may hold the new API key.
        timeoutMs: 300_000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer, stored: question.stored, address: question.configured, connection: question.connection })
      });
      if (result.copy) setFresh(result); else window.location.reload();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The answer could not be saved.');
    } finally {
      setBusy(false);
    }
  };

  if (fresh) return <section className="connection-question alert" role="status">
    <p className="alert-title">Tagvico starts fresh with this Paperless</p>
    {fresh.apiKey ? <p>The old Tagvico API key is refused from now on, so that a workflow in the old Paperless changes nothing here. This is the new one. It is shown only now, so copy it if you use a Paperless workflow or another program: <code>{fresh.apiKey}</code></p> : null}
    {fresh.apiKeyNeeded ? <p>The old Tagvico API key is refused from now on, so that a workflow in the old Paperless changes nothing here. Tagvico could not replace it. If <code>API_KEY</code> is set in the container environment, set a new one there and restart Tagvico. Otherwise enter a new one in Settings under People &amp; security.</p> : null}
    {fresh.apiKey || fresh.apiKeyNeeded ? <p>If your workflow sends <code>{'{{doc_url}}'}</code>, also enter the public address of this Paperless in Settings under Paperless again. Until then Tagvico refuses those links with error 409, unless they start with the address Tagvico itself uses.</p> : null}
    <p>The records so far are in <code>{fresh.copy}</code> in the data folder. To go back: stop Tagvico, delete <code>documents.db</code>, <code>documents.db-wal</code> and <code>documents.db-shm</code>, rename the copy to <code>documents.db</code>, set the old Paperless address and token and start Tagvico again. It then needs a new API key again.</p>
    <div className="connection-question-actions"><button className="btn btn-primary btn-32" type="button" onClick={() => window.location.reload()}>Continue</button></div>
  </section>;

  if (state.status === 'unreadable') return <section className="connection-question alert is-danger" role="alert">
    <p className="alert-title">Tagvico cannot read which Paperless its records belong to</p>
    <p>Nothing is processed or written. Restore <code>documents.db</code> from a backup and restart Tagvico.</p>
  </section>;

  // Answered in another window, or about another address by now.
  const pinned = pinnedConnection();
  const outdated = (pinned && state.connection !== pinned)
    || (question && state.status === 'changed' && (state.stored !== question.stored || state.configured !== question.configured));
  if (outdated) return <section className="connection-question alert is-warning" role="alert">
    <p className="alert-title">This page is out of date</p>
    <p>The Paperless connection changed after it was loaded. Reload it before you go on.</p>
    {confirming ? <p>If you chose “A different Paperless” here and did not see the new Tagvico API key, set another one in Settings under People &amp; security.</p> : null}
    <div className="connection-question-actions"><button className="btn btn-primary btn-32" type="button" onClick={() => window.location.reload()}>Reload</button></div>
  </section>;

  if (!question || state.status !== 'changed') return null;

  return <section className="connection-question alert is-warning" aria-labelledby="connection-question-title">
    <p className="alert-title" id="connection-question-title">Is this the same Paperless as before?</p>
    <p>Tagvico is set to <code>{question.configured}</code> now. {question.stored
      ? <>Its records belong to <code>{question.stored}</code>.</>
      : 'Which address its records belong to is unknown, because that entry is missing in its database.'} Until this is answered, nothing is processed or written.</p>
    {!canAnswer ? <p>Ask the owner of this Tagvico to answer.</p> : confirming ? <>
      <p>Tagvico first saves a copy of its whole database. Then it clears everything about the documents of the old Paperless:</p>
      <ul>
        <li>the history, and the original values that “Restore original” needs</li>
        <li>suggestions waiting for review, proposed tag merges and tag exceptions</li>
        <li>which tags the AI set, and the list of ignored documents</li>
        <li>the queues for OCR, failed documents and new scans</li>
        <li>actions, approvals and all chats</li>
        <li>usage metrics (tokens per document)</li>
        <li>the Paperless token and user of every household member, also in the Telegram and Discord lists, who then enter them again</li>
      </ul>
      <p>The Tagvico API key is replaced too, so that a workflow in the old Paperless cannot change anything in this one. You see the new key afterwards, only once. If you miss it, set another one in Settings under People &amp; security. A saved public Paperless address is emptied unless it has the same host as the new one.</p>
      <p>Users, other settings and prompts stay. Check that the saved Paperless token is one of this Paperless.</p>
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
