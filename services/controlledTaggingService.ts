const tagGroups = require('./tagGroupService');
const exceptions = require('./tagExceptionService');
const paperlessService = require('./paperlessService');

async function processSuggestions(documentId: number, suggestions: unknown) {
  const result = tagGroups.enforceSuggestions(suggestions);
  if (!result.policy.enabled) return paperlessService.processTags(result.valid);
  exceptions.enqueue(documentId, result.unknown);
  const processed = await paperlessService.processTags(result.valid, { restrictToExistingTags: true });
  exceptions.recordAssignments(documentId, processed.assigned);
  return { ...processed, unknown: result.unknown };
}

/** Keeps names outside the controlled vocabulary for a person to decide about. */
function reportUnknown(documentId: number, suggestions: unknown) {
  const { policy, unknown } = tagGroups.enforceSuggestions(suggestions);
  if (policy.enabled && unknown.length) exceptions.enqueue(documentId, unknown);
}

export = { reportUnknown, processSuggestions };
