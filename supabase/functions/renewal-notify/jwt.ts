// Self-contained app-JWT verification for the mc-crud function.
// HS256, pinned issuer/audience/expiry. No secret is logged.
export const APP_ISSUER = 'blackstack-crm';
export const APP_AUDIENCE = 'blackstack-crm-desktop';

function b64urlDecode(input: string): Uint8Array {
  const pad = input.length % 4 === 0 ? '' : '='.repeat(4 - (input.length % 4));
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlDecodeString(input: string): string {
  return new TextDecoder().decode(b64urlDecode(input));
}

export async function verifyAppJwt(jwt: string, secret: string): Promise<any | null> {
  try {
    const parts = String(jwt || '').split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    let header: any;
    try { header = JSON.parse(b64urlDecodeString(h)); } catch { return null; }
    if (!header || header.alg !== 'HS256') return null;
    let payload: any;
    try { payload = JSON.parse(b64urlDecodeString(p)); } catch { return null; }
    if (!payload || typeof payload.exp !== 'number') return null;
    if (payload.exp <= Math.floor(Date.now() / 1000)) return null;
    if (payload.iss !== APP_ISSUER) return null;
    const audOk = payload.aud === APP_AUDIENCE
      || (Array.isArray(payload.aud) && payload.aud.includes(APP_AUDIENCE));
    if (!audOk) return null;
    let sig: Uint8Array;
    try { sig = b64urlDecode(s); } catch { return null; }
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const ok = await crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(`${h}.${p}`));
    if (!ok) return null;
    return payload;
  } catch {
    return null;
  }
}