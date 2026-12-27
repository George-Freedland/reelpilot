// Server-sent events: each signed-in browser tab keeps one stream open and the
// server pushes small "something changed" messages to the user that owns the data.
const streams = new Map(); // userId -> Set<res>

export function subscribe(userId, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');
  if (!streams.has(userId)) streams.set(userId, new Set());
  streams.get(userId).add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  res.on('close', () => {
    clearInterval(ping);
    streams.get(userId)?.delete(res);
  });
}

export function emit(userId, type, payload = {}) {
  const set = streams.get(userId);
  if (!set) return;
  const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) res.write(frame);
}
