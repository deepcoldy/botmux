const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const { syncBuiltinESMExports } = require('node:module');
let installed = false;
function install(root, output) {
  if (installed) return;
  installed = true;
  const ports = path.join(output, 'network-ports.jsonl');
  const denied = path.join(output, 'network-denials.jsonl');
  const local = host => host === '127.0.0.1' || host === '::1' || host === 'localhost';
  const unix = socket => {
    try { return fs.realpathSync(path.dirname(socket)).startsWith(fs.realpathSync(root) + path.sep); }
    catch { return false; }
  };
  function reject(kind) {
    fs.appendFileSync(denied, JSON.stringify({ pid: process.pid, kind }) + '\n', { mode: 0o600 });
    throw Object.assign(new Error('busy-input fixture network boundary: ' + kind), { code: 'BM16_NETWORK_DENIED' });
  }
  function allowed(host, port) {
    if (!local(host)) return false;
    try { return fs.readFileSync(ports, 'utf8').trim().split('\n').some(line => JSON.parse(line).port === Number(port)); }
    catch { return false; }
  }
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const value = Array.isArray(args[0]) ? args[0][0] : args[0];
    const opts = typeof value === 'object' ? value : typeof value === 'string' && !/^\d+$/.test(value)
      ? { path: value } : { port: value, host: typeof args[1] === 'string' ? args[1] : 'localhost' };
    if (opts.path ? !unix(opts.path) : !allowed(opts.host || 'localhost', opts.port)) reject('socket_connect');
    return connect.apply(this, args);
  };
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    const value = args[0];
    const opts = typeof value === 'object' ? value : typeof value === 'string' && !/^\d+$/.test(value)
      ? { path: value } : { port: value, host: args[1] };
    if (opts.path ? !unix(opts.path) : (!local(opts.host) || Number(opts.port) !== 0)) reject('server_listen');
    this.once('listening', () => {
      const address = this.address();
      if (address && typeof address === 'object') fs.appendFileSync(ports, JSON.stringify({ port: address.port, pid: process.pid }) + '\n', { mode: 0o600 });
    });
    return listen.apply(this, args);
  };
  tls.connect = () => reject('tls_connect');
  const fetch = globalThis.fetch;
  globalThis.fetch = (input, options) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.protocol !== 'http:' || !allowed(url.hostname, url.port || 80)) reject('fetch');
    return fetch(input, options);
  };
  syncBuiltinESMExports();
}
module.exports = { install };
