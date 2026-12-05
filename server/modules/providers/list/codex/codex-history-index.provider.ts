import type { Stats } from 'node:fs';
import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import { codexHistoryReferencesDb, sessionsDb } from '@/modules/database/index.js';
import { extractFirstValidJsonlData, readObjectRecord } from '@/shared/index.js';

type Header = {
  threadId: string | null;
  sourceThreadId: string | null;
};

function fileVersion(info: Stats): string {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
}

function readHeader(payload: unknown): Header {
  const meta = readObjectRecord(payload);
  const base = readObjectRecord(meta?.history_base);
  const source = base?.thread_id;
  const offset = base?.end_byte_offset;
  return {
    threadId: typeof meta?.id === 'string' && meta.id ? meta.id : null,
    sourceThreadId: typeof source === 'string' && /^[a-zA-Z0-9-]+$/.test(source)
      && typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? source : null,
  };
}

/** The Codex synchronizer shares its header read with the deletion index. */
export function rememberCodexHistoryHeader(file: string, info: Stats, payload: unknown): void {
  const header = readHeader(payload);
  codexHistoryReferencesDb.save(path.resolve(file), fileVersion(info), header.threadId, header.sourceThreadId);
}

/** Removal and normal synchronization share a snapshot of indexed headers and read only stale entries. */
export function createCodexHistoryLookup() {
  const indexed = new Map(codexHistoryReferencesDb.list().map((row) => [row.transcript_path, row]));
  const pending = new Map<string, Promise<Header | null>>();
  const observedVersions = new Map<string, string | null>();
  async function load(file: string, verify: boolean): Promise<Header | null> {
    const record = indexed.get(file);
    const cached = record ? { threadId: record.thread_id, sourceThreadId: record.source_thread_id } : null;
    if (cached && !verify) return cached;

    let info;
    try {
      info = await stat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (verify) observedVersions.set(file, null);
      codexHistoryReferencesDb.forget(file);
      return null;
    }
    const version = fileVersion(info);
    if (verify) observedVersions.set(file, version);
    if (!info.isFile()) return null;
    if (record?.file_version === version) return cached;
    const header = await extractFirstValidJsonlData(file, (raw) => {
      const row = readObjectRecord(raw);
      return row?.type === 'session_meta' ? readHeader(row.payload) : null;
    });
    if (header) codexHistoryReferencesDb.save(file, version, header.threadId, header.sourceThreadId);
    return header;
  }
  return {
    referencedFiles: [...indexed.values()]
      .filter((row) => row.source_thread_id !== null)
      .map((row) => row.transcript_path),
    observedFilesUnchanged(): boolean {
      for (const [file, recorded] of observedVersions) {
        let current: string | null = null;
        try {
          current = fileVersion(statSync(file));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (current !== recorded) return false;
      }
      return true;
    },
    read(file: string, verify: boolean): Promise<Header | null> {
      const normalized = path.resolve(file);
      let result = pending.get(normalized);
      if (!result) {
        result = load(normalized, verify);
        pending.set(normalized, result);
      }
      return result;
    },
  };
}

/** The Codex synchronizer fills older entries, including retained history from cleared contexts. */
export async function warmCodexHistoryIndex(): Promise<void> {
  const lookup = createCodexHistoryLookup();
  const rows = sessionsDb.getHistoryTranscriptPaths('codex');
  for (let offset = 0; offset < rows.length; offset += 32) {
    await Promise.all(rows.slice(offset, offset + 32).map((row) => lookup.read(row.jsonl_path, false)));
  }
}
