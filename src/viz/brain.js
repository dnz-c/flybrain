// 3D view: every FlyWire neuron as a point. A point glows (GCaMP green) when its neuron spikes and
// fades with a calcium-like decay; stimulated sensory inputs glow magenta.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { placeLabel } from './labels.js';

const COLORS = {
  base: new THREE.Color('#8c96a3'),
  fire: new THREE.Color('#0aac23'),
  stim: new THREE.Color('#e24d8b'),
};

const vertexShader = /* glsl */ `
  attribute float aLast;
  attribute float aKind;   // 0 neuron, 1 stimulated input, 3 hidden (no position)
  attribute float aSum;    // 0-1: how much the neuron fired over the whole run (0 = not at all)
  uniform float uTime, uDecay, uSize, uPixelRatio, uBaseAlpha, uSummary;
  uniform vec3 uBase, uFire, uStim;
  varying vec3 vColor;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    float dt = uTime - aLast;
    float glow = dt >= 0.0 ? exp(-dt / uDecay) : 0.0;
    glow = max(glow, uSummary * aSum); // after a run: everything that fired stays lit
    vec3 fire = aKind > 0.5 ? uStim : uFire;
    vColor = uBase * uBaseAlpha + fire * (glow * 1.7);
    gl_PointSize = aKind > 2.5 ? 0.0 : uSize * (1.0 + 2.2 * glow) * uPixelRatio * (1100.0 / max(1.0, -mv.z));
  }`;

const fragmentShader = /* glsl */ `
  varying vec3 vColor;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float r2 = dot(c, c);
    if (r2 > 0.25) discard;
    gl_FragColor = vec4(vColor * (1.0 - r2 * 3.2), 1.0);
  }`;


export class BrainView {
  constructor(container, neurons) {
    this.container = container;
    this.n = neurons.meta.n;
    const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.setClearColor(0x0c0d0f, 1);
    container.appendChild(renderer.domElement);
    renderer.domElement.addEventListener('webglcontextlost', () => this.onContextLost?.());
    renderer.domElement.addEventListener('webglcontextrestored', () => this.onContextRestored?.());
    this.renderer = renderer;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(40, 1, 5, 20000);
    this.controls = new OrbitControls(this.camera, renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(neurons.pos, 3));
    this.last = new Float32Array(this.n).fill(-1e9);
    this.kind = new Float32Array(this.n);
    for (let i = 0; i < this.n; i++) if (!neurons.hasPos[i]) this.kind[i] = 3;
    this.lastAttr = new THREE.BufferAttribute(this.last, 1).setUsage(THREE.DynamicDrawUsage);
    this.kindAttr = new THREE.BufferAttribute(this.kind, 1);
    this.sum = new Float32Array(this.n);
    this.sumAttr = new THREE.BufferAttribute(this.sum, 1);
    geo.setAttribute('aLast', this.lastAttr);
    geo.setAttribute('aKind', this.kindAttr);
    geo.setAttribute('aSum', this.sumAttr);
    geo.computeBoundingSphere();
    this.geo = geo;

    this.uniforms = {
      uTime: { value: 0 }, uDecay: { value: 20 }, uSize: { value: 1.6 }, uSummary: { value: 0 },
      uPixelRatio: { value: renderer.getPixelRatio() }, uBaseAlpha: { value: 0.13 },
      uBase: { value: COLORS.base }, uFire: { value: COLORS.fire }, uStim: { value: COLORS.stim },
    };
    const mat = new THREE.ShaderMaterial({
      vertexShader, fragmentShader, uniforms: this.uniforms,
      transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(geo, mat);
    this.scene.add(this.points);

    this.raycaster = new THREE.Raycaster();
    this.raycaster.params.Points.threshold = 4;
    this.labels = [];
    this.labelLayer = document.createElement('div');
    this.labelLayer.className = 'labels';
    container.appendChild(this.labelLayer);
    this.marker = this.makeMarker();

    this.radius = geo.boundingSphere.radius;
    this.view('front');
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
  }

  makeMarker() {
    const g = new THREE.RingGeometry(7, 9, 32);
    const m = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, depthTest: false });
    const mesh = new THREE.Mesh(g, m);
    mesh.visible = false;
    this.scene.add(mesh);
    return mesh;
  }

  resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = `${w}px`;
    this.renderer.domElement.style.height = `${h}px`;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // Camera presets. Coordinates: x left-right, +y dorsal, +z anterior.
  view(name) {
    const d = this.radius * 2.15;
    const presets = {
      front: [[0, 0, d], [0, 1, 0]],
      top: [[0, d, 0.001], [0, 0, -1]],
      side: [[d, 0, 0], [0, 1, 0]],
      oblique: [[d * 0.55, d * 0.45, d * 0.75], [0, 1, 0]],
    };
    const [p, up] = presets[name] || presets.front;
    this.camera.position.set(...p);
    this.camera.up.set(...up);
    this.controls.target.set(0, 0, 0);
    this.camera.lookAt(0, 0, 0);
    this.controls.update();
  }

  // Which neurons are stimulated inputs in the current run (drawn magenta).
  setStimulated(indices) {
    for (let i = 0; i < this.n; i++) if (this.kind[i] === 1) this.kind[i] = 0;
    for (const i of indices) if (this.kind[i] !== 3) this.kind[i] = 1;
    this.kindAttr.needsUpdate = true;
  }

  clearSpikes() { this.last.fill(-1e9); this.lastAttr.needsUpdate = true; }

  // Spikes of one 1 ms frame: spikes[from..to) happened at timeMs.
  markSpikes(spikes, from, to, timeMs) {
    if (to <= from) return;
    const last = this.last;
    for (let k = from; k < to; k++) last[spikes[k]] = timeMs;
    this.lastAttr.needsUpdate = true;
  }

  setTime(t, decayMs) { this.uniforms.uTime.value = t; this.uniforms.uDecay.value = decayMs; }

  // The whole run's activity, shown once the replay reaches the end: every neuron that fired is lit, from
  // dim (one spike) to full (100 Hz or more over the run), on a log scale.
  setSummary(counts, durationMs) {
    const s = this.sum, perHz = 1000 / durationMs, top = Math.log1p(100);
    for (let i = 0; i < this.n; i++) s[i] = counts[i] ? 0.35 + 0.65 * Math.min(1, Math.log1p(counts[i] * perHz) / top) : 0;
    this.sumAttr.needsUpdate = true;
  }

  // 0 = live replay only, 1 = the run summary fully shown.
  setSummaryMix(v) { this.uniforms.uSummary.value = v; }

  // Labels anchored to 3D points: [{ text, pos: [x,y,z], kind: 'stim'|'readout' }]
  setLabels(list) {
    this.labelLayer.replaceChildren();
    this.labels = list.map(l => {
      const el = document.createElement('div');
      el.className = `label ${l.kind}`;
      el.textContent = l.text;
      this.labelLayer.appendChild(el);
      return { ...l, el, v: new THREE.Vector3(...l.pos) };
    });
  }

  pick(clientX, clientY) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    // Scale the pick radius with distance so small and zoomed-in views both work.
    this.raycaster.params.Points.threshold = Math.max(1.5, this.camera.position.length() / 260);
    const hits = this.raycaster.intersectObject(this.points);
    let best = null;
    for (const h of hits) {
      if (this.kind[h.index] === 3) continue;
      // Prefer a neuron that is glowing right now; otherwise the nearest one along the ray.
      const glow = this.uniforms.uTime.value - this.last[h.index] < this.uniforms.uDecay.value * 3
        || (this.uniforms.uSummary.value > 0.5 && this.sum[h.index] > 0);
      if (!best || (glow && !best.glow)) best = { index: h.index, glow };
      if (best.glow) break;
    }
    return best ? best.index : -1;
  }

  mark(index) {
    if (index < 0) { this.marker.visible = false; return; }
    const p = this.geo.attributes.position;
    this.marker.position.set(p.getX(index), p.getY(index), p.getZ(index));
    this.marker.visible = true;
  }

  render() {
    this.controls.update();
    if (this.marker.visible) this.marker.quaternion.copy(this.camera.quaternion);
    this.renderer.render(this.scene, this.camera);
    if (this.labels.length) {
      const w = this.container.clientWidth, h = this.container.clientHeight;
      const v = new THREE.Vector3();
      const placed = []; // label boxes already on screen this frame; later labels step down to clear them
      for (const l of this.labels) {
        v.copy(l.v).project(this.camera);
        const show = l.on !== false && v.z < 1 && Math.abs(v.x) < 1.05 && Math.abs(v.y) < 1.05;
        l.el.style.display = show ? '' : 'none';
        if (!show) continue;
        if (!l.w) l.w = l.el.offsetWidth;
        const { x, y } = placeLabel(placed, ((v.x + 1) / 2) * w, ((1 - v.y) / 2) * h, l.w || 80);
        l.el.style.transform = `translate(${x}px, ${y}px)`;
      }
    }
  }
}
