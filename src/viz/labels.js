// Placing the 3D view's floating labels so they don't cover each other.
export const LABEL_H = 19; // px between stacked labels (a label is ~18 px tall)

// Places a label of width w at (x, y), stepping it down below any label already placed this frame that it
// overlaps. Positions are whole pixels, so a label moved below another never still overlaps it, and every step
// moves strictly down past one label, so this always ends. (Fractional positions could loop forever: in floating
// point, (y + 19) - y can come out as 18.999999999999996.)
export function placeLabel(placed, x, y, w) {
  x = Math.round(x);
  y = Math.round(y);
  for (let moved = true, pass = 0; moved && pass <= placed.length; pass++) {
    moved = false;
    for (const p of placed) {
      if (x < p.x + p.w && p.x < x + w && y > p.y - LABEL_H && y < p.y + LABEL_H) { y = p.y + LABEL_H; moved = true; }
    }
  }
  placed.push({ x, y, w });
  return { x, y };
}
