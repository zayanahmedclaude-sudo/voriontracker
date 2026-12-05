'use client';

// Modals, toasts and the ⌘K command menu, matching the prototype's
// `modal()`, `toast()` and `openCmd()` (design/prototype/app.js).

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from './icons';

export type ModalValues = Record<string, string | boolean>;

export type ModalOptions = {
  title: string;
  body: ReactNode;
  /** Replaces the default Cancel / OK footer. */
  foot?: ReactNode;
  ok?: string;
  danger?: boolean;
  /** Receives every named field in the body. Return false to keep the dialog open. */
  onOk?: (values: ModalValues) => boolean | void | Promise<boolean | void>;
};

export type Command = { label: string; hint?: string; icon?: IconName; run: () => void };

type Toast = { id: number; msg: string; kind?: 'warn' };

type UIContext = {
  toast: (msg: string, kind?: 'warn') => void;
  modal: (o: ModalOptions) => void;
  closeModal: () => void;
  openCommand: () => void;
};

const Ctx = createContext<UIContext | null>(null);

export function useUI() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useUI must be used inside <UIProvider>');
  return ctx;
}

export function UIProvider({ commands, children }: { commands: Command[]; children: ReactNode }) {
  const [mod, setMod] = useState<ModalOptions | null>(null);
  const [cmd, setCmd] = useState<{ q: string; i: number } | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const nextId = useRef(1);
  const returnFocus = useRef<HTMLElement | null>(null);

  const toast = useCallback((msg: string, kind?: 'warn') => {
    const id = nextId.current++;
    setToasts((t) => [...t, { id, msg, kind }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3400);
  }, []);

  const rememberFocus = () => {
    if (!returnFocus.current) returnFocus.current = document.activeElement as HTMLElement | null;
  };
  const restoreFocus = () => {
    const el = returnFocus.current;
    returnFocus.current = null;
    if (el && document.contains(el)) el.focus();
  };

  const modal = useCallback((o: ModalOptions) => { rememberFocus(); setCmd(null); setMod(o); }, []);
  const closeModal = useCallback(() => { setMod(null); setCmd(null); setBusy(false); restoreFocus(); }, []);
  const openCommand = useCallback(() => { rememberFocus(); setMod(null); setCmd({ q: '', i: 0 }); }, []);

  const items = useMemo(() => {
    if (!cmd) return [];
    const q = cmd.q.toLowerCase().trim();
    return commands.filter((c) => !q || c.label.toLowerCase().includes(q) || (c.hint || '').toLowerCase().includes(q)).slice(0, 12);
  }, [cmd, commands]);
  const sel = cmd ? Math.min(cmd.i, Math.max(0, items.length - 1)) : 0;

  const runItem = useCallback((i: number) => {
    const it = items[i];
    closeModal();
    if (it) it.run();
  }, [items, closeModal]);

  const submit = useCallback(async () => {
    if (!mod) return;
    const values: ModalValues = {};
    formRef.current?.querySelectorAll<HTMLInputElement>('[name]').forEach((x) => {
      values[x.name] = x.type === 'checkbox' ? x.checked : String(x.value ?? '').trim();
    });
    if (!mod.onOk) { closeModal(); return; }
    setBusy(true);
    try {
      const r = await mod.onOk(values);
      if (r !== false) closeModal();
    } finally {
      setBusy(false);
    }
  }, [mod, closeModal]);

  // Keyboard: ⌘K / Ctrl+K opens the command menu; arrows, Enter and Escape drive it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openCommand(); return; }
      if (cmd) {
        if (e.key === 'ArrowDown') { e.preventDefault(); setCmd((c) => c && { ...c, i: Math.min(c.i + 1, Math.max(0, items.length - 1)) }); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); setCmd((c) => c && { ...c, i: Math.max(0, c.i - 1) }); }
        else if (e.key === 'Enter') { e.preventDefault(); runItem(sel); }
        else if (e.key === 'Escape') closeModal();
        return;
      }
      if (e.key === 'Escape' && mod) closeModal();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [cmd, mod, items.length, sel, openCommand, closeModal, runItem]);

  // Focus the first field when a dialog opens.
  useEffect(() => {
    if (!mod) return;
    const f = formRef.current?.querySelector<HTMLElement>('input:not([readonly]),textarea:not([readonly]),select');
    f?.focus();
  }, [mod]);

  const ctx = useMemo(() => ({ toast, modal, closeModal, openCommand }), [toast, modal, closeModal, openCommand]);

  const onOverlay = (e: React.MouseEvent) => { if (e.target === e.currentTarget) closeModal(); };

  return (
    <Ctx.Provider value={ctx}>
      {children}

      {cmd && (
        <div className="ov" onMouseDown={onOverlay}>
          <div className="dlg cmd" role="dialog" aria-modal="true" aria-label="Command menu">
            <label htmlFor="cmdin" className="sr">Search</label>
            <input id="cmdin" autoFocus autoComplete="off" placeholder="Jump to a page or run an action…"
              value={cmd.q} onChange={(e) => setCmd({ q: e.target.value, i: 0 })} />
            <div style={{ maxHeight: '52vh', overflowY: 'auto', padding: '6px 0' }}>
              {items.length ? items.map((it, i) => (
                <button key={it.label} type="button" className={`cmdi ${i === sel ? 'on' : ''}`}
                  onMouseEnter={() => setCmd((c) => c && { ...c, i })} onClick={() => runItem(i)}>
                  <Icon name={it.icon || 'arrow'} size={15} />
                  <span style={{ flex: 1 }}>{it.label}</span>
                  <span className="note">{it.hint}</span>
                </button>
              )) : <div className="empty">No matches</div>}
            </div>
          </div>
        </div>
      )}

      {mod && (
        <div className="ov" onMouseDown={onOverlay}>
          <div className="dlg" role="dialog" aria-modal="true" aria-labelledby="dlgt">
            <div className="hd">
              <h2 id="dlgt">{mod.title}</h2>
              <button type="button" className="btn gh sm" aria-label="Close" onClick={closeModal}><Icon name="x" /></button>
            </div>
            <form className="bdy" ref={formRef} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
              {mod.body}
              <button type="submit" hidden aria-hidden tabIndex={-1} />
            </form>
            <div className="ft">
              {mod.foot ?? (
                <>
                  <button type="button" className="btn" onClick={closeModal}>Cancel</button>
                  {mod.ok && (
                    <button type="button" className={`btn ${mod.danger ? 'd' : 'p'}`} disabled={busy} onClick={() => void submit()}>
                      {mod.ok}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div className="toast" key={t.id}>
            <Icon name={t.kind === 'warn' ? 'alert' : 'check'} size={16} color={t.kind === 'warn' ? 'var(--warning)' : '#D4F65A'} />
            <span>{t.msg}</span>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
