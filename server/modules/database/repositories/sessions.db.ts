import { sessionDisplayName } from '@/modules/database/repositories/session-title.db.js';
import { getConnection } from '@/modules/database/connection.js';
import { codexHistoryReferencesDb } from '@/modules/database/repositories/codex-history-references.db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { normalizeProjectPath } from '@/shared/index.js';
import type { ClearedContextSegment, SessionForkAncestor } from '@/shared/index.js';

type SessionRow = {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
  project_path: string | null;
  provider_project_path: string | null;
  jsonl_path: string | null;
  custom_name: string | null;
  /** Model this session runs with; NULL until the app records one for it. */
  model: string | null;
  /** Reasoning effort this session runs with; NULL until the app records one. */
  effort: string | null;
  /** Permission mode this session runs with; NULL until the app records one. */
  permission_mode: string | null;
  /** The app session this one was branched from; NULL unless it is a fork. */
  forked_from_session_id: string | null;
  isArchived: number;
  created_at: string;
  updated_at: string;
};

type RecentSessionsPage = {
  sessions: SessionRow[];
  total: number;
};

// The caller's transaction replaces a duplicate row. Keep its pins and native
// children attached to the canonical app session when its id changes.
function replaceSessionPreservingReferences(sourceId: string, targetId: string, replace: () => void): void {
  const db = getConnection();
  const pins = sourceId === targetId ? [] : db.prepare(
    'SELECT pin_id, user_id FROM session_pins WHERE session_id = ?'
  ).all(sourceId) as Array<{ pin_id: number; user_id: number }>;
  replace();
  const restore = db.prepare('INSERT OR IGNORE INTO session_pins (pin_id, user_id, session_id) VALUES (?, ?, ?)');
  for (const pin of pins) restore.run(pin.pin_id, pin.user_id, targetId);
  if (sourceId !== targetId) {
    db.prepare(`UPDATE sessions SET forked_from_session_id = ?
      WHERE forked_from_session_id = ? AND native_fork_parent_id IS NOT NULL AND session_id <> ?`
    ).run(targetId, sourceId, targetId);
  }
}

const botUuid = [8, 4, 4, 4, 12].map(size => '[0-9a-fA-F]'.repeat(size)).join('-');
const sessionFolder = "rtrim(replace(coalesce(sessions.project_path, ''), char(92), '/'), '/')";
// Sessions and pin repositories share the reserved folder rules even after a bot or rule is removed.
export const BOT_SESSION_SQL = `(
  ${sessionFolder} GLOB '*/.cloudcli-bots/${botUuid}'
  OR ${sessionFolder} GLOB '*-worktrees/bot-${botUuid}'
)`;

const SESSION_ROW_COLUMNS =
  'session_id, provider, provider_session_id, project_path, provider_project_path, jsonl_path, custom_name, model, effort, permission_mode, forked_from_session_id, isArchived, created_at, updated_at';

const SQLITE_UTC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function normalizeTimestamp(value?: string): string | null {
  if (!value) return null;

  // SQLite CURRENT_TIMESTAMP is stored as UTC without a timezone suffix.
  // Normalize it here so every session reader returns canonical ISO strings
  // and the sidebar never interprets fresh rows as local-time "hours old".
  const normalizedValue = SQLITE_UTC_TIMESTAMP_REGEX.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;

  const parsed = new Date(normalizedValue);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString();
}

function normalizeSessionRow<T extends SessionRow | null | undefined>(row: T): T {
  if (!row) {
    return row;
  }

  return {
    ...row,
    custom_name: sessionDisplayName(row),
    created_at: normalizeTimestamp(row.created_at) ?? row.created_at,
    updated_at: normalizeTimestamp(row.updated_at) ?? row.updated_at,
  };
}

function normalizeSessionRows(rows: SessionRow[]): SessionRow[] {
  return rows.map((row) => normalizeSessionRow(row) as SessionRow);
}

function normalizeProjectPathForProvider(provider: string, projectPath: string): string {
  void provider;
  return normalizeProjectPath(projectPath);
}

/** Providers, Projects and WebSocket use this repository to persist and read app sessions. */
export const sessionsDb = {
  /** The WebSocket module checks this before admitting an idempotent retry. */
  wasClientSendAccepted(sessionId: string, requestId: string): boolean {
    const db = getConnection();
    return Boolean(db.prepare(
      'SELECT 1 FROM session_send_receipts WHERE session_id = ? AND request_id = ?'
    ).get(sessionId, requestId));
  },

  /**
   * The WebSocket module timestamps user echoes with this durable acceptance
   * time. SQLite's UTC value is returned as ISO 8601, including for retries;
   * missing receipts or legacy null timestamps return null.
   */
  getAcceptedClientSendTimestamp(sessionId: string, requestId: string): string | null {
    const row = getConnection().prepare(
      `SELECT strftime('%Y-%m-%dT%H:%M:%fZ', accepted_at) AS timestamp
       FROM session_send_receipts WHERE session_id = ? AND request_id = ?`
    ).get(sessionId, requestId) as { timestamp: string | null } | undefined;
    return row?.timestamp ?? null;
  },

  /** The WebSocket module stores acceptance before provider execution begins. */
  recordAcceptedClientSend(sessionId: string, requestId: string): void {
    const db = getConnection();
    db.prepare(
      'INSERT OR IGNORE INTO session_send_receipts (session_id, request_id) VALUES (?, ?)'
    ).run(sessionId, requestId);
  },

  /**
   * The providers module calls this after an unconfirmed first send. Its
   * transaction makes deletion and the receipt check indivisible: a late
   * frame cannot start a run for the deleted session.
   */
  discardUnsentSession(sessionId: string): 'accepted' | 'deleted' | 'missing' {
    const db = getConnection();
    return db.transaction(() => {
      const row = db.prepare(
        'SELECT provider_session_id FROM sessions WHERE session_id = ?'
      ).get(sessionId) as { provider_session_id: string | null } | undefined;
      if (!row) return 'missing';
      if (row.provider_session_id || db.prepare(
        'SELECT 1 FROM session_send_receipts WHERE session_id = ? LIMIT 1'
      ).get(sessionId)) return 'accepted';
      db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
      return 'deleted';
    })();
  },

  /**
   * Upserts one session row discovered on disk by a provider synchronizer.
   *
   * The given id is the provider-native session id. Rows are keyed by
   * `provider_session_id` so a session that was first created by the app
   * (with an app-allocated `session_id`) is updated in place once its
   * transcript shows up on disk, instead of producing a duplicate row. An
   * app-created row keeps its existing name; synchronizer names only update
   * rows that were themselves created by indexing provider storage.
   */
  createSession(
    providerSessionId: string,
    provider: string,
    projectPath: string,
    customName?: string,
    createdAt?: string,
    updatedAt?: string,
    jsonlPath?: string | null,
    nativeForkParentId?: string,
  ): string {
    const db = getConnection();
    const createdAtValue = normalizeTimestamp(createdAt);
    const updatedAtValue = normalizeTimestamp(updatedAt);
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);
    const nativeParent = nativeForkParentId && nativeForkParentId !== providerSessionId
      ? nativeForkParentId : null;

    const existing = db
      .prepare(
        `SELECT session_id, provider_project_path FROM sessions
         WHERE provider_session_id = ? AND provider = ?
         LIMIT 1`
      )
      .get(providerSessionId, provider) as Pick<SessionRow, 'session_id' | 'provider_project_path'> | undefined;

    // A manually filed session already references its chosen project. Its
    // provider scan must not resurrect the original project or refile it.
    const known = existing ?? sessionsDb.getSessionById(providerSessionId);
    if (!known?.provider_project_path) {
      projectsDb.createProjectPath(normalizedProjectPath);
    }

    if (existing) {
      db.prepare(
        `UPDATE sessions SET
           provider = ?,
           updated_at = COALESCE(?, CURRENT_TIMESTAMP),
           project_path = CASE WHEN provider_project_path IS NULL THEN ? ELSE project_path END,
           jsonl_path = ?,
           native_fork_parent_id = CASE WHEN session_id = provider_session_id
             THEN COALESCE(native_fork_parent_id, ?) ELSE native_fork_parent_id END,
           isArchived = CASE WHEN ? IS NULL OR julianday(?) > julianday(updated_at) THEN 0 ELSE isArchived END,
           custom_name = CASE
             WHEN session_id <> provider_session_id AND custom_name IS NOT NULL THEN custom_name
             ELSE COALESCE(?, custom_name)
           END
         WHERE session_id = ?`
      ).run(
        provider,
        updatedAtValue,
        normalizedProjectPath,
        jsonlPath ?? null,
        nativeParent,
        updatedAtValue,
        updatedAtValue,
        customName ?? null,
        existing.session_id
      );

      return existing.session_id;
    }

    // Sessions created outside the app (directly via the provider CLI) are
    // keyed by the provider-native id for both columns. The ON CONFLICT path
    // covers legacy rows that predate the provider_session_id mapping.
    db.prepare(
      `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path, native_fork_parent_id, isArchived, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP))
       ON CONFLICT(session_id) DO UPDATE SET
         provider = excluded.provider,
         provider_session_id = excluded.provider_session_id,
         updated_at = excluded.updated_at,
         project_path = CASE WHEN sessions.provider_project_path IS NULL THEN excluded.project_path ELSE sessions.project_path END,
         jsonl_path = excluded.jsonl_path,
         native_fork_parent_id = COALESCE(sessions.native_fork_parent_id, excluded.native_fork_parent_id),
         isArchived = CASE WHEN ? IS NULL OR julianday(excluded.updated_at) > julianday(sessions.updated_at) THEN 0 ELSE sessions.isArchived END,
         custom_name = CASE
           WHEN sessions.session_id <> sessions.provider_session_id AND sessions.custom_name IS NOT NULL
             THEN sessions.custom_name
           ELSE COALESCE(excluded.custom_name, sessions.custom_name)
         END`
    ).run(
      providerSessionId,
      provider,
      providerSessionId,
      customName ?? null,
      normalizedProjectPath,
      jsonlPath ?? null,
      nativeParent,
      createdAtValue,
      updatedAtValue,
      updatedAtValue
    );

    return providerSessionId;
  },

  /** Providers recover the original parent of a native session after an in-app edit or clear. */
  recordSupersededNativeForkParent(provider: string, nativeId: string, parentNativeId: string): void {
    if (nativeId === parentNativeId) return;
    getConnection().prepare(`
      UPDATE sessions SET native_fork_parent_id = ?
      WHERE provider = ? AND session_id = ? AND native_fork_parent_id IS NULL
        AND forked_from_session_id IS NULL
    `).run(parentNativeId, provider, nativeId);
  },

  /**
   * Providers calls this after importing files. Keep the native id until the
   * parent is indexed, then store its stable app id. Links already set by the
   * app or by a previous import survive transcript rewrites and re-indexing.
   * The watcher passes one touched row and receives only newly linked child ids.
   */
  reconcileNativeForks(sessionId?: string): string[] {
    const rows = getConnection().prepare(`
      UPDATE sessions AS child
      SET forked_from_session_id = parent.session_id
      FROM sessions AS parent
      WHERE child.forked_from_session_id IS NULL
        AND child.native_fork_parent_id IS NOT NULL
        AND child.provider = parent.provider
        AND child.project_path = parent.project_path
        AND child.session_id <> parent.session_id
        AND (parent.provider_session_id = child.native_fork_parent_id OR parent.session_id = (
          SELECT session_id FROM superseded_provider_sessions
          WHERE provider = child.provider AND provider_session_id = child.native_fork_parent_id
        ))
        ${sessionId === undefined ? '' : 'AND (child.session_id = ? OR parent.session_id = ?)'}
      RETURNING session_id
    `).all(...(sessionId === undefined ? [] : [sessionId, sessionId])) as Array<{ session_id: string }>;
    return rows.map((row) => row.session_id);
  },

  /**
   * The providers service files a complete fork family in one transaction.
   * Walk upward and downward so every same-project relative moves, even through
   * archived rows and when the selected row is an off-page ancestor or child.
   */
  moveSessionFamily(sessionId: string, sourceProjectId: string, targetProjectId: string) {
    const db = getConnection();
    return db.transaction(() => {
      const session = sessionsDb.getSessionById(sessionId);
      const source = projectsDb.getProjectById(sourceProjectId);
      const target = projectsDb.getProjectById(targetProjectId);
      if (!session || session.isArchived || !target || target.isArchived) {
        return { status: 'missing' } as const;
      }
      if (session.project_path === target.project_path) {
        return { status: 'moved', sessionIds: [] } as const;
      }
      if (!source || source.isArchived || session.project_path !== source.project_path) {
        return { status: 'stale' } as const;
      }

      const moved = db.prepare(`
        WITH RECURSIVE family(id, parent_id) AS (
          SELECT session_id, forked_from_session_id FROM sessions WHERE session_id = @sessionId
          UNION
          SELECT parent.session_id, parent.forked_from_session_id
          FROM family JOIN sessions AS parent ON parent.session_id = family.parent_id
          WHERE parent.project_path = @source AND parent.provider = @provider
          UNION
          SELECT child.session_id, child.forked_from_session_id
          FROM family JOIN sessions AS child ON child.forked_from_session_id = family.id
          WHERE child.project_path = @source AND child.provider = @provider
        )
        UPDATE sessions
        SET provider_project_path = COALESCE(provider_project_path, project_path),
            project_path = @target
        WHERE session_id IN (SELECT id FROM family)
        RETURNING session_id
      `).all({
        sessionId,
        source: source.project_path,
        target: target.project_path,
        provider: session.provider,
      }) as Pick<SessionRow, 'session_id'>[];

      return { status: 'moved', sessionIds: moved.map((row) => row.session_id) } as const;
    }).immediate();
  },

  /**
   * Inserts one app-allocated session row before any provider run happens.
   *
   * The session gateway uses this when the frontend starts a brand-new chat:
   * `session_id` is the stable app-facing id, while `provider_session_id`
   * stays NULL until the provider runtime announces its own id and
   * `assignProviderSessionId` records the mapping. `customName` is derived
   * from the first visible CloudCLI message by the sessions service.
   */
  createAppSession(
    sessionId: string,
    provider: string,
    projectPath: string,
    customName?: string,
  ): string {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);

    projectsDb.createProjectPath(normalizedProjectPath);

    db.prepare(
      `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path, isArchived, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, NULL, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).run(sessionId, provider, customName ?? null, normalizedProjectPath);

    return sessionId;
  },

  /**
   * Inserts a session that already has its provider artifact on disk.
   *
   * Unlike `createAppSession` this writes `provider_session_id` and
   * `jsonl_path` immediately, because a fork's transcript file exists before
   * the row does — and the filesystem watcher would otherwise index it as an
   * unrelated session under its own id.
   */
  createForkedSession(input: {
    sessionId: string;
    provider: string;
    projectPath: string;
    customName: string | null;
    providerSessionId: string;
    jsonlPath: string;
    forkedFromSessionId: string;
    model: string | null;
    effort: string | null;
    permissionMode?: string | null;
  }): string {
    const db = getConnection();
    // The watcher may already have created a row for the new transcript. Its
    // id is the provider-native one, which is what this row claims, so replace
    // it rather than leaving two sidebar entries for one conversation.
    db.transaction(() => replaceSessionPreservingReferences(input.providerSessionId, input.sessionId, () => {
      // The source can move while the provider makes the native copy. Read its
      // placement at insert time and keep the native copy in its original cwd.
      const source = sessionsDb.getSessionById(input.forkedFromSessionId);
      const movedSource = source?.provider === input.provider && source.provider_project_path ? source : null;
      const projectPath = movedSource?.project_path ?? normalizeProjectPathForProvider(input.provider, input.projectPath);
      if (!movedSource?.project_path) projectsDb.createProjectPath(projectPath);

      db.prepare('DELETE FROM sessions WHERE session_id = ? AND session_id <> ?')
        .run(input.providerSessionId, input.sessionId);
      db.prepare(
        `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, provider_project_path, jsonl_path, model, effort, permission_mode, forked_from_session_id, isArchived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`
      ).run(
        input.sessionId,
        input.provider,
        input.providerSessionId,
        input.customName,
        projectPath,
        movedSource?.provider_project_path ?? null,
        input.jsonlPath,
        input.model,
        input.effort,
        input.permissionMode ?? null,
        input.forkedFromSessionId,
      );
    }))();

    return input.sessionId;
  },

  /**
   * Records the provider-native session id for one app-allocated session.
   *
   * If the filesystem watcher indexed the provider transcript before this
   * mapping was recorded (a duplicate row keyed by the provider id exists),
   * the duplicate is merged into the app row: its transcript path and name
   * are adopted and the duplicate row is removed. Runs in a transaction so
   * the sidebar can never observe both rows at once.
   */
  assignProviderSessionId(sessionId: string, providerSessionId: string): void {
    const db = getConnection();

    const merge = db.transaction(() => {
      const duplicate = db
        .prepare(
          `SELECT ${SESSION_ROW_COLUMNS} FROM sessions
           WHERE (session_id = ? OR provider_session_id = ?)
             AND session_id <> ?
           LIMIT 1`
        )
        .get(providerSessionId, providerSessionId, sessionId) as SessionRow | undefined;

      if (duplicate) {
        replaceSessionPreservingReferences(duplicate.session_id, sessionId, () => {
          db.prepare('DELETE FROM sessions WHERE session_id = ?').run(duplicate.session_id);
          db.prepare(
            `UPDATE sessions SET
               provider_session_id = ?,
               jsonl_path = COALESCE(jsonl_path, ?),
               custom_name = COALESCE(custom_name, ?),
               updated_at = CURRENT_TIMESTAMP
             WHERE session_id = ?`
          ).run(providerSessionId, duplicate.jsonl_path, duplicate.custom_name, sessionId);
        });
        return;
      }

      db.prepare(
        `UPDATE sessions SET
           provider_session_id = ?,
           updated_at = CURRENT_TIMESTAMP
         WHERE session_id = ?`
      ).run(providerSessionId, sessionId);
    });

    merge();
  },

  /**
   * Moves one session onto a different provider session and transcript.
   *
   * Only editing a message on a provider that has to branch to rewind (Codex)
   * does this — an ordinary run keeps the same provider session for its whole
   * life. `assignProviderSessionId` cannot be used for it: that one keeps the
   * existing `jsonl_path` on purpose, so a session repointed with it would
   * claim the new thread while still reading the old transcript.
   *
   * The watcher may already have indexed the new transcript under its own id.
   * That row is the same conversation this one is about to become, so it is
   * replaced rather than left behind as a second sidebar entry.
   */
  repointSessionToProviderSession(
    sessionId: string,
    input: { providerSessionId: string; jsonlPath: string },
  ): void {
    const db = getConnection();

    db.transaction(() => replaceSessionPreservingReferences(input.providerSessionId, sessionId, () => {
      db.prepare('DELETE FROM sessions WHERE session_id = ? AND session_id <> ?')
        .run(input.providerSessionId, sessionId);
      db.prepare(
        `UPDATE sessions SET
           provider_session_id = ?,
           jsonl_path = ?,
           updated_at = CURRENT_TIMESTAMP
         WHERE session_id = ?`
      ).run(input.providerSessionId, input.jsonlPath, sessionId);
    }))();
  },

  /**
   * Detaches a session from its provider session so the next run starts a new
   * one.
   *
   * Used when an edit replaces the very first prompt: there is no conversation
   * left to branch from, so the session starts over instead.
   */
  detachProviderSession(sessionId: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions SET
         provider_session_id = NULL,
         jsonl_path = NULL,
         updated_at = CURRENT_TIMESTAMP
       WHERE session_id = ?`
    ).run(sessionId);
  },

  /**
   * Moves a session onto the provider session that replaced its conversation.
   *
   * The one it leaves is recorded as superseded so the indexer does not offer
   * it back. The transcript path is cleared unless the indexer already saw the
   * new file, in which case its row is merged here; otherwise the indexer
   * fills the path in, as it does for a brand-new chat.
   *
   * Used by the chat run registry when an edit of the first prompt announces
   * its new provider session.
   */
  replaceProviderSession(sessionId: string, providerSessionId: string): void {
    const db = getConnection();

    db.transaction(() => {
      const session = db
        .prepare('SELECT provider, provider_session_id, jsonl_path FROM sessions WHERE session_id = ?')
        .get(sessionId) as Pick<SessionRow, 'provider' | 'provider_session_id' | 'jsonl_path'> | undefined;

      if (session?.provider_session_id && session.provider_session_id !== providerSessionId) {
        sessionsDb.markProviderSessionSuperseded({
          providerSessionId: session.provider_session_id,
          provider: session.provider,
          sessionId,
          jsonlPath: session.jsonl_path,
        });
        sessionsDb.detachProviderSession(sessionId);
      }

      sessionsDb.assignProviderSessionId(sessionId, providerSessionId);
    })();
  },

  /**
   * Clears a session's context: retires its provider session as an earlier
   * part of the conversation and detaches the session, so the next run starts
   * a new provider session that knows nothing of what came before.
   *
   * One transaction, so the session is never seen detached from a transcript
   * that is not yet recorded as its history — a reader in between would show
   * an empty conversation, and the indexer would take the transcript for a
   * session of its own. Returns false, changing nothing, when the session has
   * no provider session to retire.
   */
  clearProviderSessionContext(sessionId: string): boolean {
    const db = getConnection();

    return db.transaction(() => {
      const session = db
        .prepare('SELECT provider, provider_session_id, jsonl_path FROM sessions WHERE session_id = ?')
        .get(sessionId) as Pick<SessionRow, 'provider' | 'provider_session_id' | 'jsonl_path'> | undefined;
      if (!session?.provider_session_id) {
        return false;
      }

      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: session.provider_session_id,
        provider: session.provider,
        sessionId,
        jsonlPath: session.jsonl_path,
        reason: 'context_cleared',
      });
      sessionsDb.detachProviderSession(sessionId);
      return true;
    })();
  },

  /**
   * The provider sessions a session's context was cleared off, oldest first:
   * the earlier parts of its conversation, in the order they happened.
   */
  getClearedContextSegments(sessionId: string): ClearedContextSegment[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT provider_session_id, jsonl_path, created_at FROM superseded_provider_sessions
         WHERE session_id = ? AND reason = 'context_cleared'
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(sessionId) as Array<{ provider_session_id: string; jsonl_path: string | null; created_at: string }>;

    return rows.map((row) => ({
      providerSessionId: row.provider_session_id,
      jsonlPath: row.jsonl_path,
      clearedAt: normalizeTimestamp(row.created_at) ?? row.created_at,
    }));
  },

  /**
   * Records that a session has left a provider session behind for good.
   *
   * The transcript stays on disk, which is deliberate — the abandoned attempt
   * is recoverable — but the indexer must not offer it back, and on a session
   * discovered from disk (whose app id *is* the provider id) rediscovering it
   * would repoint the row at the conversation the user edited away from.
   */
  markProviderSessionSuperseded(input: {
    providerSessionId: string;
    provider: string;
    sessionId: string;
    jsonlPath: string | null;
    /** Defaults to 'edit': a discarded version, never read back as history. */
    reason?: 'edit' | 'context_cleared';
  }): void {
    const db = getConnection();
    db.prepare(
      `INSERT INTO superseded_provider_sessions (provider_session_id, provider, session_id, jsonl_path, reason)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider_session_id, provider) DO UPDATE SET
         session_id = excluded.session_id,
         jsonl_path = excluded.jsonl_path,
         reason = excluded.reason,
         created_at = CURRENT_TIMESTAMP`
    ).run(input.providerSessionId, input.provider, input.sessionId, input.jsonlPath, input.reason ?? 'edit');
  },

  /**
   * Fills in the transcript path of a provider session a session has left,
   * when it was left before the indexer had seen its file.
   *
   * A session can be cleared seconds after its first turn, while its row
   * still has no \`jsonl_path\`; the record of what it left behind then has
   * none either, and that path is the only way the earlier conversation is
   * read back and, later, deleted from disk. A path already recorded is kept.
   */
  recordSupersededTranscriptPath(providerSessionId: string, provider: string, jsonlPath: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE superseded_provider_sessions SET jsonl_path = ?
       WHERE provider_session_id = ? AND provider = ? AND jsonl_path IS NULL`
    ).run(jsonlPath, providerSessionId, provider);
  },

  isProviderSessionSuperseded(providerSessionId: string, provider: string): boolean {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT 1 AS found FROM superseded_provider_sessions
         WHERE provider_session_id = ? AND provider = ?
         LIMIT 1`
      )
      .get(providerSessionId, provider) as { found: number } | undefined;

    return Boolean(row);
  },

  /**
   * Transcripts one session has left behind, for the caller that deletes a
   * conversation from disk.
   *
   * A conversation edited more than once has lived in more than one file, and
   * the session row only ever points at the newest.
   */
  getSupersededTranscriptPaths(sessionId: string): string[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT jsonl_path FROM superseded_provider_sessions
         WHERE session_id = ? AND jsonl_path IS NOT NULL`
      )
      .all(sessionId) as Array<{ jsonl_path: string }>;

    return rows.map((row) => row.jsonl_path);
  },

  /**
   * Forgets what a session left behind, once the session itself is gone.
   *
   * Without this the record outlives the row it was written for and keeps the
   * indexer refusing a transcript that no longer belongs to anything — a
   * conversation invisible to the app and impossible to delete through it.
   */
  clearSupersededProviderSessions(sessionId: string): void {
    const db = getConnection();
    db.prepare('DELETE FROM superseded_provider_sessions WHERE session_id = ?').run(sessionId);
  },

  /**
   * Records the model one session runs with.
   *
   * Called both when the user picks a model for the session and on every send,
   * so the row always reflects what the session last ran with and reopening it
   * restores that model instead of a catalog default.
   */
  setSessionModel(sessionId: string, model: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET model = ?
       WHERE session_id = ?`
    ).run(model, sessionId);
  },

  /**
   * Records the reasoning effort one session runs with.
   *
   * `default` is stored as an explicit choice rather than NULL so reopening
   * the session does not inherit a later per-provider effort preference.
   */
  setSessionEffort(sessionId: string, effort: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET effort = ?
       WHERE session_id = ?`
    ).run(effort, sessionId);
  },

  /** Records the permission mode one session runs with, like `setSessionEffort`. */
  setSessionPermissionMode(sessionId: string, permissionMode: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET permission_mode = ?
       WHERE session_id = ?`
    ).run(permissionMode, sessionId);
  },

  /**
   * The selection of the provider's most recently active session in a project,
   * which a new chat in that project starts from.
   */
  getLatestProjectSelection(
    projectPath: string,
    provider: string,
  ): Pick<SessionRow, 'model' | 'effort' | 'permission_mode'> | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT model, effort, permission_mode
         FROM sessions
         WHERE project_path = ?
           AND provider = ?
           AND isArchived = 0
           AND (model IS NOT NULL OR permission_mode IS NOT NULL)
         ORDER BY julianday(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT 1`
      )
      .get(normalizeProjectPath(projectPath), provider) as
      Pick<SessionRow, 'model' | 'effort' | 'permission_mode'> | undefined;

    return row ?? null;
  },

  updateSessionCustomName(sessionId: string, customName: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET custom_name = ?
       WHERE session_id = ?`
    ).run(customName, sessionId);
  },

  getSessionById(sessionId: string): SessionRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(sessionId) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  /**
   * Projects and WebSocket summaries use this context to connect a paginated
   * fork to its parents without adding those parents to the page itself.
   * UNION deduplicates rows even if damaged metadata contains a cycle. Stop
   * at archived, missing, cross-project or cross-provider parents.
   */
  getForkAncestors(sessionId: string): SessionForkAncestor[] {
    const rows = getConnection().prepare(
      `WITH RECURSIVE fork_ancestors AS (
         SELECT * FROM sessions WHERE session_id = ? AND isArchived = 0
         UNION
         SELECT parent.* FROM sessions AS parent
         JOIN fork_ancestors AS child
           ON parent.session_id = child.forked_from_session_id
          AND parent.project_path = child.project_path
          AND parent.provider = child.provider
         WHERE parent.isArchived = 0
       )
       SELECT ${SESSION_ROW_COLUMNS} FROM fork_ancestors WHERE session_id <> ?`
    ).all(sessionId, sessionId) as SessionRow[];

    return normalizeSessionRows(rows).map((row) => ({
      id: row.session_id,
      provider: row.provider as SessionForkAncestor['provider'],
      summary: row.custom_name || '',
      lastActivity: row.updated_at ?? row.created_at,
      forkedFromSessionId: row.forked_from_session_id,
    }));
  },

  /**
   * Used by the providers module to resolve a whole fork branch, including
   * archived links and rows outside the sidebar's loaded pages.
   */
  getForkDescendants(sessionId: string): SessionRow[] {
    const rows = getConnection().prepare(
      `WITH RECURSIVE descendants AS (
         SELECT session_id, provider, project_path FROM sessions WHERE session_id = ?
         UNION
         SELECT child.session_id, child.provider, child.project_path
         FROM sessions AS child
         JOIN descendants AS parent
           ON child.forked_from_session_id = parent.session_id
          AND child.project_path IS parent.project_path
          AND child.provider = parent.provider
       )
       SELECT sessions.* FROM sessions JOIN descendants USING (session_id) WHERE session_id <> ?`
    ).all(sessionId, sessionId) as SessionRow[];
    return normalizeSessionRows(rows);
  },

  /** Archives a prevalidated fork branch atomically for the providers module. */
  archiveSessions(sessionIds: readonly string[]): void {
    getConnection().transaction(() => {
      for (const sessionId of sessionIds) sessionsDb.updateSessionIsArchived(sessionId, true);
    })();
  },

  /** Removes a prevalidated branch and its superseded mappings for the providers module. */
  deleteSessions(sessionIds: readonly string[], transcriptPaths: ReadonlySet<string>): void {
    getConnection().transaction(() => {
      for (const sessionId of sessionIds) {
        sessionsDb.clearSupersededProviderSessions(sessionId);
        sessionsDb.deleteSessionById(sessionId);
      }
      for (const filePath of transcriptPaths) codexHistoryReferencesDb.forget(filePath);
    })();
  },

  /**
   * Resolves one session row through the provider-native id.
   *
   * The filesystem watcher only knows provider ids (they come from transcript
   * file names), so it uses this lookup to translate disk artifacts back to
   * the app-facing session row before broadcasting sidebar updates.
   */
  getSessionByProviderSessionId(providerSessionId: string): SessionRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE provider_session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(providerSessionId) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  /**
   * Finds the newest app-created session for a project that is still waiting
   * for its provider-native id to be recorded.
   *
   * Primary intention: OpenCode can expose a new session in its shared
   * `opencode.db` before the websocket runtime reports that same provider id
   * back to our app. At that moment the sidebar already has an optimistic
   * app-owned session row, but the watcher only knows the provider-native id.
   *
   * Without this lookup, the synchronizer would insert a second row keyed by
   * the provider id, then `assignProviderSessionId()` would merge it a moment
   * later. That eventually self-heals, but on slow networks the user can still
   * briefly see two sidebar sessions for the same conversation.
   *
   * This helper lets the synchronizer claim the pending app row first, so the
   * provider id is attached before any watcher-created row exists. The result
   * is simpler than frontend dedupe and keeps the race resolved at the source.
   */
  findLatestPendingAppSession(provider: string, projectPath: string): SessionRow | null {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE provider = ?
           AND project_path = ?
           AND provider_session_id IS NULL
           AND isArchived = 0
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT 1`
      )
      .get(provider, normalizedProjectPath) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  getAllSessions({ conversationsOnly = false } = {}): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE isArchived = 0 ${conversationsOnly ? `AND NOT ${BOT_SESSION_SQL}` : ''}`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Returns one globally ordered page of visible conversations.
   *
   * Pagination happens after archived sessions and sessions belonging to an
   * archived project have been excluded. This keeps the sidebar feed complete
   * and correctly ordered across projects instead of flattening only the
   * per-project slices already loaded by the client.
   */
  getRecentSessionsPage(limit: number, offset: number): RecentSessionsPage {
    const db = getConnection();
    const visibilityClause = `
      sessions.isArchived = 0
      AND NOT ${BOT_SESSION_SQL}
      AND (projects.isArchived IS NULL OR projects.isArchived = 0)
    `;
    const rows = db
      .prepare(
        `SELECT sessions.*
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE ${visibilityClause}
         ORDER BY julianday(COALESCE(sessions.updated_at, sessions.created_at)) DESC,
                  sessions.session_id DESC
         LIMIT ? OFFSET ?`
      )
      .all(limit, offset) as SessionRow[];
    const countRow = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE ${visibilityClause}`
      )
      .get() as { count: number } | undefined;

    return {
      sessions: normalizeSessionRows(rows),
      total: Number(countRow?.count ?? 0),
    };
  },

  /**
   * Archived rows are intentionally queried separately so the caller can render
   * them in a dedicated view without reintroducing them into active session lists.
   */
  getArchivedSessions(): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE isArchived = 1
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  getSessionsByProjectPath(projectPath: string): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0`
      )
      .all(normalizedProjectPath) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Permanent project deletion must see every session row for the path,
   * including archived ones, so their transcript files can be cleaned up.
   */
  getSessionsByProjectPathIncludingArchived(projectPath: string): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?`
      )
      .all(normalizedProjectPath) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  getSessionsByProjectPathPage(projectPath: string, limit: number, offset: number): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT ? OFFSET ?`
      )
      .all(normalizedProjectPath, limit, offset) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  countSessionsByProjectPath(projectPath: string): number {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0`
      )
      .get(normalizedProjectPath) as { count: number } | undefined;

    return Number(row?.count ?? 0);
  },

  deleteSessionsByProjectPath(projectPath: string): void {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    db.prepare(`DELETE FROM sessions WHERE project_path = ?`).run(normalizedProjectPath);
  },

  getSessionName(sessionId: string, provider: string): string | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT session_id, provider, provider_session_id, custom_name
         FROM sessions
         WHERE session_id = ? AND provider = ?`
      )
      .get(sessionId, provider) as Pick<SessionRow, "session_id" | "provider" | "provider_session_id" | "custom_name"> | undefined;

    return row ? sessionDisplayName(row) : null;
  },

  /**
   * Soft-delete and restore both use the same flag update so callers keep the
   * row, metadata, and file path intact while toggling visibility.
   */
  updateSessionIsArchived(sessionId: string, isArchived: boolean): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET isArchived = ?
       WHERE session_id = ?`
    ).run(isArchived ? 1 : 0, sessionId);
  },

  deleteSessionById(sessionId: string): boolean {
    const db = getConnection();
    return db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId).changes > 0;
  },

  /** Used by the OpenCode synchronizer to remove indexed child sessions by their native id. */
  deleteSessionByProviderSessionId(providerSessionId: string, provider: string): boolean {
    const db = getConnection();
    return db
      .prepare('DELETE FROM sessions WHERE provider_session_id = ? AND provider = ?')
      .run(providerSessionId, provider).changes > 0;
  },

  /** Resolves an earlier Codex transcript for Providers when a fork still reads it. */
  getSupersededTranscriptPath(provider: string, providerSessionId: string): string | null {
    const row = getConnection().prepare(
      'SELECT jsonl_path FROM superseded_provider_sessions WHERE provider = ? AND provider_session_id = ?',
    ).get(provider, providerSessionId) as { jsonl_path: string | null } | undefined;
    return row?.jsonl_path ?? null;
  },

  /** Lists transcripts still read as conversation history for the providers module. */
  getHistoryTranscriptPaths(provider: string): Array<{ session_id: string; jsonl_path: string }> {
    return getConnection().prepare(
      `SELECT session_id, jsonl_path FROM sessions
       WHERE provider = ? AND jsonl_path IS NOT NULL AND jsonl_path <> ''
       UNION
       SELECT segments.session_id, segments.jsonl_path FROM superseded_provider_sessions AS segments
       JOIN sessions USING (session_id)
       WHERE segments.provider = ? AND segments.reason = 'context_cleared'
         AND segments.jsonl_path IS NOT NULL AND segments.jsonl_path <> ''`
    ).all(provider, provider) as Array<{ session_id: string; jsonl_path: string }>;
  },

  /**
   * Lists every indexed session that claims a transcript file on disk.
   *
   * Only rows with a `jsonl_path` are returned, which deliberately excludes
   * app-created sessions still waiting for their first provider write and
   * OpenCode rows (whose transcripts all live inside one shared sqlite file).
   * Used by the session synchronizer to find rows whose transcript has been
   * deleted underneath the index.
   */
  getSessionsWithTranscriptPath(): Array<{ session_id: string; jsonl_path: string }> {
    const db = getConnection();
    return db
      .prepare(
        `SELECT session_id, jsonl_path
         FROM sessions
         WHERE jsonl_path IS NOT NULL AND jsonl_path <> ''`
      )
      .all() as Array<{ session_id: string; jsonl_path: string }>;
  },
};
