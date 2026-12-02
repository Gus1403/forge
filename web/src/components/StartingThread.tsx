// Round 4: the thread of a session he just started, while the server opens it: its name and spinner in the header,
// his message as the first bubble (with its files' thumbnails), and the composer ready for the next one (sent as soon as
// the session is open). While the first message's files upload, their bar sits over the composer, with its cancel.
import { useState } from 'react';
import { Spinner } from './Glyph';
import { ChevronLeft } from 'lucide-react';
import { cardName } from '../format';
import { m } from '../messages';
import { href } from '../store';
import type { Card } from '../types';
import { attach, Composer, type Attachment } from '../chat/Composer';
import { useFileDrop } from '../chat/drop';
import { Glyph } from './Glyph';
import { hostOf } from '../hosts';
import { HostLabel } from './Hosts';
import { cancelStarting, queueOnStarting, startingOf, useStarting, useStartingUpload } from './newSession';

export function StartingThread({ card: c, phone, touch }: { card: Card; phone: boolean; touch: boolean }) {
  useStarting();
  const s = startingOf(c.id);
  const [files, setFiles] = useState<Attachment[]>([]);
  const uploading = useStartingUpload(c.id);
  const drop = useFileDrop((list) => setFiles((f) => [...f, ...list.map(attach)]));
  const name = cardName(c);
  const bubbles = [{ text: s?.text ?? c.work, files: s?.files ?? [] }, ...(s?.queued ?? [])];
  return (
    <div className="thread" data-card={c.id}>
      <div className="oh thead" data-id={c.id}>
        {phone && (
          <a className="ib back" href={href.home} title={m.back} aria-label={m.back}>
            <ChevronLeft size={20} />
          </a>
        )}
        <span className="hg">
          <Glyph status="work" />
        </span>
        <div className="tt">
          <h1 title={name}>{name}</h1>
        </div>
        <HostLabel host={hostOf(c)} />
      </div>
      <div className="tbody">
        <div className="chatwrap on-chat">
          <div className="chatpane">
            <div className="chatv" {...drop.handlers}>
              <div className="cmain">
                <div className="cscroll">
                  <div className="ccol">
                    {bubbles.map((b, i) => (
                      <div key={i} className="cbk k-user pend">
                        <div className="cu">
                          <div className="cub">
                            {b.files.some((a) => a.url) && (
                              <div className="cuth">
                                {b.files.map((a) => a.url && <img key={a.key} src={a.url} alt={a.file.name} />)}
                              </div>
                            )}
                            {b.text && <div className="cut">{b.text}</div>}
                            {b.files.some((a) => !a.url) && (
                              <div className="cuimg">{b.files.filter((a) => !a.url).map((a) => a.file.name).join(' · ')}</div>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                    <p className="cstarting" role="status">
                      <Spinner size={14} />
                      {m.forge.start.starting}
                    </p>
                  </div>
                </div>
              </div>
              <Composer
                cardId={c.id}
                name={name}
                files={files}
                setFiles={setFiles}
                disabled={false}
                blocked={null}
                onTerminal={() => undefined}
                working
                slashes={false}
                onSend={(text) => {
                  if (!queueOnStarting(c.id, text, files)) return false;
                  setFiles([]);
                  return true;
                }}
                onPicker={() => undefined}
                restore={null}
                active
                touch={touch}
                uploading={uploading}
                onCancelUpload={() => cancelStarting(c.id)}
              />
              {drop.overlay}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
