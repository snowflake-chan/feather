import { createPublicKey, randomBytes, verify, KeyObject } from 'crypto';
import { hubOrigin, HubProfile } from '../player/hub-appearance';

type Join = HubProfile & { iss: string; aud: string; exp: number; iat: number; jti: string };
function parse(part: string) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

// Each engine worker owns one instance. Restarting it also invalidates all outstanding tickets.
export class HubAdmission {
  readonly audience = randomBytes(32).toString('base64url');
  private used = new Map<string, number>();
  private keys = new Map<string, KeyObject>();
  private refresh?: Promise<void>;
  private expires = 0;
  private retryAfter = 0;

  private async loadKeys() {
    this.retryAfter = Date.now() + 5000;
    const response = await fetch(hubOrigin() + '/api/oauth/jwks', {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    if (!response.ok) throw Error('Hub keys unavailable');
    const { keys } = (await response.json()) as { keys: Record<string, string>[] };
    const next = new Map<string, KeyObject>();
    for (const key of keys) {
      if (
        key.alg === 'EdDSA' &&
        key.kty === 'OKP' &&
        key.crv === 'Ed25519' &&
        key.use === 'sig' &&
        key.kid === key.x
      )
        next.set(
          key.kid,
          createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key.x } }),
        );
    }
    if (!next.size) throw Error('No Hub verification key');
    this.keys = next;
    this.expires = Date.now() + 300000;
  }

  async consume(token: string): Promise<Join> {
    if (!token || token.length > 8192 || !/^[\w-]+\.[\w-]+\.[\w-]{86}$/.test(token))
      throw Error('Bad ticket');
    const [header, payload, signature] = token.split('.');
    const { kid, typ, alg } = parse(header);
    if (typ !== 'feather-join+jwt' || alg !== 'EdDSA' || typeof kid !== 'string')
      throw Error('Bad header');
    if (!this.keys.has(kid) || Date.now() >= this.expires) {
      if (!this.refresh && Date.now() >= this.retryAfter)
        this.refresh = this.loadKeys().finally(() => {
          this.refresh = undefined;
        });
      await this.refresh;
    }
    const key = this.keys.get(kid);
    if (
      !key ||
      Date.now() >= this.expires ||
      !verify(null, Buffer.from(header + '.' + payload), key, Buffer.from(signature, 'base64url'))
    )
      throw Error('Invalid signature');
    const claims: Join = parse(payload);
    const now = Math.floor(Date.now() / 1000);
    if (
      claims.iss !== hubOrigin() ||
      claims.aud !== this.audience ||
      !Number.isSafeInteger(claims.iat) ||
      !Number.isSafeInteger(claims.exp) ||
      claims.iat > now + 5 ||
      claims.exp <= now ||
      claims.exp <= claims.iat ||
      claims.exp - claims.iat > 45 ||
      typeof claims.sub !== 'string' ||
      !/^[-\w]{1,100}$/.test(claims.sub) ||
      typeof claims.name !== 'string' ||
      !claims.name ||
      typeof claims.jti !== 'string' ||
      !claims.jti
    )
      throw Error('Invalid claims');
    // No await between the replay check and consumption.
    for (const [id, exp] of this.used) if (exp <= now) this.used.delete(id);
    if (this.used.has(claims.jti)) throw Error('Used ticket');
    this.used.set(claims.jti, claims.exp);
    return claims;
  }
}
