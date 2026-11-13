// The maqueta's terminal: a still picture of a session's screen instead of the live socket.
import { fakeScreen } from './api';
import { m } from '../messages';

export function TerminalView({ title }: { cardId: string; title: string; [prop: string]: unknown }) {
  return (
    <div className="termbox">
      <div className="term" role="img" aria-label={m.terminal(title)}>
        <pre className="faketerm">
          {fakeScreen(title)}
          <i>{m.chat.maquetaTerminal}</i>
          <b>❯ </b>
        </pre>
      </div>
    </div>
  );
}
