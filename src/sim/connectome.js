// Decodes the flybrain-csr-v1 shards written by scripts/build-data.mjs.
// Shard: for each neuron: varint(outdeg); outdeg x varint(delta target); outdeg x varint(zigzag weight).

export function allocConnectome(meta) {
  return {
    n: meta.n,
    m: meta.m,
    offsets: new Uint32Array(meta.n + 1),
    targets: new Uint32Array(meta.m),
    weights: new Int16Array(meta.m), // signed synapse count (sign from predicted neurotransmitter)
  };
}

// Decode one (already gunzipped) shard into the shared arrays.
export function decodeShard(conn, shard, bytes) {
  const { offsets, targets, weights } = conn;
  let p = 0;
  const vu = () => {
    let v = 0, s = 0, b;
    do { b = bytes[p++]; v += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80);
    return v;
  };
  let e = edgeStartOf(conn, shard);
  for (let i = shard.neuronStart; i < shard.neuronEnd; i++) {
    const d = vu();
    offsets[i] = e;
    let prev = 0;
    for (let j = 0; j < d; j++) { prev += vu(); targets[e + j] = prev; }
    for (let j = 0; j < d; j++) { const z = vu(); weights[e + j] = z & 1 ? -(z + 1) / 2 : z / 2; }
    e += d;
  }
  if (shard.neuronEnd === conn.n) offsets[conn.n] = e;
  if (p !== bytes.length) throw new Error(`shard ${shard.file}: ${bytes.length - p} trailing bytes`);
}

// Shards are laid out in order, so a shard's first edge is the sum of the edges before it.
function edgeStartOf(conn, shard) {
  if (shard.edgeStart !== undefined) return shard.edgeStart;
  throw new Error('shard.edgeStart missing: call withEdgeStarts(meta) first');
}

export function withEdgeStarts(meta) {
  let e = 0;
  for (const s of meta.shards) { s.edgeStart = e; e += s.edges; }
  if (e !== meta.m) throw new Error(`shards hold ${e} edges, expected ${meta.m}`);
  return meta;
}
