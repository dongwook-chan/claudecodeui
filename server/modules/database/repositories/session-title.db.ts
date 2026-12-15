import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

let reader: Database.Database | undefined;
let lookup: Database.Statement | undefined;
let inode: number | undefined;
let home = '';
let refreshAt = 0;

function refreshReader(directory: string): void {
  home = directory;
  refreshAt = Date.now() + 5000;
  const file = fs.readdirSync(directory)
    .filter((name) => /^state_\d+\.sqlite$/.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
  if (!file) throw new Error('Codex state unavailable');
  const location = path.join(directory, file);
  if (reader?.name === location && fs.statSync(location).ino === inode) return;
  reader?.close();
  inode = fs.statSync(location).ino;
  reader = new Database(location, { readonly: true, fileMustExist: true, timeout: 0 });
  // Codex stores explicit renames separately from the initial prompt title.
  const columns = reader.pragma('table_info(threads)') as { name: string }[];
  const expression = columns.some(column => column.name === 'name')
    ? "CASE WHEN trim(name) <> '' THEN name ELSE title END"
    : 'title';
  lookup = reader.prepare(`SELECT ${expression} FROM threads WHERE id = ?`).pluck();
}


/** Session and pin repositories project the current native title without changing
 * either database. Reuse the indexed statement, never the result of a lookup. */
export function sessionDisplayName(row: {
  provider: string;
  session_id: string;
  provider_session_id: string | null;
  custom_name: string | null;
}): string | null {
  if (row.provider !== 'codex') return row.custom_name;
  const directory = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  try {
    if (home !== directory || Date.now() >= refreshAt) refreshReader(directory);
    const title = lookup?.get(row.provider_session_id || row.session_id);
    if (typeof title === 'string' && title.trim()) return title;
  } catch {
    // Missing, locked or migrating state must not break the sidebar or retry per row.
    reader?.close();
    reader = undefined;
    lookup = undefined;
    refreshAt = Date.now() + 5000;
  }
  return row.custom_name;
}
