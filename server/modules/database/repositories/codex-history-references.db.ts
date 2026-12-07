import { getConnection } from '@/modules/database/connection.js';

type ReferenceRow = {
  transcript_path: string;
  file_version: string;
  thread_id: string | null;
  source_thread_id: string | null;
};

/** Providers caches Codex header facts by file, including files without inherited history. */
export const codexHistoryReferencesDb = {
  list(): ReferenceRow[] {
    return getConnection().prepare('SELECT * FROM codex_history_references').all() as ReferenceRow[];
  },

  save(path: string, version: string, threadId: string | null, sourceThreadId: string | null): void {
    getConnection().prepare(`
      INSERT INTO codex_history_references (transcript_path, file_version, thread_id, source_thread_id)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(transcript_path) DO UPDATE SET
        file_version = excluded.file_version,
        thread_id = excluded.thread_id,
        source_thread_id = excluded.source_thread_id
    `).run(path, version, threadId, sourceThreadId);
  },

  forget(path: string): void {
    getConnection().prepare('DELETE FROM codex_history_references WHERE transcript_path = ?').run(path);
  },
};
