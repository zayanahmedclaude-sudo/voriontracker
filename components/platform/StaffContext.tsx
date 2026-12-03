'use client';

import { createContext, useContext } from 'react';
import type { StaffMe } from '@/lib/platform/client';

export const StaffCtx = createContext<StaffMe | null>(null);

/** The signed-in staff member (only inside the platform console). */
export function useStaff() {
  const s = useContext(StaffCtx);
  if (!s) throw new Error('useStaff outside the platform console');
  return s;
}
