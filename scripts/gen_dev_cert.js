#!/usr/bin/env node
/**
 * Generates a self-signed certificate pair for local HTTPS development.
 * Output: frontend/certs/dev-key.pem, frontend/certs/dev-cert.pem
 * Usage: node scripts/gen_dev_cert.js --days 365
 */
// Rewritten with fallback to selfsigned if OpenSSL missing.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

function has(bin) {
  try { execSync((process.platform === 'win32' ? 'where ' : 'which ') + bin, { stdio: 'ignore' }); return true; } catch { return false; }
}

const certDir = path.join(process.cwd(), 'frontend', 'certs');
fs.mkdirSync(certDir, { recursive: true });
const keyPath = path.join(certDir, 'dev-key.pem');
const certPath = path.join(certDir, 'dev-cert.pem');
const daysIdx = process.argv.indexOf('--days');
const days = daysIdx !== -1 ? parseInt(process.argv[daysIdx + 1], 10) : 365;

function writeIfMissing(p, data) {
  fs.writeFileSync(p, data);
}

if (has('openssl')) {
  try {
    const subj = '/C=US/ST=Dev/L=Local/O=Realtime/OU=Dev/CN=localhost';
    const cmd = `openssl req -x509 -nodes -newkey rsa:2048 -days ${days} -keyout "${keyPath}" -out "${certPath}" -subj "${subj}"`;
    console.log('[gen-cert] Using OpenSSL');
    execSync(cmd, { stdio: 'inherit' });
    console.log('[gen-cert] Wrote', keyPath, 'and', certPath);
    process.exit(0);
  } catch (e) {
    console.warn('[gen-cert] OpenSSL generation failed, falling back to JS:', e.message);
  }
} else {
  console.warn('[gen-cert] OpenSSL not found, will try JS fallback.');
}

let selfsigned;
try { selfsigned = require('selfsigned'); } catch (e) {
  console.error('[gen-cert] selfsigned package not installed. Install with: npm i -D selfsigned');
  process.exit(1);
}
try {
  const attrs = [{ name: 'commonName', value: 'localhost' }];
  const pems = selfsigned.generate(attrs, { days, keySize: 2048, algorithm: 'sha256' });
  writeIfMissing(keyPath, pems.private);
  writeIfMissing(certPath, pems.cert);
  console.log('[gen-cert] Generated JS self-signed cert (selfsigned)');
  console.log('Set DEV_HTTPS=1 and run: npm run dev:https');
} catch (e) {
  console.error('[gen-cert] JS fallback failed:', e.message);
  process.exit(1);
}
