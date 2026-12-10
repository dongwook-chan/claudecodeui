import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const GENERATED_IMAGE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
};
const SAFE_LEAF = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

/**
 * Used by the providers routes to serve an image agy's `generate_image` saved
 * next to its conversation (`brain/<conversation>/<file>`). Only raster image
 * files directly in that folder are reachable, also after resolving links.
 */
export async function openAntigravityGeneratedImage(conversationId: string, filename: string) {
  const contentType = GENERATED_IMAGE_TYPES[path.extname(filename).toLowerCase()];
  if (!SAFE_LEAF.test(conversationId) || !SAFE_LEAF.test(filename) || !contentType) return { status: 'invalid' as const };
  try {
    const brain = await fs.realpath(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'));
    const file = await fs.realpath(path.join(brain, conversationId, filename));
    const stats = await fs.stat(file);
    if (path.dirname(file) !== path.join(brain, conversationId) || !stats.isFile() || stats.size > MAX_IMAGE_BYTES) {
      return { status: 'missing' as const };
    }
    return { status: 'found' as const, contentType, stream: fsSync.createReadStream(file) };
  } catch {
    return { status: 'missing' as const };
  }
}
