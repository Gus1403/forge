import { X } from 'lucide-react';
import { m } from '../messages';

export interface UploadProgress {
  name: string;
  sent: number;
  total: number;
}

/** A file on its way to the session: its name, a thin bar, the percent and a way to stop it. */
export function UploadBar({ progress, onCancel }: { progress: UploadProgress; onCancel: () => void }) {
  const pct = progress.total ? Math.min(100, Math.floor((progress.sent / progress.total) * 100)) : 100;
  return (
    <div className="upbar">
      <span className="upn" title={progress.name}>{progress.name}</span>
      <span className="upt" role="progressbar" aria-label={m.uploading(progress.name)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <i style={{ width: `${pct}%` }} />
      </span>
      <span className="upp">{pct}%</span>
      <button type="button" className="upx" aria-label={m.uploadCancel} title={m.uploadCancel} onClick={onCancel}>
        <X size={16} />
      </button>
    </div>
  );
}

/** What the owner reads when a file did not make it (nothing when it was cancelled). */
export function uploadError(status: number): string {
  return status === 413 ? m.uploadTooBig : status === 409 ? m.uploadGone : status === 507 ? m.uploadNoSpace : m.uploadFailed;
}
