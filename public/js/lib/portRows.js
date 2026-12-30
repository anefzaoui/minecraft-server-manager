// Extra port mappings: the server stores one entry per protocol, the page shows
// one row for a port on both. No DOM and no imports, so test/port-rows.test.js
// runs this same file in Node.

/**
 * The stored entries a row stands for: two for "both", else the row itself.
 * @param {{ hostPort: number, containerPort: number, protocol: string, label?: string }} row
 */
export function splitPortRow(row) {
  if (row.protocol !== 'both') return [row];
  return ['tcp', 'udp'].map((protocol) => ({ ...row, protocol }));
}

/**
 * The rows to show for stored entries: TCP and UDP of the same ports and label
 * become one row, in the place of the first.
 * @param {Array<{ hostPort: number, containerPort: number, protocol: string, label?: string }>} [entries]
 */
export function joinPortRows(entries = []) {
  const rows = [];
  for (const entry of entries || []) {
    const twin = rows.find(
      (row) =>
        ((row.protocol === 'tcp' && entry.protocol === 'udp') ||
          (row.protocol === 'udp' && entry.protocol === 'tcp')) &&
        row.hostPort === entry.hostPort &&
        row.containerPort === entry.containerPort &&
        (row.label || '') === (entry.label || '')
    );
    if (twin) twin.protocol = 'both';
    else rows.push({ ...entry });
  }
  return rows;
}
