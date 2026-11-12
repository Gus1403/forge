import { useState } from 'react';
import { Share, X } from 'lucide-react';
import { m } from '../messages';
import { notifications, stored } from '../store';

const INSTALL_DISMISSED = 'forja.install.dismissed';

/** iPhone in the browser: the app opens full screen and can notify only from the home screen. Shown until dismissed. */
export function InstallHint({ name }: { name: string }) {
  const [show, setShow] = useState(() => notifications.needsHomeScreen() && !stored.get(INSTALL_DISMISSED));
  if (!show) return null;
  return (
    <div className="install" role="note">
      <Share size={18} aria-hidden="true" />
      <p>
        {m.installTitle(name)} <span>{m.installSteps}</span>
      </p>
      <button
        title={m.installDismiss}
        aria-label={m.installDismiss}
        onClick={() => {
          stored.set(INSTALL_DISMISSED, '1');
          setShow(false);
        }}
      >
        <X size={18} />
      </button>
    </div>
  );
}
