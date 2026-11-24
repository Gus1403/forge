// Files dragged over a conversation (a thread, or a new chat before its first message): the dashed "Suelta aquí"
// while they hover, and what is dropped goes to the composer's attachments. The browser never opens a dropped file.
import { useState } from 'react';
import { Upload } from 'lucide-react';
import { m } from '../messages';

export const hasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types).includes('Files');

export function useFileDrop(onFiles: (files: File[]) => void) {
  const [dropping, setDropping] = useState(false);
  const handlers = {
    onDragEnter: (e: React.DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      setDropping(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!dropping) setDropping(true);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      setDropping(false);
      const list = Array.from(e.dataTransfer.files);
      if (list.length) onFiles(list);
    },
  };
  const overlay = dropping ? (
    <div className="cdrop" aria-hidden="true">
      <Upload size={22} />
      {m.dropHere}
    </div>
  ) : null;
  return { handlers, overlay };
}
