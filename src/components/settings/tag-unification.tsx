'use client';

import { useEffect, useMemo, useState } from 'react';
import { MessageResponse, preloadMessageResponse } from '@/components/ai-elements/message';
import type {
  ModelDescriptor,
  TagUnificationSuggestion
} from './types';
import { apiFetch } from '@/lib/client/api-fetch';

type ProviderOption = {
  instanceId: string;
  name: string;
  discovery: string;
};
type AuditEntry = {
  id: string;
  phase: string;
  action: string;
  documentId?: number | null;
  outcome: string;
  createdAt: string;
  error?: string | null;
};
type SelectOption = Extract<ModelDescriptor['options'][number], { type: 'select' }>;

function modelReasoningOption(model?: ModelDescriptor): SelectOption | undefined {
  return model?.options.find(
    (option): option is SelectOption => option.id === 'reasoningEffort' && option.type === 'select'
  );
}

export function TagUnification({
  activeProviderId,
  activeModelId
}: {
  activeProviderId: string;
  activeModelId: string;
}) {
  const [providerOptions, setProviderOptions] = useState<ProviderOption[]>([]);
  const [providerId, setProviderId] = useState(activeProviderId);
  const [models, setModels] = useState<ModelDescriptor[]>([]);
  const [modelId, setModelId] = useState(activeModelId);
  const [reasoningEffort, setReasoningEffort] = useState('');
  const [suggestions, setSuggestions] = useState<TagUnificationSuggestion[]>([]);
  const [auditBySuggestion, setAuditBySuggestion] = useState<Record<string, AuditEntry[]>>({});
  const [busy, setBusy] = useState('');
  const [status, setStatus] = useState<{ kind: 'neutral' | 'loading' | 'success' | 'error'; message: string } | null>(null);

  const loadModels = async (nextProviderId: string) => {
    setModels([]);
    setModelId('');
    setReasoningEffort('');
    if (!nextProviderId) return;
    setBusy('models');
    setStatus(null);
    try {
      const response = await apiFetch(`/api/providers/${encodeURIComponent(nextProviderId)}/models`, { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Could not load provider models.');
      const nextModels = Array.isArray(body.models) ? body.models as ModelDescriptor[] : [];
      setModels(nextModels);
      const preferred = nextModels.find((model) => model.id === activeModelId)
        || nextModels.find((model) => model.isDefault)
        || nextModels[0];
      setModelId(preferred?.id || '');
      const effort = modelReasoningOption(preferred);
      setReasoningEffort(effort?.defaultValue || effort?.values[0]?.id || '');
      setStatus(nextModels.length
        ? { kind: 'success', message: `${nextModels.length} live model${nextModels.length === 1 ? '' : 's'} available.` }
        : { kind: 'neutral', message: 'This provider returned no live models.' });
    } catch (error) {
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : 'Could not load provider models.' });
    } finally {
      setBusy('');
    }
  };

  const refresh = async () => {
    setBusy('refresh');
    try {
      const response = await apiFetch('/api/tag-unification', { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Could not load tag-unification suggestions.');
      const nextProviders = Array.isArray(body.providers) ? body.providers as ProviderOption[] : [];
      setProviderOptions(nextProviders);
      setSuggestions(Array.isArray(body.suggestions) ? body.suggestions : []);
      const preferredProvider = nextProviders.some((provider) => provider.instanceId === providerId)
        ? providerId
        : nextProviders.some((provider) => provider.instanceId === activeProviderId)
          ? activeProviderId
          : nextProviders[0]?.instanceId || '';
      if (preferredProvider && preferredProvider !== providerId) setProviderId(preferredProvider);
      if (preferredProvider && !models.length) await loadModels(preferredProvider);
    } catch (error) {
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : 'Could not load tag unification.' });
    } finally {
      setBusy('');
    }
  };

  useEffect(() => {
    // The suggestions render as Markdown; load the renderer while they are fetched.
    preloadMessageResponse();
    void refresh();
    // Runs once when the panel opens; later changes are loaded by the user's action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedModel = models.find((model) => model.id === modelId);
  const effortOption = modelReasoningOption(selectedModel);
  const suggestionGroups = useMemo(() => {
    const grouped = new Map<string, {
      key: string;
      targetTagName: string;
      targetDocumentCount: number;
      suggestions: TagUnificationSuggestion[];
    }>();
    for (const suggestion of suggestions) {
      const key = `${suggestion.runId}:${suggestion.targetTagId}`;
      const group = grouped.get(key) || {
        key,
        targetTagName: suggestion.targetTagName,
        targetDocumentCount: suggestion.targetDocumentCount,
        suggestions: []
      };
      group.suggestions.push(suggestion);
      grouped.set(key, group);
    }
    return [...grouped.values()];
  }, [suggestions]);

  const analyze = async () => {
    if (!providerId || !modelId) return;
    setBusy('analyze');
    setStatus({ kind: 'loading', message: 'Reading all Paperless tags and asking the selected model for conservative suggestions…' });
    try {
      const response = await apiFetch('/api/tag-unification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerInstanceId: providerId,
          modelId,
          ...(reasoningEffort ? { reasoningEffort } : {})
        })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Tag analysis failed.');
      setSuggestions((current) => [...(body.suggestions || []), ...current]);
      setStatus({
        kind: 'success',
        message: `${body.tagsAnalyzed} tags analyzed. ${body.suggestions?.length || 0} suggestion${body.suggestions?.length === 1 ? '' : 's'} need review.`
      });
    } catch (error) {
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : 'Tag analysis failed.' });
    } finally {
      setBusy('');
    }
  };

  const mutateSuggestion = async (
    suggestion: TagUnificationSuggestion,
    endpoint: 'decision' | 'execute',
    payload: Record<string, string>
  ) => {
    setBusy(suggestion.id);
    try {
      const response = await apiFetch(`/api/tag-unification/${encodeURIComponent(suggestion.id)}/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Could not update this suggestion.');
      const updated = body.suggestion || body;
      setSuggestions((current) => current.map((item) => item.id === suggestion.id ? updated : item));
      setStatus({
        kind: 'success',
        message: endpoint === 'decision'
          ? `Suggestion ${payload.decision}.`
          : payload.phase === 'move'
            ? 'Documents moved. The old tag is now unused; delete it as a separate step.'
            : 'The unused old tag was deleted.'
      });
    } catch (error) {
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : 'Could not update this suggestion.' });
      await refresh();
    } finally {
      setBusy('');
    }
  };

  const loadAudit = async (suggestion: TagUnificationSuggestion) => {
    if (auditBySuggestion[suggestion.id]) {
      setAuditBySuggestion((current) => {
        const next = { ...current };
        delete next[suggestion.id];
        return next;
      });
      return;
    }
    setBusy(`audit-${suggestion.id}`);
    try {
      const response = await apiFetch(`/api/tag-unification/${encodeURIComponent(suggestion.id)}`, { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Could not load the audit trail.');
      setAuditBySuggestion((current) => ({ ...current, [suggestion.id]: body.audit || [] }));
    } catch (error) {
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : 'Could not load the audit trail.' });
    } finally {
      setBusy('');
    }
  };

  return <div className="tag-unification tagorg">
    <div className="tagorg-controls">
      <label className="tagorg-control">
        <span className="tagorg-control-label">Provider</span>
        <select
          className="select select-32 tagorg-select"
          value={providerId}
          onChange={(event) => {
            const next = event.target.value;
            setProviderId(next);
            void loadModels(next);
          }}
        >
          {!providerOptions.length ? <option value="">No configured runtime</option> : null}
          {providerOptions.map((provider) => <option key={provider.instanceId} value={provider.instanceId}>
            {provider.name}
          </option>)}
        </select>
      </label>
      <label className="tagorg-control">
        <span className="tagorg-control-label">Model</span>
        <select
          className="select select-32 tagorg-select"
          value={modelId}
          disabled={!models.length}
          onChange={(event) => {
            const nextModelId = event.target.value;
            setModelId(nextModelId);
            const nextModel = models.find((model) => model.id === nextModelId);
            const nextEffort = modelReasoningOption(nextModel);
            setReasoningEffort(nextEffort?.defaultValue || nextEffort?.values[0]?.id || '');
          }}
        >
          {!models.length ? <option value="">Load the model list first</option> : null}
          {models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
        </select>
      </label>
      {effortOption ? <label className="tagorg-control">
        <span className="tagorg-control-label">Thinking effort</span>
        <select
          className="select select-32 tagorg-select"
          value={reasoningEffort}
          onChange={(event) => setReasoningEffort(event.target.value)}
        >
          {effortOption.values.map((effort) => <option key={effort.id} value={effort.id}>{effort.label}</option>)}
        </select>
      </label> : null}
    </div>
    {busy === 'models' ? <div className="pg-skeleton-rows" aria-label="Loading provider models">
      {Array.from({ length: 2 }, (_, index) => <div className="pg-skeleton-row is-pair" key={index}>
        <span className="pg-skeleton-bar is-label" /><span className="pg-skeleton-bar is-value" />
      </div>)}
    </div> : null}
    <div className="tagorg-toolbar">
      <button
        className="btn btn-primary btn-32"
        type="button"
        disabled={!modelId || Boolean(busy)}
        onClick={() => void analyze()}
      >
        Analyze all tags
      </button>
      <button
        className="btn btn-ghost btn-32"
        type="button"
        disabled={Boolean(busy)}
        onClick={() => void loadModels(providerId)}
      >
        Refresh models
      </button>
    </div>
    {status ? <p
      className={`tagorg-status${status.kind === 'error' ? ' is-danger-text' : ''}${status.kind === 'loading' ? ' shimmer' : ''}`}
      role={status.kind === 'error' ? 'alert' : 'status'}
    >{status.message}</p> : null}
    <p className="meta tagorg-note">
      Analysis never changes Paperless. Every merge needs your approval, and moving documents and deleting the old tag are two separate steps.
    </p>
    <div className="tagorg-list">
      {suggestionGroups.map((group) => <section className="tagorg-group" key={group.key} aria-label={`Merge into ${group.targetTagName}`}>
        <h2 className="list-group-heading tagorg-group-heading">
          Into {group.targetTagName} · {group.targetDocumentCount} document{group.targetDocumentCount === 1 ? '' : 's'}
        </h2>
        <ul className="list">
          {group.suggestions.map((suggestion) => <li className={`tagorg-item is-${suggestion.status}`} key={suggestion.id}>
            <div className="tagorg-item-main">
              <p className="list-row-title tagorg-pair">
                {suggestion.sourceTagName} <span aria-hidden="true">→</span><span className="sr-only">into</span> {suggestion.targetTagName}
              </p>
              <p className="list-row-meta">
                Moves {suggestion.sourceDocumentCount} document{suggestion.sourceDocumentCount === 1 ? '' : 's'} · {Math.round(suggestion.confidence * 100)}% confidence · {suggestion.modelId}
              </p>
              <div className="tagorg-reason">
                <MessageResponse>{suggestion.reason}</MessageResponse>
              </div>
              {suggestion.lastError ? <p className="tagorg-error is-danger-text" role="alert">{suggestion.lastError}</p> : null}
            </div>
            <div className="tagorg-item-side">
              {suggestion.status !== 'suggested' ? <span className="tagorg-state">{statusLabel(suggestion.status)}</span> : null}
              <div className="tagorg-actions">
                {suggestion.status === 'suggested' ? <>
                  <button
                    className="btn btn-primary btn-28"
                    type="button"
                    disabled={busy === suggestion.id}
                    onClick={() => void mutateSuggestion(suggestion, 'decision', { decision: 'approved' })}
                  >
                    Approve
                  </button>
                  <button
                    className="btn btn-secondary btn-28"
                    type="button"
                    disabled={busy === suggestion.id}
                    onClick={() => void mutateSuggestion(suggestion, 'decision', { decision: 'rejected' })}
                  >
                    Reject
                  </button>
                </> : null}
                {(suggestion.status === 'approved' || (suggestion.status === 'failed' && suggestion.currentPhase === 'move')) ? <button
                  className="btn btn-primary btn-28"
                  type="button"
                  disabled={busy === suggestion.id}
                  onClick={() => void mutateSuggestion(suggestion, 'execute', { phase: 'move' })}
                >
                  {suggestion.status === 'failed' ? 'Retry move' : 'Move documents'}
                </button> : null}
                {(suggestion.status === 'moved' || (suggestion.status === 'failed' && suggestion.currentPhase === 'delete')) ? <button
                  className="btn btn-danger btn-28"
                  type="button"
                  disabled={busy === suggestion.id}
                  onClick={() => void mutateSuggestion(suggestion, 'execute', { phase: 'delete' })}
                >
                  {suggestion.status === 'failed' ? 'Retry delete' : 'Delete old tag'}
                </button> : null}
                <button className="btn btn-ghost btn-28" type="button" aria-expanded={Boolean(auditBySuggestion[suggestion.id])} onClick={() => void loadAudit(suggestion)}>
                  {auditBySuggestion[suggestion.id] ? 'Hide log' : 'Log'}
                </button>
              </div>
            </div>
            {auditBySuggestion[suggestion.id] ? <ol className="tagorg-audit">
              {auditBySuggestion[suggestion.id].length ? auditBySuggestion[suggestion.id].map((entry) => <li key={entry.id}>
                <span>{entry.phase} · {entry.action}{entry.documentId ? ` · document ${entry.documentId}` : ''}</span>
                <span className="meta">{entry.outcome} · {new Date(entry.createdAt).toLocaleString()}</span>
              </li>) : <li><span className="meta">No execution events yet.</span></li>}
            </ol> : null}
          </li>)}
        </ul>
      </section>)}
      {!suggestions.length && busy !== 'refresh' ? <div className="empty-state tagorg-empty">
        <p>No suggestions yet. Choose a model and analyze your tags.</p>
      </div> : null}
    </div>
  </div>;
}

// Plain state text for a suggestion that is past the approval step.
const statusLabels: Record<TagUnificationSuggestion['status'], string> = {
  suggested: 'Waiting for approval',
  approved: 'Approved',
  rejected: 'Rejected',
  moving: 'Moving documents',
  moved: 'Documents moved',
  deleting: 'Deleting old tag',
  completed: 'Merged',
  failed: 'Failed'
};

function statusLabel(status: TagUnificationSuggestion['status']) {
  return statusLabels[status] || status;
}
