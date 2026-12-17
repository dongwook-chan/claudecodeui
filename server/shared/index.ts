// Providers shares auth/version contracts and configured CLI probes through this barrel.
export type { CliVersionProbe, ProviderAuthStatus } from './types.js';
export type { IProvider, IProviderAuth } from './interfaces.js';
export { parseCliVersion, probeCliVersion, resolveConfiguredCliExecutable, runProviderCliCommand, IS_PLATFORM, isNewerVersion, isReleaseVersion, stripAnsiSequences } from './utils.js';

export { appendFilesInputTag, buildCodexInputItems, normalizeImageDescriptors } from './image-attachments.js';
export { createCompleteMessage, createNormalizedMessage, finalAssistantReply } from './utils.js';
export type { AnyRecord, ProviderNotificationTarget, ProviderRuntimeContext, ProviderRuntimeWriter } from './types.js';

// Database and Providers share the persisted session-pin summary contract.
export type { SessionPinRecord } from './types.js';
// Providers uses these shared request payloads, validators and response helpers.
export type { CustomProviderModelEffort, CustomProviderModelInput, LLMProvider, McpScope, McpTransport, ProviderSkillCreateFile, ProviderSkillCreateInput, UpsertProviderMcpServerInput } from './types.js';
export { AppError, asyncHandler, createApiSuccessResponse } from './utils.js';
// Providers resolves catalog rows and resumed execution through the shared contract.
export type { CustomProviderModelRecord, ProviderSessionModel, ProviderRunFunction } from './types.js';
export { errorMessage } from './utils.js';

// Providers uses the shared history and runtime summary contracts through this barrel.
export type { AuthenticatedWebSocketRequest, BackgroundTaskSummary, ClearedContextSegment, FetchHistoryOptions, FetchHistoryResult, HistoryCacheDependencies, NormalizedMessage, ProviderPermissionDecision, WorkflowAgentActivity } from './types.js';
export { parseIncomingJsonObject, sliceTailPage } from './utils.js';

// Session persistence uses canonical path normalization and fork/history metadata.
export { normalizeProjectPath } from './utils.js';
export type { SessionForkAncestor } from './types.js';

// WebSocket and Providers expose explicit launch settings for deployment recovery.
export type { RealtimeClientConnection, SessionResumeOptions } from './types.js';

// External session detection uses these helpers to identify live CLI locks.
export { getLinuxFileLockIdentity, parseLinuxExclusiveFileLocks } from './utils.js';
// WebSocket and provider runtimes share normalized attachment descriptors.
export type { ChatAttachmentDescriptor } from './image-attachments.js';
export { getGlobalImageAssetsDir, isImageAttachmentDescriptor, normalizeAttachmentDescriptors } from './image-attachments.js';

// WebSocket validates the same side-question ids as the providers dismiss route.
export { SIDE_QUESTION_ID_PATTERN } from './utils.js';
// Provider synchronizers use these shared filesystem and transcript metadata helpers.
export { buildLookupMap, extractFirstValidJsonlData, findFilesRecursivelyModifiedAfter, normalizeSessionName, readFileTimestamps, readObjectRecord, readOptionalString } from './utils.js';
export type { IProviderSessionSynchronizer } from './interfaces.js';
// Providers maps sanitized AgentX queue status to app-session activity.
export type { AgentxQueuedSession } from './types.js';
// Providers and Database share the bounded failure evidence contract.
export type { SessionRuntimeFailure } from './types.js';
// Providers converts native Codex rollouts into transcript rows and tool details.
export { parseFilesInputTag, toImageAttachments } from './image-attachments.js';
export { prepareTranscriptMessages } from './message-unification.js';
export { generateMessageId, truncateSubagentActivity } from './utils.js';
export type { IProviderSessions } from './interfaces.js';
export type { MemoryCitation, SubagentActivity, SubagentInfo } from './types.js';

// Provider runtimes share read-only side-question transport contracts.
export type { SideQuestion, SideQuestionEvent, SideQuestionRuntime, SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from './types.js';

// Antigravity adapters share the provider composition and native transcript contracts.
export type { IProviderFork, IProviderMcp, IProviderModels, IProviderRuntime, IProviderSkills } from './interfaces.js';
export type { ProviderModelsDefinition, ProviderModelOption, ProviderCurrentActiveModel, ProviderMcpServer, ProviderSkillSource } from './types.js';
export { buildProviderCliEnv, buildDefaultProviderCurrentActiveModel, normalizeAntigravityTokenUsage, normalizeAntigravityToolCall, parseAntigravityModelVariant, readProtobufFields, readJsonConfig, readStringArray, readStringRecord, sanitizeLeafDirectoryName, stripAntigravityTags, writeJsonConfig } from './utils.js';
export { appendImagesInputTag, parseImagesInputTag } from './image-attachments.js';
export { SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS, SIDE_CONVERSATION_BOUNDARY_PROMPT } from './utils.js';
export type { ChatTurnDispatchResult } from './types.js';

// Scheduled Messages uses the same queued-draft reader as WebSocket dispatch.
export { readQueuedChatMessage } from './utils.js';

// Provider synchronizers use these shared contracts and helpers for native fork imports.
export type { ProviderTranscriptSession } from './types.js';
export { getOpenCodeDatabasePath, normalizeProviderTimestamp, readJsonRecord, unwrapJsonStringLiteral } from './utils.js';

// Look Around shares observation handling with its optional external readers.
export type { BotLookOptions, BotLookSignal } from './types.js';
export { cleanBotLookText } from './utils.js';
