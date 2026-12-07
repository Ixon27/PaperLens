const INSET = 8;
const GAP = 6;

/** Place a measured card inside its pane; cover the anchor only if neither side fits. */
export function readingPosition(
  pane: { width: number; height: number },
  anchor: { x: number; top: number; bottom: number },
  card: { width: number; height: number },
) {
  const maxLeft = Math.max(INSET, pane.width - card.width - INSET);
  const maxTop = Math.max(INSET, pane.height - card.height - INSET);
  const above = anchor.top - card.height - GAP;
  const below = anchor.bottom + GAP;
  const preferred = above >= INSET ? above : below <= maxTop ? below : anchor.top >= pane.height - anchor.bottom ? above : below;
  return {
    left: Math.min(maxLeft, Math.max(INSET, anchor.x - card.width / 2)),
    top: Math.min(maxTop, Math.max(INSET, preferred)),
  };
}
