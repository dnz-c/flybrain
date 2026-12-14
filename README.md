# FlyBrain

**A whole fruit-fly brain that answers through any LLM.** It is a spiking simulation of the complete adult *Drosophila* connectome (FlyWire v783: 138,639 neurons, 54.5 million synapses), with every neuron's firing shown live in 3D.

![FlyBrain: a looming shadow lights up the visual inputs (magenta) and the escape circuit (green)](docs/screenshot.png)

A fly brain can't read text, so FlyBrain doesn't pretend it does. Each question goes through three steps:

1. **Encode.** An LLM of your choice gets the fly's senses as the connectome annotates them: every sensory neuron type (about 190: taste neurons by quality, smell neurons by olfactory glomerulus, heat, cold, humidity, hearing, wind, head bristles), plus 13 ready-made senses such as sugar or a looming shadow. It works out which of them would fire, and how strongly, if the message really happened to the fly: a fermenting banana fires several fruity-ester and vinegar glomeruli, a warm breath fires CO₂, heat and humidity neurons. For "What's the capital of France?" it picks nothing.
2. **Simulate.** The whole connectome runs as a leaky integrate-and-fire network (Shiu et al., *Nature* 2024), right in your browser. You watch the spikes spread.
3. **Decode.** A report is measured from the spikes: feeding, escape, grooming and walking drives, reward and punishment dopamine, octopamine arousal, and a mood word chosen by a fixed rule. The LLM writes the fly's reply from that report only.

The neurons are simulated. The words come from the LLM. The page says so.

---

## Run it

You need **Node.js 20.19+ or 22.12+** and a desktop browser with WebGL (Chrome, Edge, Firefox or Safari).

```bash
git clone https://github.com/dnz-c/flybrain.git
cd flybrain
npm install
npm run dev
```

Open **http://127.0.0.1:5173**. The connectome (about 35 MB, already built and included in `public/data/`) downloads and decodes in a few seconds. Then:

- **Stimulate by hand** (no LLM needed): pick a preset such as *Sugar*, *Looming shadow* or *Wind on antennae*, or set the channel sliders yourself, and press **Run**.
- **Activate any neurons directly**: in the same tab, search any of the 8,845 FlyWire cell types (e.g. `DNp01`, the giant fiber; `PAM08`, reward dopamine neurons; `MDN`, the moonwalker neurons), set a rate and press **Run**. Or click any neuron in the brain and press **Activate this neuron** or **Activate all …** for its whole cell type.
- **Ask the fly**: click **Connect an LLM** in the header, choose a provider, paste a key (or point it at a local model) and type something to the fly.

### In the page

| Do this | To |
|---|---|
| Drag / scroll | orbit and zoom the brain |
| Front · Top · Side · 3/4 | jump to a camera preset |
| Click a neuron | see its cell type, class, transmitter, spike count and FlyWire root id (with a link to Codex), and activate it or its cell type |
| Play bar and speed (0.05×–1×) | replay a run slowly, or scrub through it |
| Brain model (header) | switch between the stabilized model, the stabilized model with adaptation, and the original Shiu et al. 2024 model |

**Senses and direct activation.** The ready-made senses and the sensory neuron types drive the fly's own sensory neurons, as the world would. Direct activation is different: it switches on any other neurons you pick with Poisson input, skipping the senses, like the optogenetic activation experiments in Shiu et al. The report and the replay mark these inputs as *direct*. "Ask the fly" only ever uses senses (the LLM may choose any sensory neuron type, but nothing deeper), because the LLM stands in for the world, not for an experimenter: if it could fire the reward neurons itself, the brain would no longer be the one answering.

While a run replays, a neuron glows briefly each time it spikes, and the meters show "feelings" and behaviour drives over the last 50 ms. When the replay reaches the end, the view switches to the run summary. Every neuron that fired during the run stays lit, brighter the more it fired, and the meters show the whole run. Scrub back or press play to return to the replay. The raster shows every spike of the stimulated inputs and the readout neurons.

## Connect an LLM

Any of these works. The page calls the provider straight from your browser:

| Provider | Setup |
|---|---|
| **Anthropic (Claude)** | Paste an API key. Defaults to `claude-opus-5-5` with effort `low`; Anthropic's server-side refusal fallback is on for the newest models. |
| **OpenAI**, **OpenRouter**, **Groq**, **Together**, **DeepSeek**, **Mistral** | Paste an API key, press **List models**, pick one. |
| **Google Gemini** | Paste an API key, press **List models**, pick one. |
| **Ollama** (local) | Start Ollama with `OLLAMA_ORIGINS=http://127.0.0.1:5173`, or tick *Route calls through the local FlyBrain server*. Pick a model you've pulled. |
| **LM Studio**, **llama.cpp**, **vLLM**, any OpenAI-compatible server | Set the base URL (e.g. `http://localhost:1234/v1`). Enable CORS, or route via the local server. |

Your key stays in memory unless you tick **Remember**, which stores it in this browser's localStorage. It is sent only to the endpoint you chose, or to your local FlyBrain server if you route calls through it.

## Let any agent drive the brain (MCP and REST)

The local server serves the built page, runs the brain in a worker thread, and exposes it to agents:

```bash
npm run build
npm run serve
```

Then open **http://127.0.0.1:8787**. Runs that agents start replay live in that page; the header shows a green **Live** badge.

**MCP** (Streamable HTTP) at `http://127.0.0.1:8787/mcp`:

```bash
# Claude Code
claude mcp add --transport http flybrain http://127.0.0.1:8787/mcp
```

```json
// Cursor and other MCP clients
{ "mcpServers": { "flybrain": { "url": "http://127.0.0.1:8787/mcp" } } }
```

| Tool | What it does |
|---|---|
| `list_sensory_channels` | the 13 ready-made senses, every sensory neuron type (with what it detects), the readout groups, and the three model versions |
| `stimulate_fly` | runs a stimulus program and returns the measured brain report. Each stimulus targets a sense (`channel`), a whole FlyWire cell type (`cell_type`) or individual neurons (`root_ids`, as strings) |
| `silence_neurons` | in-silico lesions, as in Shiu et al.: zero the outputs of cell types or groups for later runs |
| `find_neurons` | searches the FlyWire annotations (e.g. `DNp01`, `PAM`, `Kenyon`) |
| `fly_voice` (prompt) | the rules for answering "as the fly" from a report |

**REST**:

```bash
curl -X POST http://127.0.0.1:8787/api/stimulate -H "content-type: application/json" \
  -d '{"stimuli":[{"channel":"sugar","rate_hz":150,"duration_ms":400}],"seed":7}'

# switch on the giant fiber pair directly instead
curl -X POST http://127.0.0.1:8787/api/stimulate -H "content-type: application/json" \
  -d '{"stimuli":[{"cell_type":"DNp01","rate_hz":150,"duration_ms":300}]}'
```

| Endpoint | Returns |
|---|---|
| `GET /api/health` | status, neuron and synapse counts |
| `GET /api/channels` | channels, readouts, models, limits |
| `POST /api/stimulate` | `{stimuli, duration_ms?, seed?, model?}` → run id and brain report. A stimulus is `{channel \| cell_type \| root_ids, rate_hz?, onset_ms?, duration_ms?}` |
| `GET /api/runs/:id` | a stored run's report |
| `GET /api/runs/:id/spikes` | its spikes (binary: `FBR1` header, frame offsets, neuron indices) |
| `GET /api/neurons?q=DNp01` | neuron search |
| `POST /api/silence` | `{cell_types?, groups?, clear?}`, the same as the MCP tool |

The server listens on 127.0.0.1 only. It refuses requests whose `Host` or `Origin` isn't local, which guards against DNS rebinding. While it runs, `npm run dev` forwards `/api`, `/mcp` and `/live` to it, so you can develop the page against it.

## Other commands

| Command | What it does |
|---|---|
| `npm test` | engine, model and protocol tests (about 30 s; includes a benchmark) |
| `npm run build` | static site in `dist/`. Any static host can serve it (each data file is under 25 MiB, e.g. for Cloudflare Pages); without the local server, LLM providers must allow browser CORS. |
| `npm run fetch-data` | downloads the raw data (~135 MB) into `data/raw/` |
| `npm run data` | rebuilds `public/data/` from `data/raw/` |
| `npm run calibrate` | re-measures the reference firing rates that scale the meters |

To rebuild the data from scratch, run `npm run fetch-data && npm run data && npm run calibrate`.

## Troubleshooting

- **Stuck on "Loading the connectome"**: check the browser console. The page needs `public/data/`. If you cloned without it, run the rebuild commands above.
- **"Could not reach http://localhost:11434…"**: Ollama is blocking the page (CORS). Set `OLLAMA_ORIGINS` or use *Route calls through the local FlyBrain server* (needs `npm run serve`).
- **`npm run serve` says the page hasn't been built**: run `npm run build` first.
- **Port in use**: `PORT=8788 npm run serve`. For the dev server, `npx vite --port 5174`.
- **The page freezes during a run**: wait about 10 seconds, then reload the same tab. A freeze report appears in the bottom left. It shows which step the run reached, whether the page's code and the browser's painting were still running, and how far the simulation got. Click Copy and attach it to an issue.
- **A run says "Runaway activity"**: that's the original model being unstable for smells and temperature (see below). Switch to the stabilized or adaptive model in the header.

## How the model works

- **Connectome.** FlyWire v783: the 138,639 proofread neurons and signed synapse counts used by Shiu et al. The sign comes from each neuron's predicted transmitter. Cell types, classes and positions come from the FlyWire annotations.
- **Neurons.** Shiu et al.'s parameters:
  - rest and reset −52 mV, threshold −45 mV
  - τm = 20 ms, τsyn = 5 ms
  - refractory 2.2 ms, synaptic delay 1.8 ms
  - 0.275 mV per synapse, dt = 0.1 ms

  Integration is exact, in an event-driven engine. `test/engine.test.mjs` checks it against a plain step-by-step reference.
- **Model versions** (pick one in the header, or pass `model` over REST/MCP):
  - **Shiu et al. 2024 (original):** the published model. Sugar drives the proboscis motor neuron MN9, and a looming shadow drives the giant fiber. Olfactory and thermal inputs, however, tip it into self-sustaining, seizure-like activity.
  - **Stabilized (default):** three documented corrections:
    - literature transmitters (FlyWire `known_nt`) override the predicted sign for 9,949 neurons
    - antennal-lobe local neurons with no literature transmitter follow FlyWire's own predicted transmitter where the published sign disagrees; serotonergic or dopaminergic ones are treated as GABAergic (52 neurons)
    - central synapses have short-term depression (U = 0.25, recovery 50 ms)

    Feeding, escape and grooming stay intact, and heat, cold and most smells settle after the input stops. It is not perfect: 12 of the 194 sensory neuron types (including the vinegar, fruity-ester and CO₂ senses) still leave a loop of antennal-lobe local neurons firing, and the report flags those runs as runaway.
  - **Stabilized + adaptation (`adaptive`):** the stabilized model plus spike-frequency adaptation in central neurons. Each spike adds 2 mV of adaptation, decaying with a 100 ms time constant, so a neuron that keeps firing slows down. Sensory neurons don't adapt, so an input fires at the rate asked for. 2 mV was the weakest setting that stopped the runaway for every risky input tested: 5 of 194 sensory types still trip the check, and their activity dies out within 300 ms. Reflexes stay intact at lower firing rates. One cost: adaptation also slows the inhibitory neurons that carry bitter's veto on feeding, so bitter added to sugar cuts MN9 by about 80% instead of 90-95%. Adaptation on the original model would need about 16 mV, which silences feeding, so the adaptive model builds on the stabilized one.

  `test/sim.test.mjs` checks the reflexes the wiring supports in every model: sugar drives feeding, a looming shadow drives escape, wind drives antennal grooming, bitter does not drive feeding, and sugar spoiled by bitter or acid stops it. The feed drive follows MN9 alone: bitter silences the proboscis-extension motor neurons but barely changes the pharyngeal pump motor neurons, which are reported separately. In the stabilized and adaptive models, heat and cold make the fly turn away (DNb05). A fly jumping off a hot surface is a body reflex: heat sensors on the body reach the giant fiber through ascending neurons from the nerve cord (Jones et al. 2025). FlyWire doesn't identify those neurons, so the model can't reproduce the jump. Heat at the antenna reaches the giant fiber about 5,000 times more weakly than a looming shadow does.
- **Inputs.** Every input is a Poisson spike train (default 150 Hz, at most 300 Hz) into a set of neurons: a sense's sensory neurons, every neuron of a cell type, or up to 100 listed neurons. At most 8 inputs per run, and runs last up to 2 s.
- **Runaway detection.** If more than 3,000 spikes/s continue 100 ms after all input has stopped, the report flags it and the mood is "overwhelmed".
- **Feelings** are activity in identified neurons, scaled by reference runs:

  | Feeling | Neurons |
  |---|---|
  | Appetite | MN9, the proboscis motor neuron |
  | Alarm | giant fiber, escape and moonwalker descending neurons, and DNb05 (turning away from heat or cold) |
  | Irritation | antennal-grooming descending neurons |
  | Reward | PAM dopamine neurons |
  | Punishment | PPL1 dopamine neurons |
  | Arousal | octopamine neurons, plus brain-wide activity |

  They are functional readouts, not evidence of experience.

## Project layout

```
index.html, src/main.js   the page
src/sim/        LIF engine, model presets, run streaming, browser worker
src/protocol/   stimulus validation, brain report, encode/decode prompts
src/llm/        provider adapters (Anthropic SDK, OpenAI-compatible, Gemini)
src/viz/        three.js brain, spike raster, replay
src/ui/         meters, LLM settings
server/         local HTTP + MCP + WebSocket server
scripts/        fetch-data, build-data, calibrate, channel and readout definitions
public/data/    built connectome (generated by npm run data)
test/           node:test suites
```

## Data and citations

The code is MIT-licensed (see `LICENSE`). The data in `public/data/` are **derived from FlyWire** and are not covered by that licence. They are built from:

- the FlyWire v783 connectivity and neuron list published with Shiu et al.'s model, [philshiu/Drosophila_brain_model](https://github.com/philshiu/Drosophila_brain_model) (MIT)
- the FlyWire annotations, [flyconnectome/flywire_annotations](https://github.com/flyconnectome/flywire_annotations) (v3.2.0)

FlyWire data are shared for non-commercial use; check the terms at [flywire.ai](https://flywire.ai) before any commercial use. If you use this work, please cite:

- Dorkenwald et al. (2024). Neuronal wiring diagram of an adult brain. *Nature*.
- Schlegel et al. (2024). Whole-brain annotation and multi-connectome cell typing of *Drosophila*. *Nature*.
- Shiu et al. (2024). A *Drosophila* computational brain model reveals sensorimotor processing. *Nature*.
- Matsliah et al. (2024). Neuronal parts list and wiring diagram for a visual system. *Nature*.
- Berg et al. (2026). Sexual dimorphism in the complete *Drosophila* male central nervous system connectome. *Cell*.
- Tastekin et al. (2026). The complete gustatory connectome of adult *Drosophila* reveals how taste guides feeding, foraging, and social behavior. *Cell*.

Readouts and reflex checks also draw on:

- Jouandet et al. (2023). Rapid threat assessment in the *Drosophila* thermosensory system. *Nature Communications*. (DNb05 downstream of temperature sensing)
- Yang et al. (2024). Fine-grained descending control of steering in walking *Drosophila*. *Cell*. (DNb05 activity and turning)
- Jones et al. (2025). Ascending nociceptive pathways drive rapid escape and sustained avoidance in adult *Drosophila*. *bioRxiv* 10.1101/2025.10.28.684868. (the body-heat escape route)
