
const puppeteer = require('puppeteer');

function parseArgs() {
  const out = { duration: 15, room: 'room1' };
  const args = process.argv.slice(2);
  for (let i=0;i<args.length;i++) {
    if (args[i] === '--duration') out.duration = parseInt(args[++i],10);
    else if (args[i] === '--room') out.room = args[++i];
  }
  return out;
}

async function main() {
  const { duration, room } = parseArgs();
  console.log(`[test] Starting full pipeline test (duration=${duration}s room=${room})`);

  const launchArgs = [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--no-sandbox'
  ];
  const browser = await puppeteer.launch({ headless: 'new', args: launchArgs });
  try {
    // 1. Open viewer first so it can receive the offer.
    const viewer = await browser.newPage();
    await viewer.goto(`http://localhost:5173/viewer.html?room=${room}`, { waitUntil: 'domcontentloaded' });
    console.log('[test] Viewer page loaded');

    // 2. Open mobile page (acts as camera sender).
    const mobile = await browser.newPage();
    // Use a mobile-like UA for realism (optional).
    await mobile.setUserAgent('Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119 Mobile Safari/537.36');
    await mobile.goto(`http://localhost:5173/mobile.html?room=${room}`, { waitUntil: 'domcontentloaded' });
    console.log('[test] Mobile page loaded');

    // 3. Wait briefly for negotiation.
    await new Promise(r=>setTimeout(r, 3000));

    // 4. Sample stats element.
    const statsBefore = await viewer.$eval('#stats', el => el.textContent || '');
    console.log('[test] Initial viewer stats text:', statsBefore.trim());

    // 5. Wait test duration (allow inference if model present).
    console.log(`[test] Waiting ${duration}s for activity...`);
    await new Promise(r=>setTimeout(r, duration * 1000));

    // 6. Fetch metrics summary if available.
    const metrics = await viewer.evaluate(() => {
      try { return (window).__METRICS__ && (window).__METRICS__(); } catch { return null; }
    });
    if (!metrics) {
      console.log('[test] Metrics function not found or returned null');
    } else {
      console.log('[test] Metrics:', JSON.stringify(metrics, null, 2));
    }

    // 7. Basic assertions (soft). processed_fps may be 0 if model missing.
    if (metrics && typeof metrics.processed_fps === 'number') {
      if (metrics.processed_fps > 0) console.log('[test] SUCCESS: Inference loop appears active.');
      else console.log('[test] NOTE: processed_fps == 0 (likely missing model file /models/yolov5n.onnx).');
    }

  } finally {
    await browser.close();
  }
  console.log('[test] Done');
}

main().catch(e => { console.error('[test] Uncaught error', e); process.exit(1); });
