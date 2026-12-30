'use strict';

// The decisions behind scripts/sweep.js, kept apart from the GitHub calls so
// they can be tested: who spoke last, and what state a pull request is in.

/**
 * @typedef {{ who: string, at: string, what: string }} Word
 * @typedef {{ login?: string, __typename?: string } | null | undefined} Author
 */

/** A deleted account has no author: it still counts as somebody else. */
const nameOf = (/** @type {Author} */ author) => (author && author.login) || 'ghost';
const isBot = (/** @type {Author} */ author) =>
  Boolean(author) && (author?.__typename === 'Bot' || /\[bot\]$/.test(author?.login || ''));

/**
 * The newest thing somebody else said or pushed on an issue or a pull request
 * after `me` last spoke there, or null when nothing waits. Bots don't count,
 * on either side. On somebody else's open pull request a push counts as well:
 * contributors often answer a review with commits alone. A review thread that
 * is still open and ends with somebody else's words waits even when a newer
 * comment elsewhere is yours.
 * @param {any} item
 * @param {string} me
 * @returns {Word|null}
 */
function waitingOn(item, me) {
  /** @type {Word[]} */
  const words = [];
  if (!isBot(item.author)) words.push({ who: nameOf(item.author), at: item.createdAt, what: 'opened' });
  for (const c of item.comments?.nodes || []) {
    if (!isBot(c.author)) words.push({ who: nameOf(c.author), at: c.createdAt, what: 'comment' });
  }
  for (const r of item.reviews?.nodes || []) {
    // A review that is still being written has no date.
    if (!isBot(r.author) && r.submittedAt) words.push({ who: nameOf(r.author), at: r.submittedAt, what: 'review' });
  }
  const pushed = item.commits?.nodes?.[0]?.commit?.committedDate;
  if (pushed && !isBot(item.author) && nameOf(item.author) !== me && item.state === 'OPEN') {
    words.push({ who: nameOf(item.author), at: pushed, what: 'commit' });
  }
  const newest = words.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  if (newest && newest.who !== me) return newest;

  for (const thread of item.reviewThreads?.nodes || []) {
    const last = thread.comments.nodes.at(-1);
    if (item.state === 'OPEN' && !thread.isResolved && last && !isBot(last.author) && nameOf(last.author) !== me) {
      return { who: nameOf(last.author), at: last.createdAt, what: 'open review thread' };
    }
  }
  return null;
}

/**
 * Each top-level comment of a discussion is a conversation of its own, so an
 * answer to one says nothing about the others.
 * @param {any} discussion
 * @param {string} me
 * @returns {Word[]}
 */
function unansweredThreads(discussion, me) {
  const comments = (discussion.comments?.nodes || []).filter((/** @type {any} */ c) => !isBot(c.author));
  /** @type {Word[]} */
  const waiting = [];
  const byMe = (/** @type {any} */ c) => nameOf(c.author) === me;
  const answered = comments.some((/** @type {any} */ c) => byMe(c) || c.replies.nodes.some(byMe));
  if (!answered && !byMe(discussion) && !isBot(discussion.author)) {
    waiting.push({ who: nameOf(discussion.author), at: discussion.createdAt, what: 'opened' });
  }
  for (const c of comments) {
    const last = c.replies.nodes.filter((/** @type {any} */ r) => !isBot(r.author)).at(-1) || c;
    if (!byMe(last)) {
      waiting.push({ who: nameOf(last.author), at: last.createdAt, what: last === c ? 'comment' : 'reply' });
    }
  }
  return waiting;
}

/**
 * Where an open pull request stands, with the ones to act on first.
 * @param {any} pull
 * @param {string} me
 * @returns {{ rank: number, label: string }}
 */
function mergeState(pull, me) {
  if (pull.isDraft) return { rank: 7, label: 'draft' };
  if (pull.mergeable === 'CONFLICTING') return { rank: 6, label: 'conflicts' };
  const ci = pull.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  if (ci === 'FAILURE' || ci === 'ERROR') return { rank: 5, label: 'CI failed' };
  if (!ci) return { rank: 3, label: 'no CI yet' };
  if (ci !== 'SUCCESS') return { rank: 4, label: 'CI running' };
  const words = [...(pull.comments?.nodes || []), ...(pull.reviews?.nodes || [])];
  const seen = nameOf(pull.author) === me || words.some((w) => nameOf(w.author) === me);
  return seen ? { rank: 1, label: 'green, seen' } : { rank: 2, label: 'green, new' };
}

module.exports = { waitingOn, unansweredThreads, mergeState };
