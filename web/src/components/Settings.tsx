// Forge: Configuración. Cuentas (Subswitch's accounts, read only), Dormir sesiones, Automatizaciones, Notificaciones,
// Apariencia and Salud de Forge. Every number is the server's; a section with no route of its own shows only the real
// values it can read and has no switches that do nothing.
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { cx, relative } from '../format';
import { currentLang, m, setLang } from '../messages';
import { href, notifications, push, stored, useNow, usePushState } from '../store';
import type { AccountsView, AccountView, Card, HealthView, ListMode, State } from '../types';
import { setFolderMode } from './listOrder';
import { ChevronRight } from 'lucide-react';
import { useHosts } from '../hosts';
import { Machines } from './Hosts';
import { refreshAutomations, useAutomations } from '../automations';
import { DevicesSettings } from './DevicesSettings';

const c = m.forge.config;
export const SECTIONS = ['cuentas', 'dispositivos', 'maquinas', 'dormir', 'automatizaciones', 'avisos', 'apariencia', 'salud'] as const;
type Section = (typeof SECTIONS)[number];

interface Props {
  section: string | null;
  state: State;
  cards: Card[];
  accounts: AccountsView | null;
  toast: (text: string) => void;
}

export function Settings({ section, state, cards, accounts, toast }: Props) {
  // Máquinas exists only with more than one
  const hosts = useHosts();
  const sections = SECTIONS.filter((s) => s !== 'maquinas' || hosts.length > 0);
  const sec: Section = sections.find((s) => s === section) ?? 'cuentas';
  // on a phone the sections are one row that scrolls sideways: the open one is brought into it
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = nav.current;
    const on = el?.querySelector<HTMLElement>('.on');
    if (!el || !on || el.scrollWidth <= el.clientWidth) return;
    const left = on.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft;
    if (left < el.scrollLeft || left + on.offsetWidth > el.scrollLeft + el.clientWidth) el.scrollLeft = Math.max(0, left - 8);
  }, [sec]);
  return (
    <div className="cfgv">
      <div className="oh">
        <div className="tt">
          <h1>{c.title}</h1>
        </div>
      </div>
      <div className="cfg">
        <nav ref={nav} className="cfgn" aria-label={c.title}>
          {sections.map((s) => (
            <a key={s} className={cx('navrow', s === sec && 'on')} href={href.config(s)} aria-current={s === sec ? 'page' : undefined} data-cfg={s}>
              {c.sections[s]}
            </a>
          ))}
        </nav>
        <div className="cfgb" data-section={sec}>
          <h2>{c.sections[sec]}</h2>
          {sec === 'cuentas' && <Accounts data={accounts} cards={cards} />}
          {sec === 'dispositivos' && <DevicesSettings toast={toast} />}
          {sec === 'maquinas' && <Machines cards={cards} boards={state.boards} toast={toast} />}
          {sec === 'dormir' && <Sleep state={state} cards={cards} />}
          {sec === 'automatizaciones' && <AutomationsLine />}
          {sec === 'avisos' && <Notices />}
          {sec === 'apariencia' && <Appearance state={state} toast={toast} />}
          {sec === 'salud' && <Health stuck={state.stuck ?? 0} others={state.others.map((o) => o.session)} />}
        </div>
      </div>
    </div>
  );
}

// ---------- Cuentas ----------
const full = (a: AccountView) => a.limitObserved || a.windows.some((w) => (w.usedPercent ?? 0) >= 100);
type Pill = 'active' | 'standby' | 'full' | 'nologin';
export function pillOf(a: AccountView): Pill {
  if (a.active) return 'active';
  if (a.usable) return 'standby';
  if (!a.error && full(a)) return 'full';
  return 'nologin';
}
/** "mié 18 nov": short enough to sit beside its bar on a phone. */
const day = (iso: string | null) => {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return '';
  const d = new Date(t);
  const part = (o: Intl.DateTimeFormatOptions) => d.toLocaleDateString(m.locale, o).replace(/\./g, '');
  return m.dates.wdDayMonth(part({ weekday: 'short' }), d.getDate(), part({ month: 'short' }));
};

function Accounts({ data, cards }: { data: AccountsView | null; cards: Card[] }) {
  const now = useNow();
  if (!data) return <p className="muted">{m.loading}</p>;
  return (
    <>
      <p className="sub">
        {c.accountsSub}
        {data.autoResumes > 0 && ` (${c.autoResumes(data.autoResumes)}).`}
      </p>
      {data.observedAt && <p className="obs">{c.observed(relative(data.observedAt, now))}</p>}
      {!data.providers.length && <p className="muted">{c.noAccounts}</p>}
      {data.providers.map((p) => {
        const ok = p.accounts.filter((a) => a.usable).length;

        return (
          <section key={p.id} className="prov" data-provider={p.id}>
            <h3>
              {c.provider[p.id] ?? p.id}
              <span className={cx('pill', ok ? 'ok' : 'bad')}>{c.usableOf(ok, p.accounts.length)}</span>
            </h3>
            <div className="accs">
              {p.accounts.map((a) => (
                <AccountCard key={a.id} provider={c.provider[p.id] ?? p.id} account={a} sessions={cards.filter((x) => x.session && !x.closedAt && x.agent === p.id && x.account === a.label).length} />
              ))}
            </div>
          </section>
        );
      })}
    </>
  );
}

function AccountCard({ provider, account: a, sessions }: { provider: string; account: AccountView; sessions: number }) {
  const pill = pillOf(a);
  const bars = a.windows.filter((w) => typeof w.usedPercent === 'number');
  return (
    <div className={cx('acc', a.active && 'act')} data-account={a.id} data-pill={pill}>
      <div className="top">
        <b>
          {provider} · {a.label}
        </b>
        <span className="sp" />
        <span className={cx('pill', pill === 'active' && 'ok', pill === 'full' && 'warn', pill === 'nologin' && 'bad')}>{c.pill[pill]}</span>
      </div>
      <div className="em">{a.email || c.noIdentity}</div>
      {pill === 'nologin' && !bars.length ? (
        <div className="ln">{c.noCredentials}</div>
      ) : (
        <>
          {bars.map((w, i) => {
            const pct = Math.max(0, Math.min(100, Math.round(w.usedPercent ?? 0)));
            const same = bars.slice(0, i).filter((x) => x.kind === w.kind).length;
            return (
              <div key={`${w.kind}-${i}`} className="use">
                <div className="l">
                  <span>{c.window(w.kind, same)}</span>
                  <span>
                    {pct}%{w.resetsAt ? ` · ${c.resets(day(w.resetsAt))}` : ''}
                  </span>
                </div>
                <div className="tr" role="meter" aria-label={c.window(w.kind, same)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
                  <i className={cx(pct >= 100 ? 'full' : pct >= 80 && 'hot')} style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
          <div className="ln">
            <span>{a.limitObserved && a.limitResetsAt ? c.limitUntil(day(a.limitResetsAt)) : a.loginExpiresAt ? c.loginUntil(day(a.loginExpiresAt)) : c.loginOk}</span>
            {sessions > 0 && <span>{c.sessions(sessions)}</span>}
          </div>
        </>
      )}
    </div>
  );
}

// ---------- the others ----------
function Row({ title, hint, value }: { title: string; hint?: string; value: React.ReactNode }) {
  return (
    <div className="setr">
      <div>
        {title}
        {hint && <small>{hint}</small>}
      </div>
      <span className="v">{value}</span>
    </div>
  );
}

function Sleep({ state, cards }: { state: State; cards: Card[] }) {
  return (
    <>
      <p className="sub">{c.sleepSub}</p>
      <Row title={c.asleepNow} hint={c.asleepNowHint} value={cards.filter((x) => x.asleep && !x.closedAt).length} />
      {typeof state.sleepy === 'number' && <Row title={c.sleepyNow} hint={c.sleepyHint} value={state.sleepy} />}
    </>
  );
}

/** Automatizaciones live in the list; here, one line that leads to them. */
function AutomationsLine() {
  const { list, loaded } = useAutomations();
  useEffect(() => void refreshAutomations(), []);
  return (
    <a className="setr link" href={href.automations} data-cfg-link="automatizaciones">
      <div>
        {m.auto.configLine}
        {loaded && <small>{m.auto.configCount(list.length)}</small>}
      </div>
      <ChevronRight size={16} className="muted" aria-hidden="true" />
    </a>
  );
}

/** What the bell offered: avisos on this device (push where the browser has it), a test, and how to undo a block. */
function Notices() {
  const [perm, setPerm] = useState(notifications.permission);
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState<'sent' | 'failed' | null>(null);
  const pushState = usePushState();
  const install = notifications.needsHomeScreen();
  const canPush = push.supported();
  const on = !install && perm === 'granted' && (!canPush || pushState === 'on');
  const offer = !install && !on && (perm === 'default' || perm === 'granted');
  const enabling = busy || pushState === 'pending';
  return (
    <>
      <p className="sub">{c.noticesSub}</p>
      <div className="setr col">
        <div>
          {m.bellEnable}
          <small>{install ? m.bellHomeScreen : on ? m.bellOn : perm === 'denied' ? (notifications.installedIOS() ? m.bellBlockedInstalled : m.bellBlocked) : perm === 'unsupported' ? m.bellUnsupported : pushState === 'failed' ? m.bellFailed : m.bellEnableHint}</small>
        </div>
        <div className="btns">
          {offer && (
            <button
              className="b p"
              disabled={enabling}
              onClick={async () => {
                setBusy(true);
                setPerm(await push.enable());
                setBusy(false);
              }}
            >
              {enabling ? m.bellEnabling : m.bellEnable}
            </button>
          )}
          {on && canPush && (
            <>
              <button className="b" onClick={() => push.test().then(() => setTested('sent'), () => setTested('failed'))}>
                {m.bellTest}
              </button>
              <button className="b quiet" onClick={() => void push.disable().then(() => setPerm(notifications.permission()))}>
                {m.bellDisable}
              </button>
            </>
          )}
        </div>
        {tested && <p role="status">{tested === 'sent' ? m.bellTestSent : m.bellTestFailed}</p>}
      </div>
    </>
  );
}

// ---------- Apariencia: the theme and the list's density, kept in this browser ----------
const THEME = 'forge.theme';
const DENSITY = 'forge.density';
export function applyLook() {
  const root = document.documentElement;
  const theme = stored.get(THEME);
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  else delete root.dataset.theme;
  // compact is the default (round 4: more threads fit); Cómoda is the owner's choice
  if (stored.get(DENSITY) === 'comfy') root.dataset.density = 'comfy';
  else delete root.dataset.density;
}

function Segmented({ value, options, onChange, label }: { value: string; options: Record<string, string>; onChange: (v: string) => void; label: string }) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {Object.entries(options).map(([k, v]) => (
        <button key={k} role="radio" aria-checked={value === k} className={cx(value === k && 'on')} onClick={() => onChange(k)}>
          {v}
        </button>
      ))}
    </div>
  );
}

function Appearance({ state, toast }: { state: State; toast: (text: string) => void }) {
  const [theme, setTheme] = useState(() => stored.get(THEME) ?? 'system');
  const [density, setDensity] = useState(() => stored.get(DENSITY) ?? 'compact');
  // one Orden for every folder (each folder's own menu sets it for that folder alone)
  const folders = state.boards.map((b) => state.lists?.folders[b.id]?.mode ?? 'priority');
  const all: ListMode | '' = folders.every((f) => f === folders[0]) ? (folders[0] ?? 'priority') : '';
  const o = m.forge.order;
  return (
    <>
      <div className="setr" data-row="language">
        <div>
          {c.language}
          <small>{c.languageHint}</small>
        </div>
        <Segmented label={c.language} value={currentLang()} options={c.languages} onChange={(v) => setLang(v === 'es' ? 'es' : 'en')} />
      </div>
      <div className="setr">
        <div>
          {c.theme}
          <small>{c.themeHint}</small>
        </div>
        <Segmented
          label={c.theme}
          value={theme}
          options={c.themes}
          onChange={(v) => {
            setTheme(v);
            stored.set(THEME, v === 'system' ? null : v);
            applyLook();
          }}
        />
      </div>
      <div className="setr">
        <div>
          {c.density}
          <small>{c.densityHint}</small>
        </div>
        <Segmented
          label={c.density}
          value={density}
          options={c.densities}
          onChange={(v) => {
            setDensity(v);
            stored.set(DENSITY, v === 'compact' ? null : v);
            applyLook();
          }}
        />
      </div>
      <div className="setr">
        <div>
          {o.all}
          <small>{all ? o.allHint : `${o.mixed}. ${o.allHint}`}</small>
        </div>
        <Segmented
          label={o.all}
          value={all}
          options={o.modes}
          onChange={(v) => {
            for (const b of state.boards) if ((state.lists?.folders[b.id]?.mode ?? 'priority') !== v) void setFolderMode(b.id, v as ListMode, toast);
          }}
        />
      </div>
    </>
  );
}

/** Owner 2026-11-13: today's three numbers and the last 7 days as small bars (stuck, with the nudges inside). */
function StuckBlock({ data }: { data: NonNullable<HealthView['stuck']> }) {
  const t0 = data.today;
  const top = Math.max(1, ...data.last7.map((d) => d.entered));
  const dayName = (day: string) => {
    const d = new Date(`${day}T12:00:00`);
    return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString(m.locale, { weekday: 'short' }).replace('.', '');
  };
  const secs = t0.medianDetectMs == null ? '' : t0.medianDetectMs < 60000 ? m.dur.s(Math.round(t0.medianDetectMs / 1000)) : m.dur.min(Math.round(t0.medianDetectMs / 60000));
  return (
    <section className="stuckh" data-stuck aria-label={c.stuckBlock}>
      <h3>{c.stuckBlock}</h3>
      {t0.entered === 0 ? (
        <p className="muted" data-empty>{c.stuckNone}</p>
      ) : (
        <div className="sth3">
          {(['entered', 'cleared', 'nudges', 'autoNudges'] as const).filter((k) => t0[k] !== undefined).map((k) => (
            <div key={k} data-metric={`stuck-${k}`}>
              <b>{t0[k]}</b>
              <small>{c.stuckToday[k]}</small>
            </div>
          ))}
        </div>
      )}
      {secs && t0.entered > 0 && <small className="muted">{c.stuckDetect(secs)}</small>}
      <div className="stw" role="img" aria-label={c.stuckWeek}>
        {data.last7.map((d) => (
          <div key={d.day} className="stb" title={c.stuckDay(dayName(d.day), d.entered, d.nudges)} data-day={d.day}>
            <span className="bar" style={{ height: `${Math.round((d.entered / top) * 100)}%` }}>
              <span className="nud" style={{ height: d.entered ? `${Math.round((Math.min(d.nudges, d.entered) / d.entered) * 100)}%` : '0' }} />
            </span>
            <small>{dayName(d.day)}</small>
          </div>
        ))}
      </div>
      <small className="muted">{c.stuckWeek}</small>
    </section>
  );
}

function Health({ stuck, others }: { stuck: number; others: string[] }) {
  const now = useNow();
  const [h, setH] = useState<HealthView | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let off = false;
    const read = () =>
      api.health().then(
        (v) => {
          if (off) return;
          setH(v);
          setFailed(false);
        },
        () => !off && setFailed(true),
      );
    void read();
    const t = window.setInterval(read, 60000);
    return () => {
      off = true;
      window.clearInterval(t);
    };
  }, []);
  return (
    <>
      <p className="sub">{c.healthSub}</p>
      {failed && !h && <p className="muted">{c.loadFailed}</p>}
      {h && (
        <>
          <Row title={c.mismatches} hint={`${c.mismatchesHint} ${h.state.checkedAt ? c.checked(relative(h.state.checkedAt, now)) : c.notChecked}`} value={<b data-metric="mismatches">{h.state.mismatches24h}</b>} />
          <Row title={c.terminalOpens} hint={c.terminalOpensHint} value={<b data-metric="terminal">{h.terminal.opens7d}</b>} />
          <Row title={c.stuckNow} hint={c.stuckHint} value={<b data-metric="stuck">{stuck}</b>} />
          {h.stuck && <StuckBlock data={h.stuck} />}
        </>
      )}
      {/* tmux sessions that are not threads (a keeper, a test session): read only, out of the list */}
      {others.length > 0 && (
        <div className="otras" data-others>
          <h3>{c.others(others.length)}</h3>
          <p>{others.join(' · ')}</p>
          <small className="muted">{m.othersHint}</small>
        </div>
      )}
    </>
  );
}
