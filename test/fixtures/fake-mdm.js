'use strict';

// Stands in for Mister Download Manager's command line in test/downloader.test.js: the same
// arguments, the same JSON lines, a plain download through the proxy it is given.
// First argument: how it behaves (ok, broken, stuck, elsewhere, env).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const [mode, ...args] = process.argv.slice(2);
const after = (name) => args[args.indexOf(name) + 1];
const url = after('get');
const out = after('-o');
const proxy = new URL(after('--proxy'));
const say = (event) => console.log(JSON.stringify(event));

if (mode === 'broken') {
  say({ error: 'something went wrong' });
  process.exit(1);
}
const login = Buffer.from(`${proxy.username}:${process.env.MDM_PROXY_PASSWORD}`).toString('base64');
http
  .get(
    {
      host: proxy.hostname,
      port: proxy.port,
      path: url,
      headers: {
        host: new URL(url).host,
        'proxy-authorization': `Basic ${login}`,
        'user-agent': after('--user-agent'),
      },
    },
    (res) => {
      if (res.statusCode !== 200) {
        say({ error: `HTTP ${res.statusCode}` });
        process.exit(1);
      }
      const size = Number(res.headers['content-length']) || null;
      let downloaded = 0;
      const file = mode === 'elsewhere' ? path.join(path.dirname(out), '..', 'elsewhere.bin') : out;
      const to = fs.createWriteStream(file);
      res.on('data', (chunk) => {
        downloaded += chunk.length;
        say({ event: 'progress', downloaded, size, speed: 0, connections: 1, segments: [] });
        if (mode === 'stuck') {
          res.pause();
          setInterval(() => say({ event: 'progress', downloaded, size, speed: 0 }), 50);
        } else {
          to.write(chunk);
        }
      });
      res.on('end', () =>
        to.end(() => {
          if (mode === 'env') fs.writeFileSync(out, JSON.stringify(process.env));
          say({ event: 'done', path: file, size: downloaded, seconds: 0 });
        })
      );
    }
  )
  .on('error', (err) => {
    say({ error: err.message });
    process.exit(1);
  });
