// Per-channel Durable Object: WebSocket fan-out hub.
// D1 is the source of truth; this DO only relays published events to live sockets.

export class Channel {
  private ctx: DurableObjectState;

  constructor(ctx: DurableObjectState, _env: unknown) {
    this.ctx = ctx;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      if ((request.headers.get('Upgrade') ?? '').toLowerCase() !== 'websocket') {
        return new Response('upgrade required', { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      const headers = new Headers();
      const offered = (request.headers.get('Sec-WebSocket-Protocol') ?? '')
        .split(',')
        .map((p) => p.trim());
      if (offered.includes('muse-bus')) headers.set('Sec-WebSocket-Protocol', 'muse-bus');
      return new Response(null, { status: 101, webSocket: client, headers });
    }

    if (url.pathname === '/publish' && request.method === 'POST') {
      const payload = await request.text();
      const sockets = this.ctx.getWebSockets();
      let sent = 0;
      for (const ws of sockets) {
        try {
          ws.send(payload);
          sent++;
        } catch {
          try {
            ws.close(1011, 'send_failed');
          } catch {
            // ignore
          }
        }
      }
      return new Response(JSON.stringify({ ok: true, sent }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response('not found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      if (typeof message === 'string' && message === 'ping') ws.send('pong');
    } catch {
      // ignore
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'error');
    } catch {
      // ignore
    }
  }
}
