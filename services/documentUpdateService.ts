// services/documentUpdateService.ts
//
// Turns one AI analysis into the Paperless update for a document. Scheduled
// scans (server.ts) and manual scans and webhooks (routes/setup.ts) share it,
// so the confidence guard, the owner rule and the custom-field validation
// cannot differ between the ways a document reaches Tagvico.

const config = require('../config/config');
const paperlessService = require('./paperlessService');
const controlledTaggingService = require('./controlledTaggingService');
const customFieldsService = require('./customFieldsService');
const ownerProfileService = require('./ownerProfileService');

interface SourceDocument { id: number; title: string; created?: string; owner?: number }
interface Analysis {
  document: {
    held_for_review?: string[];
    tags?: unknown;
    title?: string;
    document_date?: string;
    document_type?: string;
    custom_fields?: Record<string, { field_name?: string; value?: string }>;
    correspondent?: string;
    language?: string;
  };
}
interface DocumentUpdate {
  tags?: number[];
  title?: string;
  created?: string;
  document_type?: number;
  custom_fields?: unknown[];
  correspondent?: number;
  language?: string;
  owner?: number;
}
interface NamedResource { name: string }

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

async function buildUpdateData(analysis: Analysis, doc: SourceDocument, content = ''): Promise<DocumentUpdate> {
  const updateData: DocumentUpdate = {};
  const heldFields = Array.isArray(analysis?.document?.held_for_review)
    ? analysis.document.held_for_review
    : [];

  // Only process tags if tagging is activated and tags are not held for review
  if (config.limitFunctions?.activateTagging !== 'no' && !heldFields.includes('tags')) {
    const { tagIds, errors } = await controlledTaggingService.processSuggestions(doc.id, analysis.document.tags);
    if (errors.length > 0) {
      console.warn('[ERROR] Some tags could not be processed:', errors);
    }
    updateData.tags = tagIds;
  } else if (config.limitFunctions?.activateTagging === 'no' && config.addAIProcessedTag === 'yes') {
    // Add AI processed tags to the document (processTags function awaits a tags array)
    // get tags from .env file and split them by comma and make an array
    console.log('[DEBUG] Tagging is deactivated but AI processed tag will be added');
    const tags = config.addAIProcessedTags.split(',');
    const { tagIds, errors } = await paperlessService.processTags(tags);
    if (errors.length > 0) {
      console.warn('[ERROR] Some tags could not be processed:', errors);
    }
    updateData.tags = tagIds;
    console.log('[DEBUG] Tagging is deactivated');
  } else if (heldFields.includes('tags')) {
    console.log('[DEBUG] Tags held for review, skipping auto-apply');
  }

  // Only process title if title generation is activated and title is not held for review
  if (config.limitFunctions?.activateTitle !== 'no' && !heldFields.includes('title')) {
    updateData.title = analysis.document.title || doc.title;
  } else if (heldFields.includes('title')) {
    console.log('[DEBUG] Title held for review, skipping auto-apply');
  }

  // Add created date regardless of settings as it's a core field (unless held)
  if (!heldFields.includes('document_date')) {
    updateData.created = analysis.document.document_date || doc.created;
  } else {
    updateData.created = doc.created;
    console.log('[DEBUG] Document date held for review, keeping original');
  }

  // Only process document type if document type classification is activated and not held
  if (config.limitFunctions?.activateDocumentType !== 'no' && analysis.document.document_type && !heldFields.includes('document_type')) {
    try {
      const documentType = await paperlessService.getOrCreateDocumentType(analysis.document.document_type);
      if (documentType) {
        updateData.document_type = documentType.id;
      }
    } catch (error) {
      console.error(`[ERROR] Error processing document type:`, error);
    }
  }
  
  // Only process custom fields if custom fields detection is activated and not held
  if (config.limitFunctions?.activateCustomFields !== 'no' && analysis.document.custom_fields && !heldFields.includes('custom_fields')) {
    const customFields = analysis.document.custom_fields;
    const processedFields = [];

    // Discover the live field list so we can validate model output against
    // the declared Paperless type. Failures here are non-fatal — the
    // legacy lookup-by-name path is still used as a fallback.
    let liveFields = [];
    try {
      liveFields = await customFieldsService.listFields();
    } catch (error) {
      console.warn('[WARN] Custom field discovery failed, continuing with legacy lookup:', errorMessage(error));
    }

    // Validate + drop invalid values. The model output is sanitized
    // against the live type list first; whatever passes is then turned
    // into a Paperless-friendly { field, value } array. Values for
    // fields the discovery step didn't return (e.g. legacy / unknown)
    // fall through to the existing name lookup.
    const { dropped: sanitizedDropped } = customFieldsService.sanitize(
      liveFields,
      customFields
    );
    if (sanitizedDropped.length > 0) {
      console.warn(
        `[WARN] Dropped ${sanitizedDropped.length} custom field(s) that did not match their declared type`
      );
    }

    // Get existing custom fields
    const existingFields = await paperlessService.getExistingCustomFields(doc.id);
    console.log(`[DEBUG] Found existing fields:`, existingFields);

    // Keep track of which fields we've processed to avoid duplicates
    const processedFieldIds = new Set();

    // First, add any new/updated fields
    for (const key in customFields) {
      const customField = customFields[key];

      if (!customField.field_name || !customField.value?.trim()) {
        console.log(`[DEBUG] Skipping empty/invalid custom field`);
        continue;
      }

      const fieldDetails = await paperlessService.findExistingCustomField(customField.field_name);
      if (fieldDetails?.id) {
        const trimmedValue = customField.value.trim();
        const liveField = liveFields.find(
          (f: NamedResource) => String(f.name).toLowerCase() === String(fieldDetails.name).toLowerCase()
        );
        if (liveField) {
          // Re-check the value against the declared type after trimming.
          const reason = customFieldsService.validateValue(liveField, trimmedValue);
          if (reason) {
            console.warn(
              `[WARN] Custom field "${liveField.name}" value rejected: ${reason}`
            );
            continue;
          }
        }
        processedFields.push({
          field: fieldDetails.id,
          value: trimmedValue
        });
        processedFieldIds.add(fieldDetails.id);
      }
    }

    // Then add any existing fields that weren't updated
    for (const existingField of existingFields) {
      if (!processedFieldIds.has(existingField.field)) {
        processedFields.push(existingField);
      }
    }

    if (processedFields.length > 0) {
      updateData.custom_fields = processedFields;
    }
  } else if (heldFields.includes('custom_fields')) {
    console.log('[DEBUG] Custom fields held for review, skipping auto-apply');
  }

  // Only process correspondent if correspondent detection is activated and not held
  if (config.limitFunctions?.activateCorrespondents !== 'no' && analysis.document.correspondent && !heldFields.includes('correspondent')) {
    try {
      const correspondent = await paperlessService.getOrCreateCorrespondent(analysis.document.correspondent);
      if (correspondent) {
        updateData.correspondent = correspondent.id;
      }
    } catch (error) {
      console.error(`[ERROR] Error processing correspondent:`, error);
    }
  } else if (heldFields.includes('correspondent')) {
    console.log('[DEBUG] Correspondent held for review, skipping auto-apply');
  }

  // Always include language if provided as it's a core field
  if (analysis.document.language) {
    updateData.language = analysis.document.language;
  }

  if (config.activateOwnerAssignment !== 'no' && !doc.owner && !heldFields.includes('owner')) {
    try {
      const users = await paperlessService.getUsers();
      const ownerMatch = ownerProfileService.findOwnerMatch({
        content,
        analysis,
        doc,
        users,
        rawProfiles: config.ownerProfiles
      });
      if (ownerMatch) {
        updateData.owner = ownerMatch.id;
        console.log(`[DEBUG] Assigned owner ${ownerMatch.username} to document ${doc.id} via profile match`, ownerMatch.matched);
      }
    } catch (error) {
      console.error('[ERROR] Error assigning owner profile:', errorMessage(error));
    }
  } else if (heldFields.includes('owner')) {
    console.log('[DEBUG] Owner held for review, skipping auto-apply');
  }

  return updateData;
}

module.exports = { buildUpdateData };
