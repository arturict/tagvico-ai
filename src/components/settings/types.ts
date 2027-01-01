export type ProviderOptionDescriptor =
  | {
      id: string;
      label: string;
      description?: string;
      type: 'select';
      defaultValue?: string | null;
      values: Array<{ id: string; label: string; description?: string }>;
    }
  | {
      id: string;
      label: string;
      description?: string;
      type: 'boolean';
      defaultValue?: boolean;
    };

export type ModelDescriptor = {
  id: string;
  name: string;
  isDefault: boolean;
  options: ProviderOptionDescriptor[];
  capabilities: string[];
  contextWindow?: number | null;
};

export type ProviderDescriptor = {
  instanceId: string;
  driverId: string;
  name: string;
  description: string;
  icon: { path: string; source?: string } | null;
  runtimeAdapter: string;
  recommended: boolean;
  badge: string | null;
  available: boolean;
  discovery: string;
  manualModelInput: boolean;
  fields: Array<{
    key: string;
    label: string;
    description?: string;
    type: 'text' | 'password' | 'url';
    required: boolean;
    placeholder?: string;
    defaultValue?: string;
    secret: boolean;
  }>;
  configuration: Record<string, string | { configured: boolean }>;
  suggestedModels: Array<{ id: string; name: string; description?: string }>;
};

export type TagGroup = {
  id: string;
  name: string;
  enabled: boolean;
  preset?: boolean;
  permanent?: boolean;
  tags: string[];
};

export type TagUnificationSuggestion = {
  id: string;
  runId: string;
  sourceTagId: number;
  sourceTagName: string;
  sourceDocumentCount: number;
  targetTagId: number;
  targetTagName: string;
  targetDocumentCount: number;
  reason: string;
  confidence: number;
  status: 'suggested' | 'approved' | 'rejected' | 'moving' | 'moved' | 'deleting' | 'completed' | 'failed';
  currentPhase: 'move' | 'delete' | null;
  providerInstanceId: string;
  modelId: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SettingsResponse = {
  revision: string;
  general: {
    telemetryEnabled: boolean;
    telemetryAvailable: boolean;
  };
  paperless: {
    baseUrl: string;
    /** Address people open in a browser; empty falls back to `baseUrl`. */
    publicUrl: string;
    username: string;
    token: { configured: boolean };
  };
  ai: {
    activeProviderInstanceId: string;
    activeModelId: string;
    /** Set when the provider switched the saved model off or will do so. */
    modelNotice?: string | null;
    modelOptions: Record<string, string | boolean>;
    providers: ProviderDescriptor[];
  };
  automation: {
    scanInterval: string;
    automaticProcessing: boolean;
    processPredefinedDocuments: boolean;
    processingMode: 'standard' | 'flex' | 'batch';
    writeMode: 'review' | 'automatic';
    useExistingData: boolean;
    assignCustomFields: boolean;
    assignOwner: boolean;
    ownerProfiles: string;
    customPrompt: string;
    advancedSystemPrompt: string;
  };
  tags: {
    controlled: boolean;
    maximumPerDocument: number;
    groups: TagGroup[];
    vocabularySize: number;
    addProcessedTag: boolean;
    processedTagName: string;
    assignTags: boolean;
    assignCorrespondents: boolean;
    assignDocumentType: boolean;
    assignTitle: boolean;
    triggerTags: string[];
    restrictToExistingTags: boolean;
    restrictToExistingCorrespondents: boolean;
    restrictToExistingDocumentTypes: boolean;
  };
  security: {
    externalApiEnabled: boolean;
    /** `retired`: made for an earlier Paperless and refused. */
    apiKey: { configured: boolean; retired: boolean; fromEnvironment: boolean };
    externalApiUrl: string;
    externalApiMethod: 'GET' | 'POST' | 'PUT';
    externalApiTimeout: number;
    externalApiHeaders: { configured: boolean };
    externalApiBody: { configured: boolean };
    externalApiSelector: string;
    customFields: Array<{
      value: string;
      data_type: 'string' | 'integer' | 'float' | 'boolean' | 'date' | 'monetary';
      currency?: string;
    }>;
  };
  diagnostics: {
    version: string;
    configured: boolean;
    providerRegistrySize: number;
  };
};

export type SettingsSectionId =
  | 'paperless'
  | 'providers'
  | 'automation'
  | 'channels'
  | 'tags'
  | 'people';

export type ChannelId = 'telegram' | 'discord';

export type ChannelState = 'off' | 'needs-setup' | 'configured' | 'connected' | 'error';

export type ChannelStatusView = {
  state: ChannelState;
  label: string;
  detail: string | null;
  enabled: boolean;
  tokenConfigured: boolean;
  allowedCount: number;
  checkedAt: string | null;
};

export type ChannelSettingsView = {
  channel: ChannelId;
  status: ChannelStatusView;
  enabled: boolean;
  tokenConfigured: boolean;
  homeChannelId: string;
  remindersEnabled: boolean;
  allowed: Array<{ externalId: string; memberId: string; memberName: string }>;
  members: Array<{ id: string; name: string; role: string; credential: 'profile' | 'installation' | 'missing' }>;
  lockedByEnvironment: string[];
};
