#!/usr/bin/env node
/**
 * fetch_model.js
 * Downloads YOLOv5 nano ONNX model (yolov5n.onnx) into both:
 *   - frontend/public/models/yolov5n.onnx (served to browser for WASM inference)
 *   - models/yolov5n.onnx (root) for server inference container (server/app.py expects models/)
 *
 * Usage:
 *   node scripts/fetch_model.js              # no overwrite if already present
 *   node scripts/fetch_model.js --force      # re-download
 *   node scripts/fetch_model.js --url <URL>  # custom model URL
 *   node scripts/fetch_model.js --sha256 <expected_hash>  # optional integrity check
 *
 * Safe to run multiple times; skips download when file exists unless --force.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_URL = process.env.YOLO_MODEL_URL || 'https://github.com/ultralytics/yolov5/releases/download/v7.0/yolov5n.onnx';
const FALLBACK_URLS = [
  'https://huggingface.co/ultralytics/yolov5/resolve/main/yolov5n.onnx?download=true',
  'https://raw.githubusercontent.com/ultralytics/yolov5/v7.0/models/export/yolov5n.onnx' // may 404 if removed
];

function parseArgs() {
  const args = process.argv.slice(2);
  const cfg = { force: false, url: DEFAULT_URL, sha256: null };
  for (let i=0;i<args.length;i++) {
    const a = args[i];
    if (a === '--force') cfg.force = true;
    else if (a === '--url') cfg.url = args[++i];
    else if (a === '--sha256') cfg.sha256 = args[++i].toLowerCase();
  }
  return cfg;
}

async function ensureDir(dir) { await fs.promises.mkdir(dir, { recursive: true }).catch(()=>{}); }

function download(url, dest, attempt=1) {
  return new Promise((resolve, reject) => {
    const fileTmp = dest + '.tmp';
    const file = fs.createWriteStream(fileTmp);
    let received = 0; let total = 0; let lastLog = Date.now();
    const timeoutMs = 45000; // 45s network inactivity timeout
    let inactivityTimer = setTimeout(() => {
      file.close(()=>{});
      fs.unlink(fileTmp, ()=>{});
      reject(new Error('Download timeout (no data)'));
    }, timeoutMs);
    function bumpTimer() { clearTimeout(inactivityTimer); inactivityTimer = setTimeout(()=>{
      file.close(()=>{}); fs.unlink(fileTmp, ()=>{}); reject(new Error('Download timeout (no data)'));
    }, timeoutMs); }
    const req = https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return download(res.headers.location, dest, attempt).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error('HTTP ' + res.statusCode));
      }
      total = parseInt(res.headers['content-length'] || '0', 10) || 0;
      res.on('data', chunk => {
        received += chunk.length; bumpTimer();
        if (Date.now() - lastLog > 1000) {
          lastLog = Date.now();
          const pct = total ? ((received/total)*100).toFixed(1) : '??';
          process.stdout.write(`\r[fetch-model] [attempt ${attempt}] ${pct}% ${(received/1e6).toFixed(2)}MB`);
        }
      });
      res.pipe(file);
      file.on('finish', () => file.close(() => {
        clearTimeout(inactivityTimer);
        process.stdout.write('\n');
        fs.rename(fileTmp, dest, (err) => err ? reject(err) : resolve(dest));
      }));
    });
    req.on('error', (err) => { clearTimeout(inactivityTimer); fs.unlink(fileTmp, ()=>{}); reject(err); });
  });
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

async function main() {
  const { force, url, sha256 } = parseArgs();
  const targets = [
    path.join(process.cwd(), 'frontend', 'public', 'models', 'yolov5n.onnx'),
    path.join(process.cwd(), 'models', 'yolov5n.onnx')
  ];
  console.log('[fetch-model] URL:', url);
  for (const file of targets) {
    await ensureDir(path.dirname(file));
    if (!force && fs.existsSync(file)) {
      console.log('[fetch-model] Exists, skipping:', path.relative(process.cwd(), file));
      continue;
    }
    let ok = false; let attempt = 0;
    const candidates = [url, ...FALLBACK_URLS.filter(u => u !== url)];
    for (const u of candidates) {
      attempt++;
      console.log('[fetch-model] Downloading (attempt ' + attempt + ')', u, '->', path.relative(process.cwd(), file));
      try {
        await download(u, file, attempt);
        ok = true; break;
      } catch (e) {
        console.warn('\n[fetch-model] Attempt failed:', e.message);
      }
    }
    if (!ok) {
      console.error('[fetch-model] All download attempts failed for', path.relative(process.cwd(), file));
      console.error('Manual fallback:');
      console.error('  PowerShell: Invoke-WebRequest -Uri "' + DEFAULT_URL + '" -OutFile "' + file.replace(/\\/g,'/') + '"');
      process.exitCode = 1; continue;
    }
    const hash = await hashFile(file).catch(()=>null);
    if (hash) {
      console.log('[fetch-model] sha256:', hash);
      if (sha256 && hash.toLowerCase() !== sha256) {
        console.error('[fetch-model] Hash mismatch! Expected', sha256, 'got', hash);
        process.exitCode = 2;
      }
    }
  }
  console.log('[fetch-model] Done');
}

main().catch(e => { console.error('[fetch-model] Failed:', e.message); process.exit(1); });
