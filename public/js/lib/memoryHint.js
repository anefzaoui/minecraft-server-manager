// What the settings page says about the room between the Java heap and the container's limit.

const STEP_MB = 512;

/**
 * @param {{ heapMb: number, limitMb: number, minRoomMb: number }} memory minRoomMb: what Java needs beside a small heap
 * @returns {{ kind: 'danger' | 'warn' | 'ok', text: string }}
 */
export function memoryHint({ heapMb, limitMb, minRoomMb }) {
  const room = limitMb - heapMb;
  if (room <= 0) {
    return {
      kind: 'danger',
      text: `The container limit (${limitMb} MB) is at or below the Java heap (${heapMb} MB). The server will be killed for running out of memory on start. Raise the limit or lower the heap.`,
    };
  }
  const enough = Math.ceil((heapMb + Math.max(minRoomMb, heapMb * 0.25)) / STEP_MB) * STEP_MB;
  if (limitMb < enough) {
    return {
      kind: 'warn',
      text: `Tight headroom: the container limit is only ${room} MB above the Java heap. Java needs extra room beyond the heap, most of all during the first start, so aim for ${enough} MB or more.`,
    };
  }
  return { kind: 'ok', text: `Healthy headroom: the container limit is ${room} MB above the Java heap.` };
}
