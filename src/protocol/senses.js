// The fly's senses as the connectome annotates them: every typed sensory neuron type (super class "sensory" or
// "sensory_ascending"), grouped by modality (cell_class) and function (cell_sub_class), with short notes where
// the FlyWire names don't say what a type detects. Built from the neuron table at load time, so the LLM gets
// the senses that are actually in the data. Browser and Node.
import { cellTypes } from './targets.js';

const SENSORY_SUPER = new Set(['sensory', 'sensory_ascending']);

const MODALITIES = [ // display order and names
  ['olfactory', 'Smell: olfactory receptor neurons, one type per antennal-lobe glomerulus'],
  ['gustatory', 'Taste: gustatory receptor neurons'],
  ['thermosensory', 'Temperature: antennal thermosensory neurons'],
  ['hygrosensory', 'Humidity: antennal hygrosensory neurons'],
  ['mechanosensory', 'Touch, hearing, wind and gravity: mechanosensory neurons'],
  ['visual', 'Light: photoreceptors (no image: firing them is a change of overall light)'],
  ['AN', 'Body and wings: sensory neurons ascending from the nerve cord'],
];

// Olfactory glomeruli with a well-established receptor and ligand (Hallem & Carlson 2006, Couto et al. 2005,
// Silbering et al. 2011, Stensmyr et al. 2012, Dweck et al. 2013/2015, Ebrahim et al. 2015, Ronderos et al. 2014).
const GLOMERULI = {
  DA1: 'cVA, the male sex pheromone',
  DA2: 'geosmin: mould and harmful microbes (strongly avoided)',
  V: 'carbon dioxide (CO2)',
  DM1: 'ethyl acetate and other esters of fermenting fruit and vinegar',
  DM2: 'fruity esters such as ethyl hexanoate (ripe fruit)',
  DM4: 'methyl acetate and other fruity esters',
  VA2: 'diacetyl: buttery, fermenting fruit',
  DP1m: 'acids such as acetic acid (vinegar)',
  DP1l: 'acetic acid and other acids',
  DC4: 'acidity (acid vapour)',
  DC1: 'limonene and other citrus odours',
  DC2: '1-octen-3-ol (mushroom)',
  DC3: 'farnesol (courtship)',
  DL1: 'methyl salicylate (wintergreen)',
  DL3: 'cVA, the male pheromone',
  DL4: 'odours of parasitoid wasps',
  DL5: 'green-leaf odours such as E2-hexenal',
  VA1d: 'methyl palmitate and other fly odours (courtship)',
  VA1v: 'methyl laurate and other fly odours (courtship)',
  VA6: 'geranyl acetate (floral)',
  VL2a: 'phenylacetic acid and phenylacetaldehyde (food, courtship)',
  VM1: 'amines such as ammonia',
  VM2: 'ethyl butyrate (fruity)',
};

const BRISTLES = { // head bristle mechanosensory neurons (BM_*), by where the bristle sits
  Ant: 'antenna', Fr: 'forehead (frons)', FrOr: 'forehead, beside the eyes', Hau: 'proboscis (haustellum)',
  InOc: 'between the ocelli, top of the head', InOm: 'eye surface (bristles between the facets)', MaPa: 'maxillary palp',
  Oc: 'ocellar bristles, top of the head', Or: 'beside the eyes (orbital)', Taste: 'proboscis tip (taste bristles: their touch neurons)',
  Vib: 'whiskers under the eyes (vibrissae)', Vt_PoOc: 'top and back of the head', dOcci: 'back of the head, upper',
  dPoOr: 'behind the eyes, upper', vOcci_vPoOr: 'back of the head and behind the eyes, lower',
};

function noteFor(name, sub) {
  let m;
  if ((m = /^ORN_(.+)$/.exec(name))) return GLOMERULI[m[1]] || '';
  if ((m = /^BM_(.+)$/.exec(name))) return BRISTLES[m[1]] || '';
  if (/^JO/.test(name)) return "Johnston's organ, the antenna's hearing and wind sensor";
  if (/^LB/.test(name)) return 'proboscis tip (labellum)';
  if (/^PhG/.test(name)) return 'inside the mouth (pharynx), while swallowing';
  if (/tpGRN|^CB4146$/.test(name)) return 'taste pegs inside the labellum, during feeding';
  if (/^TPMN/.test(name)) return 'taste pegs, touch during feeding';
  if (/^aPhM/.test(name)) return 'inside the mouth (pharynx), touch while swallowing';
  if (/^LgAG/.test(name)) return 'legs: taste through the feet';
  if (/^(HRN|TRN)_/.test(name)) return 'antenna (arista and sacculus)';
  if (name === 'R1-6') return 'outer photoreceptors: brightness and motion';
  if (name === 'R7') return 'inner photoreceptors: ultraviolet';
  if (name === 'R8') return 'inner photoreceptors: blue and green';
  if (name === 'HBeyelet') return 'eyelet: light for the body clock';
  if (/^SA_/.test(name)) return 'wings, halteres and legs, via the nerve cord; exact sense not annotated';
  return '';
}

const cache = new WeakMap();

// [{ name, count, modality, modalityLabel, func, note }], or a lookup by lower-case name via .byName
export function sensoryCatalogue(neurons) {
  let cat = cache.get(neurons);
  if (cat) return cat;
  const d = neurons.meta.dict;
  const entries = [];
  for (const t of cellTypes(neurons)) {
    // A type's modality and function: the most common annotation among its neurons.
    const tally = new Map();
    let sensory = 0;
    for (const i of t.idx) {
      if (!SENSORY_SUPER.has(d.super_class[neurons.superClass[i]])) continue;
      sensory++;
      const k = `${d.cell_class[neurons.cellClass[i]] || ''}|${d.cell_sub_class[neurons.cellSubClass[i]] || ''}`;
      tally.set(k, (tally.get(k) || 0) + 1);
    }
    if (sensory < t.idx.length / 2) continue;
    const [cls, sub] = [...tally].sort((a, b) => b[1] - a[1])[0][0].split('|');
    const modality = cls === 'optic_lobes' ? 'visual' : cls;
    const label = MODALITIES.find(m => m[0] === modality);
    if (!label || sub === 'unknown' || (/^CB\d/.test(t.name) && !sub) || /^labial_nerve/.test(t.name)) continue; // nothing to reason with
    // Function: the annotated sub class, unless it is only an anatomical code (then the note says it all).
    const func = /^(LgAG|SA_)/.test(t.name) || !sub ? (modality === 'olfactory' ? 'odours' : '') : sub.replace(/_/g, ' ');
    entries.push({ name: t.name, count: t.idx.length, modality, modalityLabel: label[1], func, note: noteFor(t.name, sub) });
  }
  const order = new Map(MODALITIES.map((m, k) => [m[0], k]));
  const groupOf = e => e.func || e.note;
  entries.sort((a, b) => order.get(a.modality) - order.get(b.modality) || groupOf(a).localeCompare(groupOf(b)) || a.name.localeCompare(b.name, 'en', { numeric: true }));
  cat = Object.assign(entries, { byName: new Map(entries.map(e => [e.name.toLowerCase(), e])) });
  cache.set(neurons, cat);
  return cat;
}

// The types worth offering an LLM: photoreceptors are left out because in this model light-on only quiets the
// lamina (photoreceptors release histamine, which inhibits), so a "flash" reaches nothing; visual events come
// through the ready-made looming and sudden-darkness senses instead.
export const choosableSenses = cat => cat.filter(e => e.modality !== 'visual');

// A few words for labels: "geosmin", "heating", "sugar", "bristle, antenna". '' when nothing is known.
export function shortSense(e) {
  const first = s => s.split(/[:,(;]| such as | and /)[0].trim();
  if (e.modality === 'olfactory') return e.note ? first(e.note) : '';
  if (/^BM_/.test(e.name)) return e.note ? `bristle, ${first(e.note)}` : 'head bristle';
  if (/^SA_/.test(e.name)) return '';
  if (/^PhG/.test(e.name)) return 'taste in the mouth';
  if (/^LgAG/.test(e.name)) return 'taste on the legs';
  if (/^aPhM/.test(e.name)) return 'touch in the mouth';
  if (e.func === 'wind gravity') return 'wind/gravity';
  return e.func || first(e.note);
}

export const describeSense = e => [e.func !== 'odours' ? e.func : '', e.note].filter(Boolean).join(' · ');

// The catalogue as compact prompt text: one line per modality and function; a note shared by a whole line is
// written once. Each type shows [number of neurons; what it detects].
export function catalogueText(cat) {
  const groups = [];
  for (const e of cat) {
    const g = groups.at(-1);
    if (g && g.modality === e.modality && g.func === e.func && (e.func || g.items[0].note === e.note)) g.items.push(e);
    else groups.push({ modality: e.modality, label: e.modalityLabel, func: e.func, items: [e] });
  }
  const lines = [];
  let mod = '';
  for (const g of groups) {
    if (g.modality !== mod) { mod = g.modality; lines.push('', `${g.label}:`); }
    const shared = g.items.every(e => e.note === g.items[0].note) ? g.items[0].note : '';
    const items = g.items.map(e => `${e.name} [${e.count}${!shared && e.note ? `; ${e.note}` : ''}]`).join(', ');
    lines.push(`- ${[g.func, shared].filter(Boolean).join(' · ')}: ${items}`);
  }
  return lines.join('\n').trim();
}
