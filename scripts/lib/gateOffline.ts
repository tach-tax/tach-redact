// Loaded before any model/runtime modules in each dedicated benchmark process.
import net from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';

export let attempts = 0;
function deny(): never {
  attempts++;
  throw new Error('Network access forbidden in the offline OCR gate');
}
process.env.ORT_DISABLE_TELEMETRY = '1';
globalThis.fetch = deny;
net.Socket.prototype.connect = deny;
dgram.createSocket = deny;
Object.assign(dns, { lookup: deny, resolve: deny });
Object.assign(dns.promises, { lookup: deny, resolve: deny });
syncBuiltinESMExports();
