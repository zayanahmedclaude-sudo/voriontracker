// The Shiftora "S" mark on its Night tile (brand kit 01 Logos / shiftora-mark.svg).
export function Mark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <path d="M28 9.5A11.5 11.5 0 0 0 28 32.5H36A11.5 11.5 0 0 1 36 55.5H24" fill="none" stroke="var(--logo-stroke)"
        strokeWidth="9.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="44" cy="9.5" r="5.8" fill="var(--logo-dot)" />
    </svg>
  );
}

export function LogoTile({ large = false }: { large?: boolean }) {
  return <span className={`logo${large ? ' lg' : ''}`}><Mark size={large ? 34 : 22} /></span>;
}
