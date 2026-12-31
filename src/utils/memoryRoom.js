'use strict';

// How much memory a container gets around its Java heap. Java needs memory beside
// the heap (classes, threads, compiled code, buffers), and that part doesn't get
// smaller with a small heap, so a percentage alone is too little for a small server.
// This is the only place with the rule: whoever knows just a heap leaves the limit out.

const STEP_MB = 512;
/** The least room beside the heap. Measured on first starts: see docs/guide-server-memory.md. */
const MIN_ROOM_MB = 1024;

/**
 * The container limit for a heap: 50% above it, and at least MIN_ROOM_MB above it.
 * @param {number} heapMb
 */
function containerLimitFor(heapMb) {
  return Math.ceil((heapMb + Math.max(MIN_ROOM_MB, heapMb * 0.5)) / STEP_MB) * STEP_MB;
}

/**
 * The memory of a new server. A limit somebody named stays; one that was left out
 * follows the heap, and the panel's default limit only goes with its default heap.
 * @param {{ heapMb?: number, containerMemoryMb?: number }} asked
 * @param {{ heapMb: number, containerMemoryMb: number }} defaults
 */
function memoryFor(asked, defaults) {
  const heapMb = asked.heapMb ?? defaults.heapMb;
  const limit = asked.heapMb ? containerLimitFor(heapMb) : defaults.containerMemoryMb;
  return { heapMb, containerMemoryMb: asked.containerMemoryMb ?? limit };
}

/**
 * The limit a blueprint asks for. Blueprints carry the number the panel once worked
 * out as 50% above the heap; that one follows today's rule. Any other was chosen.
 * @param {{ heapMb: number, containerMemoryMb: number }} resources
 */
function blueprintLimit({ heapMb, containerMemoryMb }) {
  const automatic = Math.round((heapMb * 1.5) / STEP_MB) * STEP_MB;
  return containerMemoryMb === automatic ? containerLimitFor(heapMb) : containerMemoryMb;
}

module.exports = { MIN_ROOM_MB, containerLimitFor, memoryFor, blueprintLimit };
