'use client';

// Full-screen image viewer on the same page (replaces "open in a new tab").
// Click the image to switch between fit-to-screen and actual size; Esc or
// the close button (or a click on the backdrop) closes it.

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@/components/ui';

export function Lightbox({ src, alt, caption, blur, onClose }: {
  src: string; alt: string; caption?: string; blur?: boolean; onClose: () => void;
}) {
  const [actual, setActual] = useState(false);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey, true); document.body.style.overflow = prev; };
  }, [onClose]);

  if (!mounted) return null;
  const btn = { width: 36, height: 36, border: '1px solid rgba(255,255,255,.18)', borderRadius: 9, background: 'rgba(18,21,28,.85)', color: '#fff', display: 'grid', placeItems: 'center', cursor: 'pointer' } as const;

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={alt} className="lightbox"
      onClick={onClose}
      style={{ position: 'fixed', inset: 0, zIndex: 70, background: 'rgba(5,6,9,.97)', display: 'flex', flexDirection: 'column' }}>
      <div onClick={(e) => e.stopPropagation()}
        style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', color: '#E6E9EF', fontSize: 13 }}>
        <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{caption || alt}</span>
        <button type="button" style={{ ...btn, width: 'auto', padding: '0 12px', fontSize: 12.5 }} onClick={() => setActual((a) => !a)}>
          {actual ? 'Fit to screen' : 'Actual size'}
        </button>
        <button type="button" style={btn} aria-label="Close" onClick={onClose}><Icon name="x" size={16} /></button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: actual ? 'auto' : 'hidden', display: 'flex', alignItems: actual ? 'flex-start' : 'center', justifyContent: actual ? 'flex-start' : 'center', padding: actual ? 0 : '0 16px 16px' }}>
        <img src={src} alt={alt}
          onClick={(e) => { e.stopPropagation(); setActual((a) => !a); }}
          style={actual
            ? { display: 'block', flex: 'none', width: 'auto', height: 'auto', maxWidth: 'none', maxHeight: 'none', margin: 'auto', cursor: 'zoom-out', filter: blur ? 'blur(6px)' : 'none' }
            : { display: 'block', maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', cursor: 'zoom-in', borderRadius: 6, filter: blur ? 'blur(6px)' : 'none' }} />
      </div>
    </div>,
    document.body,
  );
}
