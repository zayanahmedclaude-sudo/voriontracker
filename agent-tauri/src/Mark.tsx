// HourKeepr hourglass mark (brand kit 01 Logos). The mark is an hourglass that
// forms an H: two stems keep the time between them, and in the desktop app the
// lower glass is the status light (02 App icons/tray-*): Daylight while
// recording, amber on break or paused, grey when not recording.
// Colours come from CSS variables in styles.css so both themes follow the kit.

export type MarkState = 'brand' | 'recording' | 'break' | 'offline';

const LOWER: Record<MarkState, string> = {
  brand: 'var(--mark-lower-brand)',
  recording: 'var(--glass-recording)',
  break: 'var(--glass-break)',
  offline: 'var(--glass-offline)',
};

function frameColor(state: MarkState, onTile: boolean) {
  // On the Night tile: the app icon is all Daylight; status marks use Cloud strokes (tray kit).
  if (onTile) return state === 'brand' ? 'var(--tile-recording)' : state === 'offline' ? 'var(--tile-offline)' : 'var(--tile-frame)';
  if (state === 'brand') return 'var(--mark-frame-brand)';
  return state === 'offline' ? 'var(--glass-offline)' : 'var(--ink)';
}

function MarkPaths({ state, onTile = false }: { state: MarkState; onTile?: boolean }) {
  const frame = frameColor(state, onTile);
  const lower = onTile ? `var(--tile-${state === 'brand' ? 'recording' : state})` : LOWER[state];
  return (
    <>
      <path d="M10 10V54M54 10V54" fill="none" stroke={frame} strokeWidth="9" strokeLinecap="round" />
      <path d="M20 14H44L32 30Z" fill={frame} stroke={frame} strokeWidth="4" strokeLinejoin="round" />
      <path className="mark-glass" d="M20 50H44L32 34Z" fill={lower} stroke={lower} strokeWidth="4" strokeLinejoin="round" />
    </>
  );
}

/** The bare mark. `state` lights the lower glass; 'brand' is the logo colourway. */
export function Mark({ size = 22, state = 'brand', label }: { size?: number; state?: MarkState; label?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <MarkPaths state={state} />
    </svg>
  );
}

/** The mark on the Night app-icon tile (same in both themes, like the app icon). */
export function LogoTile({ large = false, state = 'brand', label }: { large?: boolean; state?: MarkState; label?: string }) {
  return (
    <span className={`logo${large ? ' lg' : ''} logo-${state}`} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <svg width={large ? 34 : 20} height={large ? 34 : 20} viewBox="0 0 64 64" aria-hidden="true"><MarkPaths state={state} onTile /></svg>
    </span>
  );
}

/** Horizontal lockup: mark + the "HourKeepr" wordmark as outlines (never retyped). */
export function Logo({ height = 24, state = 'brand' }: { height?: number; state?: MarkState }) {
  return (
    <svg className="lockup" height={height} width={(height * 354) / 64} viewBox="0 0 354 64" role="img" aria-label="HourKeepr">
      <MarkPaths state={state} />
      <g transform="translate(80 58) scale(0.5)" fill="var(--ink)">
        <path d="M56.9 0V-73H71.1V0ZM9 0V-73H23.2V0ZM20.6 -30.3V-42.8H59.5V-30.3Z M112.1 1.9Q104.9 1.9 99.4 -0.4Q93.9 -2.7 90.1 -6.65Q86.3 -10.6 84.35 -15.6Q82.4 -20.6 82.4 -26V-28.1Q82.4 -33.7 84.45 -38.75Q86.5 -43.8 90.35 -47.75Q94.2 -51.7 99.7 -53.95Q105.2 -56.2 112.1 -56.2Q119 -56.2 124.5 -53.95Q130 -51.7 133.85 -47.75Q137.7 -43.8 139.7 -38.75Q141.7 -33.7 141.7 -28.1V-26Q141.7 -20.6 139.75 -15.6Q137.8 -10.6 134 -6.65Q130.2 -2.7 124.7 -0.4Q119.2 1.9 112.1 1.9ZM112.1 -10Q117.2 -10 120.7 -12.25Q124.2 -14.5 126 -18.35Q127.8 -22.2 127.8 -27.1Q127.8 -32.1 125.95 -35.95Q124.1 -39.8 120.55 -42.05Q117 -44.3 112.1 -44.3Q107.2 -44.3 103.65 -42.05Q100.1 -39.8 98.2 -35.95Q96.3 -32.1 96.3 -27.1Q96.3 -22.2 98.15 -18.35Q100 -14.5 103.5 -12.25Q107 -10 112.1 -10Z M170.4 1.7Q161 1.7 155.85 -4.5Q150.7 -10.7 150.7 -22.9V-54.4H164.6V-21.7Q164.6 -16.7 167.4 -13.75Q170.2 -10.8 175 -10.8Q179.8 -10.8 182.85 -13.9Q185.9 -17 185.9 -22.3V-54.4H199.8V0H188.8V-23.1H189.9Q189.9 -14.9 187.8 -9.4Q185.7 -3.9 181.5 -1.1Q177.3 1.7 171 1.7Z M213.8 0V-54.3H224.8V-31.3H224.5Q224.5 -43 229.5 -49Q234.5 -55 244.2 -55H246.2V-42.9H242.4Q235.4 -42.9 231.55 -39.15Q227.7 -35.4 227.7 -28.3V0Z M301.9 0 275.2 -34.1H264.9L296.6 -73H312.9L284.3 -38L283.9 -45L319.2 0ZM254.6 0V-73H268.8V0Z M347 1.9Q340 1.9 334.75 -0.5Q329.5 -2.9 326.05 -6.95Q322.6 -11 320.85 -16Q319.1 -21 319.1 -26.2V-28.1Q319.1 -33.5 320.85 -38.55Q322.6 -43.6 326.05 -47.55Q329.5 -51.5 334.6 -53.85Q339.7 -56.2 346.4 -56.2Q355.2 -56.2 361.15 -52.35Q367.1 -48.5 370.1 -42.25Q373.1 -36 373.1 -28.8V-23.8H325V-32.3H364.4L360.1 -28.1Q360.1 -33.3 358.6 -37Q357.1 -40.7 354.05 -42.7Q351 -44.7 346.4 -44.7Q341.8 -44.7 338.6 -42.6Q335.4 -40.5 333.75 -36.55Q332.1 -32.6 332.1 -27.1Q332.1 -22 333.7 -18.05Q335.3 -14.1 338.6 -11.85Q341.9 -9.6 347 -9.6Q352.1 -9.6 355.3 -11.65Q358.5 -13.7 359.4 -16.7H372.2Q371 -11.1 367.6 -6.9Q364.2 -2.7 358.95 -0.4Q353.7 1.9 347 1.9Z M407 1.9Q400 1.9 394.75 -0.5Q389.5 -2.9 386.05 -6.95Q382.6 -11 380.85 -16Q379.1 -21 379.1 -26.2V-28.1Q379.1 -33.5 380.85 -38.55Q382.6 -43.6 386.05 -47.55Q389.5 -51.5 394.6 -53.85Q399.7 -56.2 406.4 -56.2Q415.2 -56.2 421.15 -52.35Q427.1 -48.5 430.1 -42.25Q433.1 -36 433.1 -28.8V-23.8H385V-32.3H424.4L420.1 -28.1Q420.1 -33.3 418.6 -37Q417.1 -40.7 414.05 -42.7Q411 -44.7 406.4 -44.7Q401.8 -44.7 398.6 -42.6Q395.4 -40.5 393.75 -36.55Q392.1 -32.6 392.1 -27.1Q392.1 -22 393.7 -18.05Q395.3 -14.1 398.6 -11.85Q401.9 -9.6 407 -9.6Q412.1 -9.6 415.3 -11.65Q418.5 -13.7 419.4 -16.7H432.2Q431 -11.1 427.6 -6.9Q424.2 -2.7 418.95 -0.4Q413.7 1.9 407 1.9Z M442.7 20V-54.3H453.7V-30.9L452 -31Q452.4 -39.3 455.45 -44.9Q458.5 -50.5 463.6 -53.25Q468.7 -56 475 -56Q480.8 -56 485.45 -53.9Q490.1 -51.8 493.45 -48Q496.8 -44.2 498.6 -39.15Q500.4 -34.1 500.4 -28.3V-26.2Q500.4 -20.3 498.65 -15.25Q496.9 -10.2 493.55 -6.35Q490.2 -2.5 485.5 -0.35Q480.8 1.8 475 1.8Q468.9 1.8 463.85 -0.75Q458.8 -3.3 455.7 -8.65Q452.6 -14 452.2 -22.5L456.6 -15.8V20ZM471.5 -9.9Q476 -9.9 479.35 -12.1Q482.7 -14.3 484.6 -18.25Q486.5 -22.2 486.5 -27.2Q486.5 -32.4 484.6 -36.2Q482.7 -40 479.35 -42.15Q476 -44.3 471.5 -44.3Q467.4 -44.3 463.95 -42.5Q460.5 -40.7 458.35 -37.2Q456.2 -33.7 456.2 -28.8V-24.8Q456.2 -20.1 458.4 -16.8Q460.6 -13.5 464.1 -11.7Q467.6 -9.9 471.5 -9.9Z M510.6 0V-54.3H521.6V-31.3H521.3Q521.3 -43 526.3 -49Q531.3 -55 541 -55H543V-42.9H539.2Q532.2 -42.9 528.35 -39.15Q524.5 -35.4 524.5 -28.3V0Z" />
      </g>
    </svg>
  );
}
