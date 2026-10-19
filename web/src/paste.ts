// A file pasted into the terminal or the conversation's composer (one name for both).
const pad = (n: number) => String(n).padStart(2, '0');

/** A pasted image has no real name (browsers call every one "image.png"): name it by the moment it was pasted, like a screenshot. */
export function pastedName(file: File, i: number, at: Date): File {
  if (!file.type.startsWith('image/')) return file;
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'png';
  const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return new File([file], `pegado-${stamp}${i ? `-${i + 1}` : ''}.${ext}`, { type: file.type, lastModified: file.lastModified });
}
