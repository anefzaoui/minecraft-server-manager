/**
 * Whether one of the panel's defaults can apply to the server that is being
 * made. Leaving one out beats a server that can't start: a Hangar plugin on
 * Vanilla, or a starting heap larger than the memory picked for this server.
 * @param {{ key: string, value: string, types?: string }} preset  types: the server types it is for, or none for all
 * @param {{ types: string[], heapMb: number }} server  types: the ones it can still become
 * @returns {boolean}
 */
export function presetFits({ key, value, types }, server) {
  if (types && !types.split(',').some((t) => server.types.includes(t))) return false;
  return !(key === 'INIT_MEMORY' && Number(value) > server.heapMb);
}
