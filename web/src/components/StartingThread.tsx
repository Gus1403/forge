// Round 4: the thread of a session he just started, while the server opens it: its name and spinner in the header,
// his message as the first bubble, and the composer ready for the next one (sent as soon as the session is open).
import { useState } from 'react';
import { ChevronLeft, LoaderCircle } from 'lucide-react';
import { cardName } from '../format';
import { m } from '../messages';
import { href } from '../store';
import type { Card } from '../types';
import { Composer, type Attachment } from '../chat/Composer';
import { Glyph } from './Glyph';
import { queueOnStarting, startingOf, useStarting } from './newSession';

export function StartingThread({ card: c, phone, touch }: { card: Card; phone: boolean; touch: boolean }) {
  useStarting();
  const s = startingOf(c.id);
  const [files, setFiles] = useState<Attachment[]>([]);
  const name = cardName(c);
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
      </div>
      <div className="tbody">
        <div className="chatwrap on-chat">
          <div className="chatpane">
            <div className="chatv">
              <div className="cmain">
                <div className="cscroll">
                  <div className="ccol">
                    {[s?.text ?? c.work, ...(s?.queued ?? [])].map((text, i) => (
                      <div key={i} className="cbk k-user pend">
                        <div className="cu">
                          <div className="cub">
                            <div className="cut">{text}</div>
                          </div>
                        </div>
                      </div>
                    ))}
                    <p className="cstarting" role="status">
                      <LoaderCircle size={14} className="spin" aria-hidden="true" />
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
                onSend={(text) => queueOnStarting(c.id, text)}
                onPicker={() => undefined}
                restore={null}
                active
                touch={touch}
                uploading={null}
                onCancelUpload={() => undefined}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
