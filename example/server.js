// Demo: `COPYIEST_REPO=you/repo COPYIEST_GITHUB_TOKEN=... node example/server.js`, then open http://localhost:3000/?copyiest
// Edits search this repo's source, so point COPYIEST_REPO at a repo that contains example/index.html (e.g. a fork of copyiest).
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { copyiest } from '../src/index.js';

const mw = copyiest({
  repo: process.env.COPYIEST_REPO,
  token: process.env.COPYIEST_GITHUB_TOKEN,
  include: ['example/'],
  authorize: (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress), // demo only: localhost may edit
});

createServer((req, res) =>
  mw(req, res, () => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(readFileSync(new URL('./index.html', import.meta.url)));
  }),
).listen(3000, () => console.log('http://localhost:3000/?copyiest'));
