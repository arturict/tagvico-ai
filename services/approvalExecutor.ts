import * as actionCenter from '../models/actionCenter';
import * as sync from './actionSyncService';
import { assertStillConnected, bindPaperless } from './paperlessConnection';
import { errorText as errorMessage } from './safeError';

export function executeApproval(householdId: string, approvalId: string, memberId: string) {
  return bindPaperless({}, () => execute(householdId, approvalId, memberId));
}

async function execute(householdId: string, approvalId: string, memberId: string) {
  const approval = actionCenter.getApproval(householdId, approvalId);
  if (!approval || approval.status !== 'approved') throw new Error('Approval must be approved before execution');
  assertStillConnected();
  try {
    let result: unknown;
    switch (approval.action_type) {
      case 'action.create': {
        const payload = approval.payload as actionCenter.ActionCaseInput;
        await sync.assertDocumentAllowed(householdId, memberId, payload.paperlessDocumentId);
        const created = actionCenter.createCase(householdId, memberId, { ...payload, source: 'ai', status: 'open' });
        let synced: unknown;
        try { synced = await sync.pushCase(householdId, String(created?.id), memberId); }
        catch (error) { synced = { ok: false, error: errorMessage(error) }; }
        result = { case: created, sync: synced };
        break;
      }
      case 'action.update': {
        const payload = approval.payload as { caseId: string; patch: Partial<actionCenter.ActionCaseInput> };
        const existing = actionCenter.getCase(householdId, payload.caseId);
        if (existing) await sync.assertDocumentAllowed(householdId, memberId, existing.paperlessDocumentId);
        const updated = actionCenter.updateCase(householdId, payload.caseId, memberId, payload.patch);
        let synced: unknown;
        try { synced = await sync.pushCase(householdId, payload.caseId, memberId); }
        catch (error) { synced = { ok: false, error: errorMessage(error) }; }
        result = { case: updated, sync: synced };
        break;
      }
      case 'paperless.patch': {
        const payload = approval.payload as { documentId: number; patch: Record<string, unknown> };
        result = await sync.patchPaperlessDocument(householdId, memberId, payload.documentId, payload.patch);
        break;
      }
      case 'paperless.tag.create': {
        const payload = approval.payload as { name: string; color?: string; textColor?: string };
        result = await sync.createPaperlessTag(householdId, memberId, payload);
        break;
      }
      case 'paperless.tag.update': {
        const payload = approval.payload as {
          tagId: number;
          patch: { name?: string; color?: string; textColor?: string };
        };
        result = await sync.updatePaperlessTag(householdId, memberId, payload.tagId, payload.patch);
        break;
      }
      case 'paperless.tag.delete': {
        const payload = approval.payload as { tagId: number; tagName?: string; documentCount?: number };
        const expectedName = String(payload.tagName || '').trim();
        const expectedDocumentCount = Number(payload.documentCount);
        if (!expectedName || !Number.isSafeInteger(expectedDocumentCount) || expectedDocumentCount < 0) {
          throw new Error('Tag deletion approval is missing its verified impact snapshot');
        }
        result = await sync.deletePaperlessTag(householdId, memberId, payload.tagId, {
          name: expectedName,
          documentCount: expectedDocumentCount
        });
        break;
      }
      default:
        throw new Error(`Unsupported approval action: ${approval.action_type}`);
    }
    return actionCenter.completeApproval(householdId, approvalId, 'executed', result);
  } catch (error) {
    actionCenter.completeApproval(householdId, approvalId, 'failed', { error: errorMessage(error) });
    throw error;
  }
}
