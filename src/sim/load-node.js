// Node-only loader for the files in public/data (server, tests, calibrate).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { allocConnectome, decodeShard, withEdgeStarts } from './connectome.js';
import { viewNeurons } from './neurons.js';

export const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public/data');

export function loadConnectome(dir = DATA_DIR) {
  const meta = withEdgeStarts(JSON.parse(fs.readFileSync(path.join(dir, 'connectome.json'), 'utf8')));
  const conn = allocConnectome(meta);
  for (const s of meta.shards) decodeShard(conn, s, zlib.gunzipSync(fs.readFileSync(path.join(dir, s.file))));
  return { conn, meta };
}

export function loadNeurons(dir = DATA_DIR) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'neurons.json'), 'utf8'));
  const buf = zlib.gunzipSync(fs.readFileSync(path.join(dir, 'neurons.bin.gz')));
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const rootIds = zlib.gunzipSync(fs.readFileSync(path.join(dir, 'rootids.txt.gz'))).toString('utf8').split('\n');
  return { meta, ...viewNeurons(meta, ab), rootIds };
}

export function loadGroups(dir = DATA_DIR) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'groups.json'), 'utf8'));
}
