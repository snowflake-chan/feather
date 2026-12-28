import { createHash, randomUUID } from 'crypto';
import type { GameServer } from '../index';
import type { HttpRoutes } from '../createServer';
import { bodyParse } from '@box/utils/backend';
import { hubOrigin } from '../player/hub-appearance';

type Sender = {
  sid: string;
  pass?: string;
  created: number;
  sent: Map<string, Promise<Result>>;
};
type Result = { error: string } | { text: string; id: string };

// Private to one engine worker. Only the session response carries the key.
export function instanceChat(game: GameServer, routes: HttpRoutes, online: boolean) {
  const keys = new Map<string, Sender>();
  const player = (sender: Sender) =>
    game.state.serverPlayers.find((p) => p.sessionId === sender.sid);

  async function send(sender: Sender, id: string, text: string): Promise<Result> {
    const current = player(sender);
    if (!current) return { error: '请先进入游戏' };
    if (online) {
      // Retry a lost acknowledgement with the same server-generated ID.
      const body = JSON.stringify({ id, text });
      let accepted = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(hubOrigin() + '/api/oauth/chat/map', {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(4000),
            headers: { 'X-Chat-Pass': sender.pass! },
            body,
          });
          const result = await response.json();
          if (result.error) return { error: result.error };
          if (
            response.ok &&
            result.id === id &&
            result.text === text &&
            'hub:' + result.sub === current.userId
          ) {
            accepted = true;
            break;
          }
        } catch {}
      }
      if (!accepted) return { error: '未收到平台确认' };
    }
    if (player(sender) !== current || current.sessionId !== sender.sid)
      return { error: '玩家已离开' };
    game.chat.broadcast({ senderId: current.id, message: text, pushEvent: true });
    return { id, text };
  }

  routes['/api/chat'] = async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    const sender = keys.get(String(req.headers['x-chat-key']));
    if (req.method !== 'POST' || !sender || !player(sender)) {
      res.writeHead(403);
      res.end(JSON.stringify({ error: '请先进入游戏' }));
      return;
    }
    const data: Record<string, unknown> = (await bodyParse(req, 2048).catch(() => null)) ?? {};
    if (data.list === true) {
      res.end(
        JSON.stringify({
          players: game.state.replica.players.map((p) => ({
            id: p.id,
            name: p.name,
            avatar: game.state.serverPlayers.find((s) => s.id === p.id)?.avatar,
          })),
        }),
      );
      return;
    }
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    const key = data.id;
    if (
      !text ||
      text.length > 200 ||
      /[\r\n]/.test(text) ||
      typeof key !== 'string' ||
      !/^[\w-]{16,64}$/.test(key)
    ) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: '请输入 1–200 字单行消息' }));
      return;
    }
    let pending = sender.sent.get(key);
    if (!pending) {
      if (sender.sent.size >= 128) {
        res.writeHead(429);
        res.end(JSON.stringify({ error: '发言太快' }));
        return;
      }
      pending = send(sender, randomUUID(), text);
      sender.sent.set(key, pending);
      setTimeout(() => sender.sent.delete(key), 120000).unref();
    }
    const result = await pending;
    if ('error' in result) res.writeHead(403);
    res.end(JSON.stringify(result));
  };
  return (sid: string, token?: string) => {
    for (const [key, s] of keys)
      if (Date.now() - s.created > 120000 && !player(s)) keys.delete(key);
    const key = randomUUID();
    keys.set(key, {
      sid,
      created: Date.now(),
      sent: new Map(),
      pass: online && token ? createHash('sha256').update(token).digest('base64url') : undefined,
    });
    return key;
  };
}
