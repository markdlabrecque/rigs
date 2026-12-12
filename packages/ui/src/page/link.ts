export type Target = { readonly kind: 'seat'; readonly seat: string } | { readonly kind: 'mail'; readonly id: number };

/** The URL hash that points at a seat or a message to the person. */
export const hashOf = (target: Target): string =>
  target.kind === 'seat' ? `#seat=${encodeURIComponent(target.seat)}` : `#mail=${target.id}`;

/** Reverses `hashOf`. Anything else gives undefined. */
export const parseHash = (hash: string): Target | undefined => {
  if (hash.startsWith('#seat=')) {
    const raw = hash.slice('#seat='.length);
    try {
      const seat = decodeURIComponent(raw);
      return seat === '' ? undefined : { kind: 'seat', seat };
    } catch {
      return undefined;
    }
  }
  if (hash.startsWith('#mail=')) {
    const raw = hash.slice('#mail='.length);
    return /^\d+$/.test(raw) ? { kind: 'mail', id: Number(raw) } : undefined;
  }
  return undefined;
};
