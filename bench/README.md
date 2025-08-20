# Benchmark Harness

Automates loading the viewer page, waiting for metrics, and collecting a metrics JSON snapshot.

## Prereqs
- Signaling server + frontend running (video + detections active)
- `puppeteer` installed (added to root devDependencies)

## Run
```bash
npm run bench
```
Or directly:
```bash
node bench/bench.js --url http://localhost:5173/viewer.html --duration 30
```
Wrapper script:
```bash
bash bench/run_bench.sh --duration 45 --url http://localhost:5173/viewer.html --mode wasm
```

## Output
Produces `metrics.json` at repo root matching README contract.

## Error Handling
- If URL unreachable: exits with code 4.
- Missing metrics function: code 5.

Adjust duration or URL as needed for server inference mode.
