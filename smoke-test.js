// Automated end-to-end smoke test: spins up two real Socket.IO clients,
// checks matching, message relay, the link filter, and the report flow.
// Usage: start the server on PORT (default 3000), then `npm run smoke`.
const { io } = require('socket.io-client');
const URL = process.env.SMOKE_URL || 'http://localhost:3000';

const a = io(URL, { reconnection: false });
const b = io(URL, { reconnection: false });

let stage = 'connect';
const fail = (msg) => { console.error('SMOKE FAIL:', msg, '(stage:', stage + ')'); process.exit(1); };
setTimeout(() => fail('timed out'), 10000);

a.on('connect', () => a.emit('start', { favorites: ['Radiohead', 'Lorde'] }));
b.on('connect', () => b.emit('start', { favorites: ['radiohead'] }));

a.on('matched', ({ icebreaker, alias, seed, sharedArtists }) => {
  console.log(`A matched ${alias || '(no alias)'} (seed ${seed}). Icebreaker:`, icebreaker);
  if (!alias || seed === undefined) return fail('missing alias/seed in matched payload');
  if (!Array.isArray(sharedArtists) || !sharedArtists.some(s => s.toLowerCase() === 'radiohead'))
    return fail('missing shared favorite artist in matched payload');
  console.log('shared tastes detected:', sharedArtists.join(', '));
  stage = 'relay';
  a.emit('send-message', 'hello from A');
});

b.on('message', ({ text, self }) => {
  if (self || text !== 'hello from A') return fail('unexpected relay payload');
  console.log('B received:', JSON.stringify(text), '(self:', self + ')');
  stage = 'link-filter';
  b.emit('send-message', 'check this out https://spam.example.com');
});

b.on('message-rejected', ({ reason }) => {
  console.log('Link correctly rejected:', reason);
  stage = 'report';
  b.emit('report', { reason: 'spam' });
});

b.on('report-ack', () => {
  console.log('Report acknowledged.');
  console.log('SMOKE PASS');
  process.exit(0);
});

a.on('connect_error', (e) => fail('A connect_error: ' + e.message));
b.on('connect_error', (e) => fail('B connect_error: ' + e.message));
