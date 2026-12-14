// Model variants. Both run the same LIF engine on the same FlyWire v783 connectome.
export const MODELS = {
  stabilized: {
    label: 'Stabilized (default)',
    about: 'Shiu et al. 2024 plus three documented corrections: (1) neurotransmitter signs from the literature (FlyWire known_nt) override the predicted ones for 9,966 neurons; (2) antennal-lobe local neurons predicted serotonergic/dopaminergic are treated as GABAergic; (3) short-term depression at central synapses (U = 0.25, recovery 50 ms). This cuts the self-sustaining activity of the original model about 20-fold and keeps feeding (MN9), escape (giant fiber) and grooming intact, but most smell, temperature and humidity inputs still leave antennal-lobe local neurons firing after the input stops; the report flags that as runaway.',
    params: { U: 0.25, trec: 50 },
    signFix: true,
    sensoryDepression: false,
  },
  shiu2024: {
    label: 'Shiu et al. 2024 (original)',
    about: 'The published model exactly: leaky integrate-and-fire neurons, synapse signs from predicted neurotransmitters, no adaptation or depression. Reproduces the paper (sugar drives MN9, looming drives the giant fiber), but olfactory and thermal inputs push it into a self-sustaining, seizure-like state.',
    params: {},
    signFix: false,
    sensoryDepression: true,
  },
};
export const DEFAULT_MODEL = 'stabilized';

// neurons: the views from viewNeurons() plus meta. Returns the argument for Brain.setModel().
export function modelSetup(key, neurons) {
  const m = MODELS[key];
  if (!m) throw new Error(`unknown model ${key}`);
  let depresses = null;
  if (!m.sensoryDepression) {
    const sc = neurons.meta.dict.super_class;
    depresses = new Uint8Array(neurons.meta.n);
    for (let i = 0; i < depresses.length; i++) depresses[i] = sc[neurons.superClass[i]].startsWith('sensory') ? 0 : 1;
  }
  return { params: m.params, signFlip: m.signFix ? neurons.signFlip : null, depresses };
}
