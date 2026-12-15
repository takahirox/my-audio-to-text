import { lstatSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, isAbsolute } from 'node:path';

// Only bind or connect inside a private, user-owned directory. Never unlink a
// path on startup, even if another app instance appears to be unavailable.
function checkPath(path) {
  if (!path || !isAbsolute(path) || path.includes('\0') || Buffer.byteLength(path) > 103) {
    throw Error('Set MAT_GRAPH_SOCKET to an absolute Unix socket path of at most 103 bytes.');
  }
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077)) {
    throw Error('Use a private socket directory owned by you (mode 700).');
  }
}

const limit = 4 * 1024 * 1024;
export function serveGraphs(path, call) {
  checkPath(path);
  const server = createServer(socket => {
    let request = '', bytes = 0;
    socket.on('error', () => socket.destroy());
    socket.setTimeout(10000, () => socket.destroy());
    socket.setEncoding('utf8');
    socket.on('data', async chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > limit) return socket.destroy();
      request += chunk;
      if (!request.includes('\n')) return;
      socket.pause();
      try {
        const { name, args } = JSON.parse(request);
        const result = await call(name, args);
        socket.end(JSON.stringify({ result }) + '\n');
      } catch (error) {
        socket.end(JSON.stringify({ error: error.message }) + '\n');
      }
    });
  });
  server.maxConnections = 16;
  return server.listen(path);
}

export function requestGraph(name, args, path = process.env.MAT_GRAPH_SOCKET) {
  return new Promise((resolve, reject) => {
    const request = JSON.stringify({ name, args }) + '\n';
    if (Buffer.byteLength(request) > limit) throw Error('Graph request exceeds 4 MiB.');
    try {
      checkPath(path);
      const socket = createConnection(path);
      const unavailable = error => reject(Object.assign(Error(`Desktop app unavailable. Start it with the same MAT_GRAPH_SOCKET. ${error.message}`), { code: 'UNAVAILABLE' }));
      socket.on('error', unavailable);
      socket.setTimeout(10000, () => socket.destroy(Error('Connection timed out.')));
      socket.on('connect', () => socket.write(request));
      let response = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => { response += chunk; });
      socket.on('end', () => {
        try {
          const { result, error } = JSON.parse(response);
          if (error) reject(Error(error));
          else resolve(result);
        } catch (error) { unavailable(error); }
      });
    } catch (error) {
      reject(Object.assign(Error(`Desktop app unavailable. ${error.message}`), { code: 'UNAVAILABLE' }));
    }
  });
}
