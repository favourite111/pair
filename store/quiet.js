// Keeps the log readable. Require this first in index.js.
//
// 1. libsignal prints its own internal chatter straight to console (e.g. "Bad MAC" when a stray
//    message from the phone can't be decrypted after the temporary session is done). It is harmless
//    and never about our pairing, so it is dropped unless BAILEYS_LOG is set.
// 2. Baileys sometimes fires a background send that fails with "Connection Closed" after we close
//    the temporary socket on purpose. Unhandled, that prints a stack trace and can crash the process
//    (killing other pairings in progress). Swallow that one case, report anything else in one line.
const { BAILEYS_LOG } = require('../config');

const NOISE = [
    /^Failed to decrypt message with any known session/,
    /^Session error:/,
    /^Closing session/, /^Opening session/, /^Removing old closed session/,
    /^Closing open session in favor of incoming prekey bundle/,
    /^Decrypted message with closed session/,
    /^Session already (closed|open)/,
    /^Migrating session to/,
];

if (!BAILEYS_LOG) {
    for (const level of ['error', 'warn', 'info']) {
        const original = console[level].bind(console);
        console[level] = (...args) => {
            if (typeof args[0] === 'string' && NOISE.some((re) => re.test(args[0]))) return;
            original(...args);
        };
    }
}

const isClosedSocket = (e) =>
    e && (e.output?.statusCode === 428 || e.output?.statusCode === 408 || /Connection (Closed|Terminated)/.test(e.message || ''));

process.on('unhandledRejection', (e) => {
    if (isClosedSocket(e)) return;                       // expected after we close the socket ourselves
    console.log(`⚠️ unhandled: ${e && e.message ? e.message : e}`);
});
process.on('uncaughtException', (e) => {
    if (isClosedSocket(e)) return;
    console.log(`⚠️ uncaught: ${e && e.stack ? e.stack.split('\n').slice(0, 2).join(' ') : e}`);
});

module.exports = { NOISE };
