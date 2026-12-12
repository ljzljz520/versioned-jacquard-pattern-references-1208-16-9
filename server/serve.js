'use strict';

// Minimal static HTTP server for the read-pattern window.
//
//   node server/serve.js [port]
//
// Serves /public.  The browser loads /bundle.js (built by scripts/build-browser.js),
// which embeds the same parser and book source as the Node tests: one engine,
// two hosts.

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'public');
const PORT = Number(process.argv[2] || process.env.PORT || 8080);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.band': 'application/octet-stream',
  '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  // Serve corpus files read-only from /corpus/.
  let file;
  if (urlPath.startsWith('/corpus/')) {
    file = path.join(__dirname, '..', 'corpus', urlPath.slice('/corpus/'.length));
    if (!file.startsWith(path.join(__dirname, '..', 'corpus'))) {
      res.writeHead(403); res.end('forbidden'); return;
    }
  } else {
    file = path.join(ROOT, urlPath);
    if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    const ext = path.extname(file);
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'no-store',
    });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`read-pattern window: http://localhost:${PORT}/`);
});
