'use strict';
/* One-shot HTTP probe used by the console's connectivity tester. */
const http = require('http');

const target = process.argv[2];
if (!target) { console.error('usage: node /mesh/task.js <url>'); process.exit(2); }

const started = Date.now();
const req = http.get(target, (res) => {
  let body = '';
  res.on('data', (c) => { body += c; if (body.length > 24000) res.destroy(); });
  res.on('end', () => {
    console.log('> GET ' + target);
    console.log('< HTTP ' + res.statusCode + ' ' + (res.statusMessage || '') + '  ' + (Date.now() - started) + 'ms');
    Object.keys(res.headers).forEach((k) => console.log('< ' + k + ': ' + res.headers[k]));
    console.log('');
    console.log(body.slice(0, 1800));
  });
});
req.on('error', (e) => { console.error('request failed: ' + e.message); process.exit(1); });
setTimeout(() => { console.error('request timed out after 8s'); process.exit(1); }, 8000).unref();