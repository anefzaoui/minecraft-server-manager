// One call to the panel's own API: the answer, or an Error with a sentence for
// people. `status` is on the error (0 when no answer came), so a dialog can put
// what the server refused beside the field it is about.

import { friendlyError } from './errors.js';

/**
 * @param {string} method GET | POST | PUT | PATCH | DELETE
 * @param {string} url
 * @param {object | undefined} body sent as JSON
 * @param {string} action what was tried, for the sentence when the server gave none ("rename that file")
 */
export async function request(method, url, body, action) {
  let res;
  let data = {};
  try {
    res = await fetch(url, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    data = await res.json().catch(() => ({}));
  } catch {
    throw Object.assign(new Error(friendlyError(null, { action })), { status: 0, data });
  }
  if (!res.ok || data.ok === false) {
    throw Object.assign(new Error(data.error || friendlyError(res, { action })), { status: res.status, data });
  }
  return data;
}
