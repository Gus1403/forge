/** Writes to the system clipboard; true when it landed. */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // older browsers, or a page without clipboard permission: the selection-and-copy fallback
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    // 16 px: iOS zooms into a smaller field it focuses
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;font-size:16px';
    const active = document.activeElement as HTMLElement | null;
    document.body.appendChild(area);
    area.select();
    // iOS selects a read-only field only by range
    area.setSelectionRange(0, text.length);
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    active?.focus?.();
    return ok;
  }
}
