'use client';

import { useCallback, useEffect, useState } from 'react';

// Night is the default; the choice is remembered per browser. app/layout.tsx
// applies it before first paint with the same storage key.
export const THEME_KEY = 'hourkeepr-theme';
export type Theme = 'dark' | 'light';

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>('dark');

  useEffect(() => {
    setThemeState(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
  }, []);

  const setTheme = useCallback((t: Theme) => {
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem(THEME_KEY, t); } catch { /* private mode */ }
    setThemeState(t);
  }, []);

  return { theme, setTheme, toggle: () => setTheme(theme === 'light' ? 'dark' : 'light') };
}
