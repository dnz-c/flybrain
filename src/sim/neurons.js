// Typed-array views over neurons.bin (layout in neurons.json). Browser and Node.
export function viewNeurons(meta, ab) {
  const n = meta.n, L = meta.layout;
  return {
    pos: new Float32Array(ab, L.pos, n * 3),
    hasPos: new Uint8Array(ab, L.hasPos, n),
    superClass: new Uint8Array(ab, L.super_class, n),
    cellClass: new Uint8Array(ab, L.cell_class, n),
    cellSubClass: new Uint8Array(ab, L.cell_sub_class, n),
    nt: new Uint8Array(ab, L.top_nt, n),
    side: new Uint8Array(ab, L.side, n),
    signFlip: new Uint8Array(ab, L.sign_flip, n),
    cellType: new Uint16Array(ab, L.cell_type, n),
  };
}
