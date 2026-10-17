// The maqueta's terminal: a still picture of a session's screen instead of the live socket.
import { fakeScreen } from './api';

export function TerminalView({ title }: { cardId: string; title: string; [prop: string]: unknown }) {
  return (
    <div className="termbox">
      <div className="term" role="img" aria-label={`Terminal de ${title}`}>
        <pre className="faketerm">
          {fakeScreen(title)}
          <i>{'\n  Maqueta: aquí se ve la terminal en vivo de la sesión, y se escribe en ella.\n\n'}</i>
          <b>❯ </b>
        </pre>
      </div>
    </div>
  );
}
