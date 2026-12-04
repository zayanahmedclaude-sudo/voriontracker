'use client';

// React versions of the HourKeepr prototype's building blocks
// (design/prototype/app.js). They only emit the prototype's class names, so
// all styling comes from the prototype stylesheet in app/globals.css.

import type { ButtonHTMLAttributes, CSSProperties, ReactNode } from 'react';
import { Icon, type IconName } from './icons';

export { Icon, Mark, Sparkle, type IconName } from './icons';
export { UIProvider, useUI, type Command, type ModalOptions, type ModalValues } from './overlay';

const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ');

/* ---------- buttons ---------- */

export type BtnKind = 'p' | 'ai' | 'd' | 'gh';

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  kind?: BtnKind;
  sm?: boolean;
  icon?: IconName;
  iconSize?: number;
};

/** `.btn` with optional `p` (primary), `ai`, `d` (danger), `gh` (ghost) and `sm`. */
export function Btn({ kind, sm, icon, iconSize, className, children, type = 'button', ...rest }: BtnProps) {
  return (
    <button type={type} className={cx('btn', sm && 'sm', kind, className)} {...rest}>
      {icon && <Icon name={icon} size={iconSize ?? (sm ? 14 : 15)} />}
      {children}
    </button>
  );
}

/* ---------- status pills ---------- */

/** Pill colour classes: g green, a amber, r red, b blue, n neutral, vv violet, l lime. */
export type Tone = 'g' | 'a' | 'r' | 'b' | 'n' | 'vv' | 'l';

const STATUS_TONE: Record<string, Tone> = {
  Working: 'g', Idle: 'a', Offline: 'n', Open: 'r', Resolved: 'g', Dismissed: 'n', Escalated: 'vv',
  Active: 'g', Left: 'n', Terminated: 'r', Suspended: 'r', Healthy: 'g', Pending: 'a', Revoked: 'n',
  'On break': 'a', 'On Break': 'a', 'Checked out': 'n',
};

export function Pill({ tone, icon, children, style }: { tone?: Tone; icon?: IconName; children: ReactNode; style?: CSSProperties }) {
  const t = tone ?? (typeof children === 'string' ? STATUS_TONE[children] : undefined) ?? 'n';
  return (
    <span className={cx('pill', t)} style={style}>
      {icon && <Icon name={icon} size={11} />}
      {children}
    </span>
  );
}

/* ---------- segmented control and chips ---------- */

export function Seg<T extends string>({ options, value, onChange, label }: {
  options: readonly T[]; value: T; onChange: (v: T) => void; label?: string;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o} type="button" className={o === value ? 'on' : ''} aria-pressed={o === value} onClick={() => onChange(o)}>
          {o}
        </button>
      ))}
    </div>
  );
}

export function Chips<T extends string>({ options, value, onChange }: {
  options: ReadonlyArray<readonly [T, number | string | undefined]>; value: T; onChange: (v: T) => void;
}) {
  return (
    <div className="row" style={{ gap: 6 }}>
      {options.map(([o, n]) => (
        <button key={o} type="button" className={cx('chip', o === value && 'on')} aria-pressed={o === value} onClick={() => onChange(o)}>
          {o}
          {n !== undefined && <span className="mono" style={{ fontSize: 11, color: 'var(--mute)' }}>{n}</span>}
        </button>
      ))}
    </div>
  );
}

/* ---------- switch and checkbox ---------- */

export function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" className={cx('sw', on && 'on')} role="switch" aria-checked={on} aria-label={label}
      disabled={disabled} onClick={() => onChange(!on)}>
      <i />
    </button>
  );
}

export function Check({ on, onChange, label, danger }: { on: boolean; onChange: (v: boolean) => void; label: string; danger?: boolean }) {
  return (
    <button type="button" className={cx('cb', on && 'on', danger && 'del')} role="checkbox" aria-checked={on} aria-label={label}
      onClick={() => onChange(!on)}>
      <Icon name="check" size={14} color="#0C0F14" />
    </button>
  );
}

/* ---------- layout ---------- */

/** Page header (prototype `head(sub, title, right)`). */
export function PageHead({ sub, title, right }: { sub?: ReactNode; title: ReactNode; right?: ReactNode }) {
  return (
    <div className="ph">
      <div>
        {sub && <div className="sub">{sub}</div>}
        <h1>{title}</h1>
      </div>
      {right && <div className="row">{right}</div>}
    </div>
  );
}

export function Card({ title, right, pad, children, className, style }: {
  title?: ReactNode; right?: ReactNode; pad?: boolean; children?: ReactNode; className?: string; style?: CSSProperties;
}) {
  return (
    <section className={cx('card', className)} style={style}>
      {(title || right) && (
        <div className="hd">
          {typeof title === 'string' ? <h2>{title}</h2> : title}
          {right}
        </div>
      )}
      {pad ? <div className="pad">{children}</div> : children}
    </section>
  );
}

export type KpiItem = { label: ReactNode; value: ReactNode; delta?: ReactNode; deltaColor?: string; valueColor?: string };

export function Kpis({ items, six }: { items: KpiItem[]; six?: boolean }) {
  return (
    <div className={cx('kpis', six && 'k6')}>
      {items.map((k, i) => (
        <div className="kpi" key={i}>
          <div className="l">{k.label}</div>
          <div className="v" style={k.valueColor ? { color: k.valueColor } : undefined}>{k.value}</div>
          {k.delta !== undefined && <div className="d" style={{ color: k.deltaColor ?? 'var(--ink2)' }}>{k.delta}</div>}
        </div>
      ))}
    </div>
  );
}

/* ---------- people ---------- */

export const initials = (name?: string | null) =>
  String(name || '?').trim().split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase();

export function Avatar({ name, size, color }: { name: string; size?: number; color?: string }) {
  const style: CSSProperties = {};
  if (size) Object.assign(style, { width: size, height: size, fontSize: Math.round(size * 0.36) });
  if (color) style.color = color;
  return <span className="av" style={style} aria-hidden="true">{initials(name)}</span>;
}

export function Who({ name, detail, color }: { name: string; detail?: ReactNode; color?: string }) {
  return (
    <span className="who">
      <Avatar name={name} color={color} />
      <span>
        <b>{name}</b>
        {detail && <small>{detail}</small>}
      </span>
    </span>
  );
}

/* ---------- small pieces ---------- */

export function Bar({ pct, color }: { pct: number; color?: string }) {
  const w = Math.max(0, Math.min(100, pct));
  return <span className="bar" role="img" aria-label={`${Math.round(w)}%`}><i style={{ width: `${w}%`, background: color }} /></span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Field({ id, label, children }: { id: string; label: ReactNode; children: ReactNode }) {
  return (
    <div className="fld">
      <label htmlFor={id}>{label}</label>
      {children}
    </div>
  );
}

export function Note({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <span className="note" style={style}>{children}</span>;
}

export function LiveDot({ color = 'var(--green)', pulse }: { color?: string; pulse?: boolean }) {
  return <span className={cx('dot', pulse && 'pulse')} style={{ background: color }} />;
}

/** Minutes as "7h 05m" (prototype `hm`). */
export const hm = (m: number) => `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, '0')}m`;

/** Rows to CSV text (prototype `csv`). */
export const toCsv = (rows: unknown[][]) =>
  rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');

/** Save text as a file in the browser. */
export function downloadText(filename: string, text: string, type = 'text/csv') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
