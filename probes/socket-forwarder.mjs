import { connect } from 'node:net';
import { isAbsolute } from 'node:path';

const path = process.argv[2];
if (process.argv.length !== 3 || !path || !isAbsolute(path)) {
  console.error('Expected one absolute private socket path');
  process.exitCode = 1;
} else {
  const socket = connect(path);
  socket.on('connect', () => { process.stdin.pipe(socket); socket.pipe(process.stdout); });
  socket.on('error', () => { process.exitCode = 1; });
  socket.on('close', () => { process.stdin.unpipe(socket); process.stdin.pause(); });
  process.once('SIGTERM', () => socket.destroy());
  process.once('SIGINT', () => socket.destroy());
}
