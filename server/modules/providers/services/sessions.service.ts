import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, renameSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { projectsDb, sessionPinsDb, sessionsDb, sessionRuntimeFailuresDb } from '@/modules/database/index.js';
import { broadcastSessionUpserted, broadcastToConnectedClients, chatRunRegistry } from '@/modules/websocket/index.js';
import { findCodexHistoryDependents } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { listBusyClaudeCliSessions } from '@/modules/providers/services/claude-cli-liveness.service.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { antigravityCliLivenessService } from '@/modules/providers/services/antigravity-cli-liveness.service.js';
import { codexCliLivenessService } from '@/modules/providers/services/codex-cli-liveness.service.js';
import { agentxQueueService } from '@/modules/providers/services/agentx-queue.service.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import type {
  BackgroundTaskSummary,
  ClearedContextSegment,
  AgentxQueuedSession,
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  NormalizedMessage,
  SessionResumeOptions,
  WorkflowAgentActivity,
} from '@/shared/index.js';
import { AppError, createNormalizedMessage, sliceTailPage } from '@/shared/index.js';

/**
 * One session the running-sessions poll reports as busy.
 *
 * A chat run in progress is listed as before. A session whose turn has ended
 * but whose background tasks are still outstanding is listed with
 * `background: true` and `canInterrupt: false`: the composer stays usable
 * (the runtime accepts a new turn while the work runs) and there is no run to
 * abort — a task is stopped by id through `chat.stop-task` instead. `tasks`
 * rides along on both kinds whenever the session has any.
 *
 * A turn driven outside CloudCLI — the Claude CLI in the Shell view, or a
 * terminal the user opened themselves — includes a status saying where it
 * runs. A dedicated native Codex exec writer can be interrupted by its
 * verified process id; shared app-servers, Claude and Antigravity CLI runs cannot.
 */
type RunningSessionEntry = {
  sessionId: string;
  provider: LLMProvider;
  startedAt: number;
  lastSeq: number;
  background?: true;
  canInterrupt?: boolean;
  /** This writer survives a CloudCLI restart and must not receive a recovery turn. */
  external?: true;
  /** Set when native activity inspection failed closed and ownership cannot be ruled out. */
  unavailable?: true;
  statusText?: string;
  /** Waiting in AgentX's retry FIFO, rather than producing a response. */
  queued?: true;
  tasks?: BackgroundTaskSummary[];
  /** Deployment recovery reuses the run's explicit permissions and launch context. */
  resumeOptions?: SessionResumeOptions;
};

type CreateAppSessionResult = {
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
};

function queuedSessionEntry(sessionId: string, queued: AgentxQueuedSession): RunningSessionEntry {
  return { sessionId, provider: 'codex', startedAt: queued.queuedAt, lastSeq: 0,
    queued: true, canInterrupt: true, external: true, statusText: `Queued · #${queued.queuePosition}` };
}

type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
};

type RecentSessionListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'lastActivity'
>;

type PinnedSessionListItem = RecentSessionListItem & {
  botSession?: boolean;
  forkedFromSessionId: string | null;
  forkAncestors: ReturnType<typeof sessionsDb.getForkAncestors>;
};

type RecentSessionsPage = {
  conversations: RecentSessionListItem[];
  total: number;
  hasMore: boolean;
};

type SessionDetails = {
  /** Canonical app-facing session id (may differ from the looked-up id when a provider-native id was given). */
  sessionId: string;
  provider: LLMProvider;
  summary: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isArchived: boolean;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
    isArchived: boolean;
  } | null;
};

const MAX_CLOUDCLI_SESSION_NAME_WORDS = 4;

function buildCloudCliSessionName(initialMessage: string): string {
  const words = initialMessage.trim().split(/\s+/).filter(Boolean);
  return words.slice(0, MAX_CLOUDCLI_SESSION_NAME_WORDS).join(' ') || 'Untitled Session';
}

/**
 * Removes one file if it exists.
 */
async function removeFileIfExists(filePath: string): Promise<boolean> {
  try {
    await fsp.unlink(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

type RemovalOptions = {
  force?: boolean;
  deletedFromDisk?: boolean;
  includeDescendants?: boolean;
  expectedScope?: string;
};

type RemovalSession = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
type RemovalBlocker = { sessionId: string; title: string };
type RemovedSessions = { sessionIds: string[]; activeSessionIds: string[]; projectId: string | null };

const sessionsBeingRemoved = new Set<string>();
const forksInProgress = new Map<string, number>();

function getRemovalSessions(sessionId: string, force: boolean): RemovalSession[] {
  const root = sessionsDb.getSessionById(sessionId);
  if (!root) {
    throw new AppError(`Session "${sessionId}" was not found.`, {
      code: 'SESSION_NOT_FOUND',
      statusCode: 404,
    });
  }
  const descendants = sessionsDb.getForkDescendants(sessionId);
  return [root, ...descendants.filter((session) => force || !session.isArchived)];
}

function removalScope(sessions: readonly RemovalSession[], force: boolean): string {
  const ids = sessions.map((session) => session.session_id).sort();
  return createHash('sha256').update(JSON.stringify([force, ids])).digest('hex');
}

function getRemovalTranscripts(sessions: readonly RemovalSession[]): Map<string, string[]> {
  return new Map(sessions.map((session) => [
    session.session_id,
    [
      // A conversation may have left earlier transcripts after edits or clearing context.
      ...sessionsDb.getSupersededTranscriptPaths(session.session_id),
      ...(session.jsonl_path ? [session.jsonl_path] : []),
    ].map((file) => path.resolve(file)),
  ]));
}

function getRemovalBlockers(
  dependents: ReadonlyMap<string, ReadonlySet<string>>,
  sessionIds: readonly string[],
  transcripts: ReadonlyMap<string, string[]>,
): RemovalBlocker[] {
  const removedIds = new Set(sessionIds);
  const removedPaths = new Set(sessionIds.flatMap((id) => transcripts.get(id) ?? []));
  return Array.from(dependents.entries())
    .filter(([id, sources]) => !removedIds.has(id) && Array.from(sources).some((source) => removedPaths.has(source)))
    .map(([id]) => ({ sessionId: id, title: sessionsDb.getSessionById(id)?.custom_name?.trim() || id }))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

async function deleteSessionFiles(removed: RemovedSessions, files: ReadonlySet<string>): Promise<boolean> {
  const staged: Array<{ original: string; temporary: string }> = [];
  try {
    // Keep staging and the SQLite transaction in one turn so the watcher
    // cannot mistake a staged file for an independently deleted transcript.
    for (const original of files) {
      const temporary = `${original}.cloudcli-remove-${randomUUID()}`;
      try {
        const info = lstatSync(original);
        if (!info.isFile() && !info.isSymbolicLink()) {
          throw new Error('Expected a transcript file.');
        }
        renameSync(original, temporary);
        staged.push({ original, temporary });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    sessionsDb.deleteSessions(removed.sessionIds, files);
  } catch (error) {
    for (const { original, temporary } of staged.reverse()) {
      try {
        renameSync(temporary, original);
      } catch (restoreError) {
        console.error('[Sessions] Could not restore staged transcript:', temporary, original, restoreError);
      }
    }
    throw error;
  }

  const cleanup = await Promise.allSettled(staged.map(({ temporary }) => removeFileIfExists(temporary)));
  if (cleanup.some((result) => result.status === 'rejected')) {
    cleanup.forEach((result, index) => {
      if (result.status === 'rejected') {
        console.error('[Sessions] Could not erase staged transcript:', staged[index].temporary, result.reason);
      }
    });
    throw new AppError('Sessions were removed, but some transcript files could not be erased.', {
      code: 'SESSION_REMOVAL_CLEANUP_FAILED',
      details: removed,
    });
  }
  return staged.length > 0;
}

/**
 * Archive rows need a stable project label even when the owning project is not
 * part of the active sidebar payload. This lightweight resolver keeps the
 * archive API self-contained while still matching the project's stored display
 * name when one exists.
 */
function resolveProjectDisplayName(
  projectPath: string | null,
  customProjectName: string | null | undefined,
): string {
  const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  if (!projectPath) {
    return 'Unknown Project';
  }

  return path.basename(projectPath) || projectPath;
}

/**
 * Application service for provider-backed session message operations.
 *
 * Callers pass a provider id and this service resolves the concrete provider
 * class, keeping normalization/history call sites decoupled from implementation
 * file layout.
 */
/**
 * Reads one earlier part of a conversation — a provider transcript the
 * session's context was cleared off — as the rows shown above the marker.
 *
 * The part never changes again, so it is cached under a key of its own next
 * to the session's live transcript. Its rows lose their transcript anchors:
 * an anchor is what "edit this message" and "fork from here" address, and
 * neither can reach a transcript the session no longer runs on.
 */
async function readClearedContextSegment(
  sessionId: string,
  provider: LLMProvider,
  projectPath: string,
  segment: ClearedContextSegment,
): Promise<NormalizedMessage[]> {
  const providerSessions = providerRegistry.resolveProvider(provider).sessions;
  const loadFull = () => providerSessions.fetchHistory(sessionId, {
    limit: null,
    offset: 0,
    projectPath,
    providerSessionId: segment.providerSessionId,
    transcriptPath: segment.jsonlPath ?? undefined,
    jsonlPath: segment.jsonlPath ?? null,
  });

  // A reader that parses a per-session file cannot find this part without its
  // path — it would fall back to the session's current transcript and read
  // the wrong conversation. The path is missing only for a session cleared
  // before the indexer saw its file, and only until the indexer does.
  const readsTranscriptFile = provider === 'claude' || provider === 'codex';
  const full = readsTranscriptFile && !segment.jsonlPath
    ? null
    : await sessionHistoryCache.getFullHistory({
      sessionId: `${sessionId}\u0000${segment.providerSessionId}`,
      transcriptPath: segment.jsonlPath,
      loadFull,
    }) ?? await loadFull();

  const messages: NormalizedMessage[] = (full?.messages ?? [])
    .map((message) => ({ ...message, transcriptAnchorId: undefined }));
  messages.push(createNormalizedMessage({
    // Stable across reads, so the client can tell it already has this row.
    id: `context_cleared_${segment.providerSessionId}`,
    sessionId,
    timestamp: segment.clearedAt,
    provider,
    kind: 'text',
    role: 'assistant',
    content: 'Context cleared',
    contextCleared: true,
  }));
  return messages;
}

/**
 * Reads a page of the transcript a session is running on now — its whole
 * history, unless its context was cleared, in which case only what has run
 * since the last clear.
 */
async function readCurrentContextHistory(
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  requestedLimit: number | null,
  requestedOffset: number,
): Promise<FetchHistoryResult> {
  const sessionId = session.session_id;

  // App-created sessions that never produced a provider transcript yet
  // (e.g. first message still streaming) simply have no history.
  if (!session.provider_session_id) {
    return {
      messages: [],
      total: 0,
      hasMore: false,
      offset: requestedOffset,
      limit: requestedLimit,
    };
  }

  const provider = session.provider as LLMProvider;
  const providerSessions = providerRegistry.resolveProvider(provider).sessions;
  const providerSessionId = session.provider_session_id;
  const projectPath = session.provider_project_path ?? session.project_path ?? '';

  // Claude and Codex history readers parse `jsonl_path` itself, so a page
  // can be sliced from the stat-validated full-transcript cache instead of
  // re-parsing the whole file per request. Cursor and OpenCode read their
  // messages from elsewhere; Antigravity also reads its native DB. The file stat
  // says nothing about their history — they stay on the direct path.
  const transcriptPath = provider === 'claude' || provider === 'codex'
    ? session.jsonl_path
    : null;
  const fullHistory = await sessionHistoryCache.getFullHistory({
    sessionId,
    transcriptPath,
    loadFull: (historyDependencies) => providerSessions.fetchHistory(sessionId, {
      limit: null,
      offset: 0,
      projectPath,
      providerSessionId,
      jsonlPath: session.jsonl_path ?? null,
      historyDependencies,
    }),
  });

  let result: FetchHistoryResult;
  if (fullHistory) {
    // Providers slice with this same helper, so a cached page is identical
    // to what a direct `(limit, offset)` read would have returned.
    const { page, hasMore } = sliceTailPage(fullHistory.messages, requestedLimit, Math.max(0, requestedOffset));
    result = {
      ...fullHistory,
      messages: page,
      hasMore,
      offset: requestedOffset,
      limit: requestedLimit,
    };
  } else {
    result = await providerSessions.fetchHistory(sessionId, {
      limit: requestedLimit,
      offset: requestedOffset,
      projectPath,
      providerSessionId,
      jsonlPath: session.jsonl_path ?? null,
    });
  }

  return {
    ...result,
    messages: result.messages.map((message) => ({
      ...message,
      sessionId,
    })),
  };
}

export const sessionsService = {
  /** The providers route discards only a new session whose first turn never arrived. */
  discardUnsentSession(sessionId: string): { sessionId: string; status: 'accepted' | 'deleted' | 'missing' } {
    if (chatRunRegistry.isProcessing(sessionId)) {
      return { sessionId, status: 'accepted' };
    }
    return { sessionId, status: sessionsDb.discardUnsentSession(sessionId) };
  },

  /**
   * Lists provider ids that can load session history and normalize live messages.
   */
  listProviderIds(): LLMProvider[] {
    return providerRegistry.listProviders().map((provider) => provider.id);
  },

  /**
   * Returns app-facing ids for provider runs that are currently processing,
   * plus every session whose background work outlived its turn.
   *
   * This is intentionally status-only: callers that only need sidebar activity
   * indicators should not attach to chat streams or request replayed messages.
   */
  async listRunningSessions(): Promise<RunningSessionEntry[]> {
    const entries: RunningSessionEntry[] = chatRunRegistry.listRunningRuns();
    const runningById = new Map(entries.map((entry) => [entry.sessionId, entry]));

    for (const provider of providerRegistry.listProviders()) {
      for (const { sessionId, tasks } of provider.runtime.listBackgroundWork?.() ?? []) {
        const running = runningById.get(sessionId);
        if (running) {
          running.tasks = tasks;
          continue;
        }
        const retainedRun = chatRunRegistry.getRun(sessionId);
        entries.push({
          sessionId,
          provider: provider.id,
          startedAt: Math.min(...tasks.map((task) => task.startedAt)),
          // The completed run stays in the registry for a while, and a client
          // that subscribes with its lastSeq replays the tail it missed.
          lastSeq: retainedRun?.lastSeq ?? 0,
          ...(retainedRun?.resumeOptions ? { resumeOptions: structuredClone(retainedRun.resumeOptions) } : {}),
          background: true,
          canInterrupt: false,
          tasks,
        });
      }
    }

    // The chat-run registry only knows about turns CloudCLI drives itself, so
    // without this a session working under the Claude CLI — including one
    // CloudCLI spawned for its own Shell view — looks idle. A session already
    // listed above keeps its richer entry.
    for (const live of await listBusyClaudeCliSessions()) {
      const session = sessionsDb.getSessionByProviderSessionId(live.providerSessionId);
      if (!session || runningById.has(session.session_id)) {
        continue;
      }

      entries.push({
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        startedAt: live.startedAt,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        // There is no run here to abort: the turn belongs to a CLI process
        // CloudCLI does not own, so it can be reported but not interrupted.
        canInterrupt: false,
        statusText: 'Running in the Claude CLI',
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    for (const live of await codexCliLivenessService.listSessions()) {
      if (!live.isProcessing) continue;
      const session = sessionsDb.getSessionByProviderSessionId(live.providerSessionId);
      if (session?.provider !== 'codex' || runningById.has(session.session_id)) continue;
      const entry: RunningSessionEntry = {
        sessionId: session.session_id,
        provider: 'codex',
        startedAt: live.startedAt,
        lastSeq: 0,
        canInterrupt: live.canInterrupt,
        external: true,
        statusText: 'Running in the Codex CLI',
      };
      entries.push(entry);
      runningById.set(entry.sessionId, entry);
    }

    // Native process inspection is optional display enrichment. Admission
    // still uses getSession's unavailable sentinel and remains fail-closed.
    const externalAntigravity = await antigravityCliLivenessService.listSessions().catch(() => []);
    for (const live of externalAntigravity) {
      const session = sessionsDb.getSessionByProviderSessionId(live.providerSessionId);
      if (session?.provider !== 'antigravity' || runningById.has(session.session_id)) continue;
      const entry: RunningSessionEntry = {
        sessionId: session.session_id,
        provider: 'antigravity',
        startedAt: live.startedAt,
        lastSeq: 0,
        canInterrupt: false,
        external: true,
        statusText: 'Running in the Antigravity CLI',
      };
      entries.push(entry);
      runningById.set(entry.sessionId, entry);
    }

    for (const queued of await agentxQueueService.listSessions()) {
      const session = sessionsDb.getSessionByProviderSessionId(queued.sessionId);
      if (session?.provider !== 'codex') continue;
      const entry = queuedSessionEntry(session.session_id, queued);
      const existing = runningById.get(session.session_id);
      if (existing) {
        Object.assign(existing, entry);
        delete existing.background;
      } else {
        entries.push(entry);
        runningById.set(entry.sessionId, entry);
      }
    }

    return entries;
  },

  /**
   * Chat subscribe/abort reports active turns. Send and fork pass includeIdle
   * to protect a retained native writer even when its last turn has finished.
   */
  async getExternalSessionActivity(sessionId: string, options: { includeIdle?: boolean } = {}): Promise<RunningSessionEntry | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session?.provider_session_id) return null;
    if (session.provider === 'codex') {
      const queued = await agentxQueueService.getSession(session.provider_session_id);
      if (queued) return queuedSessionEntry(sessionId, queued);
    }
    const live = session.provider === 'codex'
      ? await codexCliLivenessService.getSession(session.provider_session_id)
      : session.provider === 'antigravity'
        ? await antigravityCliLivenessService.getSession(session.provider_session_id)
        : null;
    if (!live) return null;
    const idle = 'isProcessing' in live && !live.isProcessing;
    if (idle && !options.includeIdle) return null;
    const unavailable = 'unavailable' in live && live.unavailable === true;
    return {
      sessionId,
      provider: session.provider as LLMProvider,
      startedAt: live.startedAt,
      lastSeq: 0,
      canInterrupt: live.canInterrupt,
      external: true,
      ...(unavailable ? { unavailable: true as const } : {}),
      statusText: unavailable
        ? 'Antigravity activity unavailable'
        : `${idle ? 'Open' : 'Running'} in the ${session.provider === 'antigravity' ? 'Antigravity' : 'Codex'} CLI`,
    };
  },

  /** Chat abort cancels queued recovery, or stops only this session's verified dedicated external writer. */
  async abortExternalSession(sessionId: string): Promise<boolean> {
    const queuedSession = sessionsDb.getSessionById(sessionId);
    if (queuedSession?.provider === 'codex' && queuedSession.provider_session_id
      && await agentxQueueService.cancelSession(queuedSession.provider_session_id)) return true;
    const session = sessionsDb.getSessionById(sessionId);
    return session?.provider === 'codex' && Boolean(session.provider_session_id)
      ? codexCliLivenessService.abortSession(session.provider_session_id!)
      : false;
  },

  /**
   * Returns the active conversation feed in true global activity order.
   */
  listRecentSessions(limit: number, offset: number): RecentSessionsPage {
    const page = sessionsDb.getRecentSessionsPage(limit, offset);
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();
    const conversations = page.sessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        lastActivity: session.updated_at ?? session.created_at ?? null,
      };
    });

    return {
      conversations,
      total: page.total,
      hasMore: offset + conversations.length < page.total,
    };
  },

  /** The sidebar's Projects and Conversations views use the same per-user pin list. */
  listPinnedSessions(userId: number): PinnedSessionListItem[] {
    return sessionPinsDb.list(userId).map((session) => {
      const timestamp = session.last_activity;
      const normalizedTimestamp = timestamp && /^\d{4}-\d{2}-\d{2} \d{2}:/.test(timestamp)
        ? `${timestamp.replace(' ', 'T')}Z`
        : timestamp;
      return {
        sessionId: session.session_id,
        provider: session.provider,
        projectId: session.project_id,
        ...(session.bot_session ? { botSession: true } : {}),
        projectDisplayName: resolveProjectDisplayName(session.project_path, session.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        lastActivity: normalizedTimestamp,
        forkedFromSessionId: session.forked_from_session_id,
        forkAncestors: session.forked_from_session_id ? sessionsDb.getForkAncestors(session.session_id) : [],
      };
    });
  },

  /** Pinning is idempotent and never changes session activity or project starring. */
  setSessionPinned(userId: number, sessionId: string, isPinned: boolean): PinnedSessionListItem[] {
    if (isPinned) {
      const session = sessionsDb.getSessionById(sessionId);
      if (!session) {
        throw new AppError('Session was not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
      }
      const project = session.project_path ? projectsDb.getProjectPath(session.project_path) : null;
      if (session.isArchived || project?.isArchived) {
        throw new AppError('Restore the archived session or project before pinning.', {
          code: 'SESSION_ARCHIVED', statusCode: 409,
        });
      }
    }
    sessionPinsDb.setPinned(userId, sessionId, isPinned);
    return this.listPinnedSessions(userId);
  },

  /**
   * Resolves the provider-native session id a runtime needs for resume.
   *
   * Callers hand provider runtimes the stable app session id; the provider
   * CLIs/SDKs only understand their own native id, which lives on the session
   * row. Ids without a row are assumed to be provider-native already (direct
   * API callers that reference sessions the watcher has not indexed yet).
   */
  resolveProviderSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) {
      return null;
    }

    const session = sessionsDb.getSessionById(sessionId);
    return session ? session.provider_session_id : sessionId;
  },

  /**
   * Normalizes one provider-native event into frontend session message events.
   */
  normalizeMessage(
    providerName: string,
    raw: unknown,
    sessionId: string | null,
  ): NormalizedMessage[] {
    return providerRegistry.resolveProvider(providerName).sessions.normalizeMessage(raw, sessionId);
  },

  /**
   * Allocates a stable app-facing session id before any provider run happens.
   *
   * This is the entry point of the session gateway: the frontend calls this
   * (via `POST /api/providers/sessions`) when the user starts a brand-new
   * chat, navigates to the returned id immediately, and the id never changes
   * for the lifetime of the conversation. The provider-native id is mapped to
   * this row later, when the provider runtime announces it mid-run. Its title
   * comes directly from the first visible CloudCLI message and is limited to
   * four whole words before any provider-owned storage exists.
   */
  createAppSession(
    provider: LLMProvider,
    projectPath: string,
    initialMessage: string,
  ): CreateAppSessionResult {
    const normalizedProjectPath = projectPath.trim();
    if (!normalizedProjectPath) {
      throw new AppError('projectPath is required.', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }

    const sessionId = randomUUID();
    const sessionName = buildCloudCliSessionName(initialMessage);
    sessionsDb.createAppSession(sessionId, provider, normalizedProjectPath, sessionName);

    return {
      sessionId,
      provider,
      projectPath: normalizedProjectPath,
      sessionName,
    };
  },

  /** The providers route moves the session family and notifies open workspaces. */
  moveSessionById(sessionId: string, sourceProjectId: string, targetProjectId: string) {
    const result = sessionsDb.moveSessionFamily(sessionId, sourceProjectId, targetProjectId);
    if (result.status === 'missing') {
      throw new AppError('The session or destination project is unavailable.', {
        code: 'SESSION_MOVE_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (result.status === 'stale') {
      throw new AppError('The session no longer belongs to the source project.', {
        code: 'SESSION_MOVE_SOURCE_CHANGED',
        statusCode: 409,
      });
    }

    const placement = { sourceProjectId, targetProjectId, sessionIds: result.sessionIds };
    if (placement.sessionIds.length > 0) {
      broadcastToConnectedClients(JSON.stringify({ kind: 'sessions_moved', ...placement }));
    }
    return placement;
  },

  /**
   * Branches a session into an independent one containing its conversation up
   * to `upToAnchorId` (the whole thing when omitted).
   *
   * The source is left completely untouched — this is the "try two approaches"
   * action, not a destructive one.
   */
  async forkSessionById(
    sessionId: string,
    options: { upToAnchorId?: string; title?: string } = {},
  ): Promise<CreateAppSessionResult> {
    if (sessionsBeingRemoved.has(sessionId)) {
      throw new AppError('This session is being removed.', { code: 'SESSION_BUSY', statusCode: 409 });
    }
    forksInProgress.set(sessionId, (forksInProgress.get(sessionId) ?? 0) + 1);
    try {
      const source = sessionsDb.getSessionById(sessionId);
      if (!source) {
        throw new AppError(`Session "${sessionId}" was not found.`, {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }

      const provider = source.provider as LLMProvider;
      const external = await this.getExternalSessionActivity(sessionId, { includeIdle: true });
      if (chatRunRegistry.isProcessing(sessionId) || external) {
        throw new AppError(external?.statusText === 'Open in the Codex CLI'
          ? 'Close this session in the Codex CLI before forking; its writer is still open.'
          : 'Wait for this session to finish or stop it before forking.', {
          code: 'RUN_IN_PROGRESS',
          statusCode: 409,
        });
      }
      const fork = providerRegistry.resolveProvider(provider).fork;
      if (!fork) {
        throw new AppError(`Sessions cannot be forked for provider "${provider}".`, {
          code: 'FORK_NOT_SUPPORTED',
          statusCode: 409,
        });
      }

      // A session that has never run has no transcript to copy, so there is
      // nothing a fork of it could resume from.
      if (!source.provider_session_id || !source.jsonl_path) {
        throw new AppError('This session has not produced a transcript yet.', {
          code: 'FORK_SOURCE_NOT_READY',
          statusCode: 409,
        });
      }

      const sessionName = options.title?.trim()
        || `${source.custom_name?.trim() || 'Session'} (fork)`;

      const forked = await fork.forkSession({
        providerSessionId: source.provider_session_id,
        jsonlPath: source.jsonl_path,
        projectPath: source.provider_project_path ?? source.project_path ?? '',
        upToAnchorId: options.upToAnchorId,
        title: sessionName,
      });

      const forkSessionId = randomUUID();
      try {
        sessionsDb.createForkedSession({
          sessionId: forkSessionId,
          provider,
          projectPath: source.project_path ?? '',
          customName: sessionName,
          providerSessionId: forked.providerSessionId,
          jsonlPath: forked.jsonlPath,
          forkedFromSessionId: sessionId,
          // A fork that silently dropped to the catalog default would answer
          // differently from the conversation it was branched from.
          model: source.model,
          effort: source.effort,
          permissionMode: source.permission_mode,
        });
      } catch (error) {
        await forked.dispose?.();
        throw error;
      }

      await broadcastSessionUpserted(forkSessionId);

      return {
        sessionId: forkSessionId,
        provider,
        projectPath: sessionsDb.getSessionById(forkSessionId)?.project_path ?? '',
        sessionName,
      };
    } finally {
      const remaining = (forksInProgress.get(sessionId) ?? 1) - 1;
      if (remaining) forksInProgress.set(sessionId, remaining);
      else forksInProgress.delete(sessionId);
    }
  },

  /**
   * Resolves the provider-native id only for an explicit user copy action.
   * Normal session payloads continue to expose only the stable app id.
   */
  getProviderSessionId(sessionId: string): string {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!session.provider_session_id) {
      throw new AppError('This session ID is not available yet.', {
        code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE',
        statusCode: 409,
      });
    }

    return session.provider_session_id;
  },

  /**
   * Fetches persisted history by app session id.
   *
   * Provider and provider-specific lookup hints are resolved from the indexed
   * session metadata in the database. The provider adapter receives the
   * provider-native session id (the one written into transcripts on disk),
   * and every returned message is remapped back to the app session id so
   * provider ids never reach the frontend.
   */
  /**
   * Resolves where a conversation must resume from so that one already-sent
   * message, and everything after it, is replaced.
   *
   * Returns `null` when the provider cannot do this at all, which is how the
   * chat gateway knows to refuse the request rather than silently sending the
   * edit as a new message at the end of the conversation.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null } | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    if (!sessions.resolveEditAnchor) {
      return null;
    }

    return sessions.resolveEditAnchor(sessionId, anchorId);
  },

  /**
   * Whether editing a message on this session's provider means rewinding it on
   * disk first, rather than handing the anchor to the runtime as a resume
   * option.
   *
   * Answering this without doing anything is the point: the rewind moves the
   * session onto a different provider transcript and cannot be undone, so the
   * gateway has to know which shape the run takes before it commits to one.
   */
  providerRewindsForEdit(sessionId: string): boolean {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return Boolean(providerRegistry.resolveProvider(session.provider as LLMProvider).sessions.rewindSession);
  },

  /**
   * Rewinds a session on disk so `keepThroughId` is the last row it holds.
   *
   * Only call this once the run is admitted — see `providerRewindsForEdit`.
   */
  async rewindSessionForEdit(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    if (!sessions.rewindSession) return;
    await sessions.rewindSession(sessionId, keepThroughId);
    if (session.provider === 'codex') {
      try {
        sessionRuntimeFailuresDb.clearUnbound(sessionId);
      } catch (error) {
        // The native rewind already succeeded. Let the admitted edit continue.
        console.warn('[Sessions] Could not clear pre-transcript Codex failures after rewind', { sessionId }, error);
      }
    }
  },

  /**
   * Clears a session's context. The session keeps its id, its name and its
   * whole visible history; the next message starts a new provider session, so
   * the model reads none of what came before.
   *
   * `cleared` is false when there was nothing to clear — the session has not
   * run since it was created or last cleared. Refused while the session is
   * working: a turn or background task still writing to the old transcript
   * would be answering into a context the user has already left.
   */
  async clearSessionContext(sessionId: string): Promise<{ sessionId: string; cleared: boolean }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = session.provider as LLMProvider;
    if (!providerCapabilitiesService.getProviderCapabilities(provider)?.supportsContextClearing) {
      throw new AppError(`Context cannot be cleared for provider "${provider}".`, {
        code: 'CONTEXT_CLEAR_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    const hasBackgroundWork = (providerRegistry.resolveProvider(provider).runtime.listBackgroundWork?.() ?? [])
      .some((entry) => entry.sessionId === sessionId);
    if (chatRunRegistry.isProcessing(sessionId) || hasBackgroundWork) {
      throw new AppError('Wait for the session to finish, or stop it, before clearing its context.', {
        code: 'SESSION_BUSY',
        statusCode: 409,
      });
    }

    // A session cleared seconds after a turn may not have been indexed yet,
    // and the transcript path is what the earlier conversation is read back
    // through. Index what was written since the session began, so the path is
    // on the row before the row lets go of it. Best effort: the indexer also
    // records the path when it meets the file later.
    if (session.provider_session_id && !session.jsonl_path) {
      try {
        await providerRegistry.resolveProvider(provider).sessionSynchronizer
          .synchronize(new Date(session.created_at));
      } catch (error) {
        console.warn(`[Sessions] Could not index session ${sessionId} before clearing its context:`, error);
      }
    }

    const cleared = sessionsDb.clearProviderSessionContext(sessionId);
    if (cleared) {
      // The cached transcript is the one the session just left.
      sessionHistoryCache.invalidate(sessionId);
      await broadcastSessionUpserted(sessionId);
    }

    return { sessionId, cleared };
  },

  async fetchHistory(
    sessionId: string,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset'> = {},
  ): Promise<FetchHistoryResult> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = session.provider as LLMProvider;
    const projectPath = session.provider_project_path ?? session.project_path ?? '';
    const requestedLimit = options.limit ?? null;
    const requestedOffset = options.offset ?? 0;
    const clearedSegments = sessionsDb.getClearedContextSegments(sessionId);
    const visibleProviderIds = new Set([session.provider_session_id, ...clearedSegments.map((segment) => segment.providerSessionId)]);
    const failures = provider === 'codex'
      ? sessionRuntimeFailuresDb.list(sessionId).filter((failure) => visibleProviderIds.has(failure.diagnostics.providerSessionId)
        || failure.diagnostics.providerSessionId === null)
      : [];
    if (clearedSegments.length === 0 && failures.length === 0) {
      return readCurrentContextHistory(session, requestedLimit, requestedOffset);
    }

    // Read closed contexts before the live transcript. Durable failures must
    // merge after the transcript cache and before pagination, including a
    // failed first launch without a native transcript or a cleared context.
    const messages: NormalizedMessage[] = [];
    for (const segment of clearedSegments) {
      messages.push(...await readClearedContextSegment(sessionId, provider, projectPath, segment));
    }
    let current: FetchHistoryResult;
    let historyWarning: NormalizedMessage | undefined;
    try {
      current = await readCurrentContextHistory(session, null, 0);
    } catch (error) {
      if (failures.length === 0 || !(error instanceof AppError)
        || !['CODEX_HISTORY_SOURCE_UNAVAILABLE', 'CODEX_HISTORY_SOURCE_INVALID'].includes(error.code)) {
        throw error;
      }
      // Keep saved failures visible and retry the native read on the next request.
      current = { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
      historyWarning = createNormalizedMessage({
        id: `codex-history-error-${session.provider_session_id}`, sessionId, kind: 'error', provider: 'codex',
        timestamp: failures[failures.length - 1].timestamp, content: `${error.message} (${error.code})`,
      });
    }
    messages.push(...current.messages);
    const nativeErrors = messages.filter((message) => message.kind === 'error');
    for (const failure of failures) {
      const alreadyVisible = nativeErrors.some((message) =>
        message.timestamp >= failure.startedAt && message.timestamp <= failure.timestamp);
      if (!alreadyVisible) {
        messages.push(createNormalizedMessage({
          id: failure.id, sessionId, timestamp: failure.timestamp,
          provider: 'codex', kind: 'error', content: failure.content,
        }));
      }
    }
    if (historyWarning) messages.push(historyWarning);
    if (failures.length > 0) messages.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const { page, hasMore } = sliceTailPage(messages, requestedLimit, Math.max(0, requestedOffset));
    return {
      ...current,
      messages: page.map((message) => ({ ...message, sessionId })),
      total: messages.length,
      hasMore,
      offset: requestedOffset,
      limit: requestedLimit,
      // A cleared session must drop the old usage until a new context runs.
      ...(clearedSegments.length > 0 && !session.provider_session_id ? { tokenUsage: null } : {}),
    };
  },

  /**
   * Reads what one agent of a workflow run did, for the card that opened it.
   *
   * Not found covers both a provider that spawns no workflow agents and a run
   * that left no transcript for this agent: either way there is nothing to
   * show, and the card says so in one line.
   */
  async readWorkflowAgentActivity(sessionId: string, runId: string, agentId: string): Promise<WorkflowAgentActivity> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const activity = await sessions.readWorkflowAgentActivity?.(sessionId, runId, agentId);
    if (!activity) {
      throw new AppError(`Workflow agent "${agentId}" was not found.`, {
        code: 'WORKFLOW_AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return activity;
  },

  /**
   * Resolves one session (by app id, falling back to the provider-native id)
   * to its metadata plus the owning project.
   *
   * This backs deep links like `/session/:sessionId`: the frontend's paginated
   * project payloads only carry each project's first session page, so a
   * session opened directly by URL may not be present client-side at all —
   * this lookup is the authoritative way to learn which project owns it.
   */
  getSessionDetailsById(sessionId: string): SessionDetails {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const projectPath = session.project_path?.trim() ? session.project_path : null;
    const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;

    return {
      sessionId: session.session_id,
      provider: session.provider as LLMProvider,
      summary: session.custom_name?.trim() || '',
      createdAt: session.created_at ?? null,
      updatedAt: session.updated_at ?? null,
      lastActivity: session.updated_at ?? session.created_at ?? null,
      isArchived: Boolean(session.isArchived),
      project: project && projectPath
        ? {
            projectId: project.project_id,
            path: projectPath,
            fullPath: projectPath,
            displayName: resolveProjectDisplayName(projectPath, project.custom_project_name),
            isStarred: Boolean(project.isStarred),
            isArchived: Boolean(project.isArchived),
          }
        : null,
    };
  },

  /**
   * Returns archived sessions with enough project metadata for the sidebar to
   * group, filter, open, and restore them without a per-row follow-up query.
   */
  listArchivedSessions(): ArchivedSessionListItem[] {
    const archivedSessions = sessionsDb.getArchivedSessions();
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();

    return archivedSessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectPath,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        createdAt: session.created_at ?? null,
        updatedAt: session.updated_at ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isProjectArchived: Boolean(project?.isArchived),
      };
    });
  },

  /** Supplies the sidebar with the exact branch size and deletion blockers. */
  async getSessionRemovalPreview(sessionId: string, force: boolean) {
    const sessions = getRemovalSessions(sessionId, force);
    const sessionIds = sessions.map((session) => session.session_id);
    const transcripts = force ? getRemovalTranscripts(sessions) : new Map<string, string[]>();
    const codexPaths = new Set(sessions.filter((session) => session.provider === 'codex')
      .flatMap((session) => transcripts.get(session.session_id) ?? []));
    const dependents = await findCodexHistoryDependents(codexPaths, new Set([sessionId]));

    return {
      sessionCount: sessions.length,
      archivedDescendantCount: sessions.slice(1).filter((session) => session.isArchived).length,
      scope: removalScope(sessions, force),
      singleBlockers: getRemovalBlockers(dependents, [sessionId], transcripts),
      branchBlockers: getRemovalBlockers(dependents, sessionIds, transcripts),
    };
  },

  /**
   * Archives or permanently deletes one session, or the confirmed fork
   * branch. Existing callers without a scope still act on one session.
   */
  async deleteOrArchiveSessionById(
    sessionId: string,
    options: RemovalOptions = {},
  ): Promise<RemovedSessions & { sessionId: string; action: 'archived' | 'deleted'; deletedFromDisk: boolean }> {
    const force = Boolean(options.force);
    const branch = getRemovalSessions(sessionId, force);
    if (options.includeDescendants && options.expectedScope !== removalScope(branch, force)) {
      throw new AppError('The fork branch changed. Review the updated sessions before continuing.', {
        code: 'SESSION_REMOVAL_SCOPE_CHANGED', statusCode: 409,
      });
    }

    const sessions = options.includeDescendants ? branch : branch.slice(0, 1);
    const sessionIds = sessions.map((session) => session.session_id);
    const projectPath = sessions[0].project_path;
    const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;
    const removed = {
      sessionIds,
      projectId: project?.project_id ?? null,
      activeSessionIds: project?.isArchived ? [] : sessions.filter((session) => !session.isArchived)
        .map((session) => session.session_id),
    };
    if (sessionIds.some((id) => sessionsBeingRemoved.has(id) || forksInProgress.has(id)
      || (options.includeDescendants && chatRunRegistry.isProcessing(id)))) {
      throw new AppError('Wait for the affected sessions to finish before continuing.', {
        code: 'SESSION_BUSY', statusCode: 409,
      });
    }
    sessionIds.forEach((id) => sessionsBeingRemoved.add(id));
    try {
      if (options.includeDescendants && sessions[0].provider === 'claude') {
        const nativeIds = new Set(sessions.map((session) => session.provider_session_id));
        const nativeBusy = await listBusyClaudeCliSessions();
        if (nativeBusy.some((live) => nativeIds.has(live.providerSessionId))) {
          throw new AppError('Wait for the affected sessions to finish before continuing.', {
            code: 'SESSION_BUSY', statusCode: 409,
          });
        }
      }

      const transcripts = force && options.deletedFromDisk ? getRemovalTranscripts(sessions) : new Map<string, string[]>();
      const codexPaths = new Set(sessions.filter((session) => session.provider === 'codex')
        .flatMap((session) => transcripts.get(session.session_id) ?? []));
      const dependents = await findCodexHistoryDependents(codexPaths, new Set(sessionIds), true);
      const blockers = getRemovalBlockers(dependents, sessionIds, transcripts);
      if (blockers.length) {
        throw new AppError('Other Codex sessions reference transcripts that would be erased.', {
          code: 'SESSION_HISTORY_IN_USE', statusCode: 409, details: { blockers },
        });
      }
      if (options.includeDescendants) {
        if (sessionIds.some((id) => chatRunRegistry.isProcessing(id))) {
          throw new AppError('Wait for the affected sessions to finish before continuing.', {
            code: 'SESSION_BUSY', statusCode: 409,
          });
        }
        if (options.expectedScope !== removalScope(getRemovalSessions(sessionId, force), force)) {
          throw new AppError('The fork branch changed. Review the updated sessions before continuing.', {
            code: 'SESSION_REMOVAL_SCOPE_CHANGED', statusCode: 409,
          });
        }
      }

      if (!force) {
        sessionsDb.archiveSessions(sessionIds);
        return { sessionId, ...removed, action: 'archived', deletedFromDisk: false };
      }
      const deletedFromDisk = await deleteSessionFiles(removed, new Set(Array.from(transcripts.values()).flat()));
      return { sessionId, ...removed, action: 'deleted', deletedFromDisk };
    } finally {
      sessionIds.forEach((id) => sessionsBeingRemoved.delete(id));
    }
  },

  /**
   * Restores one archived session back into the active sidebar lists.
   */
  restoreSessionById(sessionId: string): { sessionId: string; isArchived: false } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionIsArchived(sessionId, false);
    return { sessionId, isArchived: false };
  },

  /**
   * Renames one session by id without requiring the caller to pass provider.
   */
  renameSessionById(sessionId: string, summary: string): { sessionId: string; summary: string } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionCustomName(sessionId, summary);
    return { sessionId, summary };
  },
};
