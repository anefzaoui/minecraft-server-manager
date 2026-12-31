// Saving a text file somebody opened in the panel: the Files tab, the file manager
// and the Raw view of Configs. The server's side is src/utils/textBytes.js.

import { confirmDialog } from './confirm.js';
import { request } from './request.js';

export const NOT_UTF8 =
  'This file is not saved as UTF-8, so you can only read it here. Saving it would damage its special characters.';
export const UNCHANGED = 'Nothing was changed, so the file stays as it is.';

/**
 * Save it. When the file changed since it was opened (the server or somebody else
 * wrote it), only a yes saves over that.
 * @param {{ path: string, version: string, maxBytes: number }} opened what the server said when it was opened
 * @param {string} content
 * @param {{ readUrl: string, method: string, url: string }} where
 * @returns {Promise<object | null>} what the server answered, null after a no
 * @throws an Error with a sentence for people
 */
export async function saveTextFile({ path, version, maxBytes }, content, { readUrl, method, url }) {
  if (new TextEncoder().encode(content).length > maxBytes) {
    const limit = Math.round(maxBytes / 1024 / 1024);
    throw new Error(`This file would be larger than ${limit} MB, the most the panel can open, so it was not saved.`);
  }
  const save = (from) => request(method, url, { path, content, version: from }, 'save this file');
  try {
    return await save(version);
  } catch (error) {
    if (error.data?.code !== 'FILE_CHANGED') throw error;
  }
  const now = await request('GET', readUrl, undefined, 'read the newer file');
  const ok = await confirmDialog({
    title: 'Save over the newer file?',
    message:
      'This file changed since you opened it. The server or somebody else saved it. Saving now replaces those changes with what you have here.',
    detail: path,
    confirmLabel: 'Save Anyway',
    danger: true,
  });
  return ok ? save(now.version) : null;
}
