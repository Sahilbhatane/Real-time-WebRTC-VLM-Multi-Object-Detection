// qr.ts - Generate a QR code on the viewer page pointing to the mobile capture URL.
// Gracefully falls back to Google Charts if local qrcode library fails.

async function loadLib() {
  try {
    const mod: any = await import('qrcode');
    if (mod?.toDataURL) return mod;          // CJS style
    if (mod?.default?.toDataURL) return mod.default; // ESM default
    return mod;
  } catch (e) {
    console.warn('[qr] failed to import qrcode lib', e);
    return null;
  }
}

export async function renderMobileQr(containerId = 'qr') {
  const el = document.getElementById(containerId);
  if (!el) return;
  const params = new URLSearchParams(location.search);
  const room = params.get('room') || 'room1';
  // Allow explicit public host override (e.g., ngrok domain) so QR points to a reachable HTTPS URL.
  const overrideHost = (import.meta as any).env?.VITE_MOBILE_HOST || (import.meta as any).env?.VITE_PUBLIC_HOST;
  let origin = location.origin;
  if (overrideHost) {
    try {
      const loc = new URL(location.href);
      // Preserve protocol (likely https if tunneled) unless host string already contains protocol.
      if (/^https?:\/\//i.test(overrideHost)) origin = overrideHost.replace(/\/$/, '');
      else origin = `${loc.protocol}//${overrideHost.replace(/\/$/, '')}`;
    } catch {}
  }
  const mobileUrl = `${origin}/mobile.html?room=${encodeURIComponent(room)}`;
  el.innerHTML = '<span style="opacity:.7;font-size:12px">Generating QR...</span>';
  const lib = await loadLib();
  if (lib && lib.toDataURL) {
    try {
      const dataUrl = await lib.toDataURL(mobileUrl, { width: 200, margin: 1 });
      el.innerHTML = `<div style="text-align:center"><img alt="Mobile join QR" src="${dataUrl}" style="background:#fff;padding:4px;border-radius:4px"/><div style="margin-top:4px;font:12px system-ui, sans-serif;opacity:.8">Scan on phone<br/>Room: ${room}</div></div>`;
      return;
    } catch (e) {
      console.error('[qr] generation failed, using fallback', e);
    }
  }
  const fallback = 'https://chart.googleapis.com/chart?cht=qr&chs=200x200&chl=' + encodeURIComponent(mobileUrl);
  el.innerHTML = `<div style="text-align:center"><img alt="QR code (fallback)" src="${fallback}"/><div style="margin-top:4px;font:12px system-ui, sans-serif;opacity:.8">Room: ${room}</div></div>`;
}

if (typeof window !== 'undefined') {
  if (document.getElementById('qr')) {
    setTimeout(() => renderMobileQr(), 0);
  }
}
