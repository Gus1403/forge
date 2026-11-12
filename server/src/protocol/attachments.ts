import { open, readFile } from 'node:fs/promises';

export async function imageType(path: string): Promise<'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null> {
  const file = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(12);
    await file.read(bytes, 0, bytes.length, 0);
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes.subarray(0, 4).toString() === 'GIF8') return 'image/gif';
    if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
    return null;
  } finally { await file.close(); }
}

export async function claudeImage(path: string, media_type: string) {
  return { type: 'image', source: { type: 'base64', media_type, data: (await readFile(path)).toString('base64') } };
}
