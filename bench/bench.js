#!/usr/bin/env node
/* Benchmark script: launches headless Chromium, loads viewer, collects metrics.
 * Usage: node bench/bench.js --url http://localhost:5173/viewer.html --duration 30
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

function parseArgs() {
  const args = process.argv.slice(2);
  const out = { url: null, duration: 30 };
  for (let i=0;i<args.length;i++) {
    if (args[i] === '--url') out.url = args[++i];
    else if (args[i] === '--duration') out.duration = parseInt(args[++i],10);
  }
  if (!out.url) {
    console.error('Missing --url');
    process.exit(1);
  }
  return out;
}

async function waitForMetrics(page) {
  const start = Date.now();
  while (Date.now() - start < 5000) {
    const has = await page.evaluate(() => typeof window.__METRICS__ === 'function');
    if (has) return '__METRICS__';
    const alt = await page.evaluate(() => typeof (window).getMetrics === 'function');
    if (alt) return 'getMetrics';
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('Metrics function not found on page');
}

async function main() {
  const { url, duration } = parseArgs();
  console.log(`[bench] Launching browser to ${url}`);
  let browser;
  try {
    browser = await puppeteer.launch({ headless: 'new', args: ['--use-fake-ui-for-media-stream'] });
  } catch (e) {
    console.error('[bench] Failed to launch Chromium', e);
    process.exit(2);
  }
  const page = await browser.newPage();

  // Detect reachability
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 });
    if (!resp || !resp.ok()) {
      console.error('[bench] Page load failed status=' + (resp && resp.status()));
      await browser.close();
      process.exit(3);
    }
  } catch (e) {
    console.error('[bench] Unable to reach URL (is dev server running?)', e.message);
    await browser.close();
    process.exit(4);
  }

  let metricFunc;
  try { metricFunc = await waitForMetrics(page); } catch (e) {
    console.error('[bench] ' + e.message);
    await browser.close();
    process.exit(5);
  }
  console.log('[bench] Metrics function detected:', metricFunc);

  console.log(`[bench] Sampling for ${duration}s...`);
  await new Promise(r => setTimeout(r, duration * 1000));

  const metrics = await page.evaluate((fnName) => {
    try { return (window)[fnName](); } catch { return null; }
  }, metricFunc);

  if (!metrics) {
    console.error('[bench] Metrics fetch failed');
    await browser.close();
    process.exit(6);
  }

  const outPath = path.join(process.cwd(), 'metrics.json');
  fs.writeFileSync(outPath, JSON.stringify(metrics, null, 2));
  console.log('[bench] Metrics written to', outPath);
  console.log('\n' + JSON.stringify(metrics, null, 2));

  await browser.close();
}

main().catch(e => { console.error('[bench] Uncaught error', e); process.exit(10); });
