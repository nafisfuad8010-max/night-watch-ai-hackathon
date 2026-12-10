import http from 'node:http';
import { NightWatch, HttpError } from './watch.js';

const port = Number(process.env.PORT || 3000);
const watch = new NightWatch();

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { status: 'ok' });
  if (req.method !== 'POST' || req.url !== '/decide') return send(res, 404, { error: 'NOT_FOUND' });
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', chunk => { raw += chunk; if (raw.length > 1_000_000) req.destroy(); });
  req.on('end', async () => {
    let event;
    try { event = JSON.parse(raw); } catch { return send(res, 400, { error: 'MALFORMED_JSON' }); }
    try {
      const outcome = await watch.decide(event);
      send(res, outcome.status, outcome.body);
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, { error: error.code });
      console.error(error);
      send(res, 500, { error: 'INTERNAL_ERROR' });
    }
  });
});

server.listen(port, '0.0.0.0', () => console.log(`Night Watch listening on :${port}`));
