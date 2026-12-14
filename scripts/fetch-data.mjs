// Downloads the raw inputs for "npm run data" into data/raw/ (about 135 MB). Skips files already present.
//   Shiu et al. 2024 model (MIT): neuron order + signed connectivity for FlyWire v783
//   flywire_annotations (Schlegel et al. 2024): cell types, classes, positions
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const RAW = 'data/raw';
const FILES = [
  ['Completeness_783.csv', 'https://raw.githubusercontent.com/philshiu/Drosophila_brain_model/main/Completeness_783.csv'],
  ['Connectivity_783.parquet', 'https://github.com/philshiu/Drosophila_brain_model/raw/main/Connectivity_783.parquet'],
  ['neuron_annotations.tsv', 'https://github.com/flyconnectome/flywire_annotations/raw/main/supplemental_files/Supplemental_file1_neuron_annotations.tsv'],
];

fs.mkdirSync(RAW, { recursive: true });
for (const [name, url] of FILES) {
  const dest = path.join(RAW, name);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) { console.log(`have ${name}`); continue; }
  process.stdout.write(`fetching ${name} … `);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  const size = fs.statSync(tmp).size;
  // Git LFS pointer files are tiny text files; the real parquet is ~100 MB.
  if (name.endsWith('.parquet') && size < 1e6) throw new Error(`${name} looks like a Git LFS pointer (${size} bytes), not the data`);
  fs.renameSync(tmp, dest);
  console.log(`${(size / 1048576).toFixed(1)} MB`);
}
console.log('done: now run "npm run data"');
