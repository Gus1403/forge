// A whole chunked upload (docs/ref-api.md §6) the way the board sends one: announce, chunks, finish.
export async function chunkedUpload(base: string, cardId: string, name: string, data: Buffer, options: { composeOnly?: boolean; headers?: Record<string, string> } = {}) {
  const card = `${base}/api/cards/${encodeURIComponent(cardId)}/uploads`;
  const started = await fetch(card, { method: 'POST', headers: { 'Content-Type': 'application/json', ...options.headers }, body: JSON.stringify({ name, size: data.length, ...(options.composeOnly ? { composeOnly: true } : {}) }) });
  if (started.status !== 201) return { status: started.status, data: await started.json() };
  const { uploadId, chunkSize } = await started.json() as { uploadId: string; chunkSize: number };
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    const put = await fetch(`${card}/${uploadId}?offset=${offset}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...options.headers }, body: new Uint8Array(data.subarray(offset, offset + chunkSize)) });
    if (put.status !== 200) return { status: put.status, data: await put.json() };
  }
  const finished = await fetch(`${card}/${uploadId}/finish`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...options.headers }, body: '{}' });
  return { status: finished.status, data: await finished.json() as { path: string; uploadId: string; composed: boolean; error?: string } };
}
