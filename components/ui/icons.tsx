// Icon set copied from the HourKeepr prototype (design/prototype/app.js).
// Static SVG fragments only; never pass user data through these.
import type { CSSProperties } from 'react';

const PATHS = {
  sun: "<circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4\"/>",
  moon: "<path d=\"M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z\"/>",
  grid: "<rect x=\"3\" y=\"3\" width=\"7\" height=\"7\" rx=\"1.5\"/><rect x=\"14\" y=\"3\" width=\"7\" height=\"7\" rx=\"1.5\"/><rect x=\"3\" y=\"14\" width=\"7\" height=\"7\" rx=\"1.5\"/><rect x=\"14\" y=\"14\" width=\"7\" height=\"7\" rx=\"1.5\"/>",
  live: "<circle cx=\"12\" cy=\"12\" r=\"2\"/><path d=\"M16.2 7.8a6 6 0 0 1 0 8.4M7.8 16.2a6 6 0 0 1 0-8.4M19 5a10 10 0 0 1 0 14M5 19A10 10 0 0 1 5 5\"/>",
  lines: "<path d=\"M3 6h10M3 12h16M3 18h7\"/>",
  image: "<rect x=\"3\" y=\"4\" width=\"18\" height=\"16\" rx=\"2\"/><circle cx=\"9\" cy=\"10\" r=\"2\"/><path d=\"m21 16-5-5-9 9\"/>",
  flag: "<path d=\"M5 21V4m0 0h11l-2 4 2 4H5\"/>",
  chart: "<path d=\"M3 21h18M6 17v-6M11 17V5M16 17v-9\"/>",
  file: "<path d=\"M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z\"/><path d=\"M14 3v6h6M8 13h8M8 17h5\"/>",
  monitor: "<rect x=\"2\" y=\"4\" width=\"20\" height=\"13\" rx=\"2\"/><path d=\"M8 21h8M12 17v4\"/>",
  alert: "<path d=\"M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z\"/><path d=\"M12 9v4M12 17h.01\"/>",
  shield: "<path d=\"M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z\"/>",
  users: "<circle cx=\"9\" cy=\"8\" r=\"3.5\"/><path d=\"M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6\"/>",
  building: "<rect x=\"4\" y=\"3\" width=\"16\" height=\"18\" rx=\"2\"/><path d=\"M9 7h1M14 7h1M9 11h1M14 11h1M9 15h1M14 15h1\"/>",
  key: "<circle cx=\"8\" cy=\"15\" r=\"4\"/><path d=\"m11 12 9-9M17 6l3 3M14 9l2 2\"/>",
  pulse: "<path d=\"M3 12h4l3-8 4 16 3-8h4\"/>",
  download: "<path d=\"M12 3v12m0 0-4.5-4.5M12 15l4.5-4.5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2\"/>",
  search: "<circle cx=\"11\" cy=\"11\" r=\"7\"/><path d=\"m20 20-3.5-3.5\"/>",
  bell: "<path d=\"M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10.3 21a1.9 1.9 0 0 0 3.4 0\"/>",
  menu: "<path d=\"M4 6h16M4 12h16M4 18h16\"/>",
  x: "<path d=\"M18 6 6 18M6 6l12 12\"/>",
  check: "<path d=\"m5 12 5 5L20 7\"/>",
  plus: "<path d=\"M12 5v14M5 12h14\"/>",
  globe: "<circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18\"/>",
  card: "<rect x=\"2\" y=\"5\" width=\"20\" height=\"14\" rx=\"2\"/><path d=\"M2 10h20M6 15h4\"/>",
  toggle: "<rect x=\"2\" y=\"7\" width=\"20\" height=\"10\" rx=\"5\"/><circle cx=\"16\" cy=\"12\" r=\"3\"/>",
  mega: "<path d=\"m3 11 15-6v14L3 13zM11 15.5V20a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1v-5.5\"/>",
  lock: "<rect x=\"5\" y=\"11\" width=\"14\" height=\"10\" rx=\"2\"/><path d=\"M8 11V7a4 4 0 0 1 8 0v4\"/>",
  copy: "<rect x=\"9\" y=\"9\" width=\"12\" height=\"12\" rx=\"2\"/><path d=\"M5 15V5a2 2 0 0 1 2-2h10\"/>",
  send: "<path d=\"M22 2 11 13M22 2l-7 20-4-9-9-4z\"/>",
  chev: "<path d=\"m8 9 4-4 4 4M16 15l-4 4-4-4\"/>",
  msg: "<path d=\"M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z\"/>",
  refresh: "<path d=\"M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5\"/>",
  eye: "<path d=\"M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/>",
  trash: "<path d=\"M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14\"/>",
  arrow: "<path d=\"M5 12h14M13 6l6 6-6 6\"/>",
  server: "<rect x=\"3\" y=\"4\" width=\"18\" height=\"7\" rx=\"2\"/><rect x=\"3\" y=\"13\" width=\"18\" height=\"7\" rx=\"2\"/><path d=\"M7 7.5h.01M7 16.5h.01\"/>",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16, color = 'currentColor', style }: { name: IconName; size?: number; color?: string; style?: CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ stroke: color, ...style }}
      dangerouslySetInnerHTML={{ __html: PATHS[name] }} />
  );
}

/** HourKeepr mark: an hourglass that forms an H (brand kit 01 Logos/hourkeepr-mark.svg).
 *  `dot` colours the lower glass (the status light), e.g. deep daylight on light grounds. */
export function Mark({ size = 22, color = '#D4F65A', dot }: { size?: number; color?: string; dot?: string }) {
  const low = dot || color;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <path d="M10 10V54M54 10V54" fill="none" stroke={color} strokeWidth={9} strokeLinecap="round" />
      <path d="M20 14H44L32 30Z" fill={color} stroke={color} strokeWidth={4} strokeLinejoin="round" />
      <path d="M20 50H44L32 34Z" fill={low} stroke={low} strokeWidth={4} strokeLinejoin="round" />
    </svg>
  );
}

/** Pulse AI sparkle (prototype `sp`). */
export function Sparkle({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="#B7A2FF" aria-hidden="true">
      <path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z" />
    </svg>
  );
}
