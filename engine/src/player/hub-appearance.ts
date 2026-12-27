import { createHash } from 'crypto';
import { PlayerSkinHashSchema, PlayerSkinHash } from '@box/schema/player/player-schema';

const hub = process.env.FEATHER_HUB_URL || 'https://fe.createbetter.fun';
const slots = Object.keys(PlayerSkinHashSchema.identity);
const hashes = new Map<string, string>();
const cache = new Map<string, Buffer>();
const pending = new Map<string, Promise<Buffer>>();
let bytes = 0;

function endpoint(raw: string) {
  const url = new URL(raw);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname) && hub.startsWith('http://');
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error('Invalid Hub endpoint');
  return url.href.replace(/\/+$/, '');
}

async function download(url: string, hash: string) {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(6000) });
  if (!res.ok || !res.body) throw Error('Missing Hub model');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw Error('Oversized Hub model');
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  if (!size || createHash('sha256').update(data).digest('base64url') !== hash)
    throw Error('Invalid Hub model');
  while (bytes + size > 64 * 1024 * 1024) {
    const oldest = cache.keys().next().value!;
    bytes -= cache.get(oldest)!.length;
    cache.delete(oldest);
  }
  bytes += size;
  cache.set(hash, data);
  return data;
}

// Only Hub-selected parts are eligible for a cache refill. Browser paths never supply a URL.
export function hubPart(hash: string) {
  const url = hashes.get(hash);
  if (!url) return;
  const hit = cache.get(hash);
  if (hit) return Promise.resolve(hit);
  let task = pending.get(hash);
  if (!task) {
    task = download(url, hash).finally(() => pending.delete(hash));
    pending.set(hash, task);
  }
  return task;
}

export async function hubAppearance(ticket: string) {
  if (!/^[\w-]{43}\.\d{13}\.[\w-]{43}$/.test(ticket)) throw Error('Invalid appearance ticket');
  const res = await fetch(endpoint(hub) + '/api/oauth/appearance', {
    headers: { Authorization: 'Bearer ' + ticket },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw Error('Appearance unavailable');
  return resolveOutfit((await res.json()) as HubProfile);
}

export function hubOrigin() {
  return new URL(endpoint(hub)).origin;
}

export type HubProfile = {
  sub: string;
  name: string;
  avatar_hash: string | null;
  wearing_skins: PlayerSkinHash | null;
  endpoints: { skin: string; avatar: string };
};

export async function resolveOutfit(profile: HubProfile) {
  if (!profile.sub || typeof profile.sub !== 'string') throw Error('Missing Hub subject');
  const avatar =
    profile.avatar_hash && /^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(profile.avatar_hash)
      ? endpoint(profile.endpoints.avatar) + '/' + profile.avatar_hash
      : '';
  const parts = profile.wearing_skins;
  const user = { sub: profile.sub, name: profile.name, avatar };
  if (!parts) return { ...user, parts: null };
  const base = endpoint(profile.endpoints.skin);
  if (
    Object.keys(parts).length !== slots.length ||
    slots.some((key) => typeof parts[key] !== 'string' || !/^[\w-]{43}$/.test(parts[key]))
  )
    throw Error('Invalid Hub skin');
  const keys = [...new Set<string>(Object.values(parts))];
  for (const hash of keys) hashes.set(hash, base + '/' + hash);
  // Avoid replicating a partly loaded outfit. Play caches a missing part until reconnect.
  try {
    await Promise.all(keys.map(hubPart));
    return { ...user, parts };
  } catch {
    return { ...user, parts: null };
  }
}
