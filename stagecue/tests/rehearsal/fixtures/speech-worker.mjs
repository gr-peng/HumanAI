import { createInterface } from 'node:readline';

const mode = process.argv[2] || 'normal';
const reply = (data) => process.stdout.write(JSON.stringify(data) + '\n');
if (mode === 'null-startup') {
  reply(null);
} else if (mode === 'startup-error') {
  reply({ error: 'fixture missing model' });
} else {
  reply({ type: 'ready', engine: `fixture-${process.pid}`, sampleRate: 16000 });
}
const sessions = new Set();
let chain = Promise.resolve();
createInterface({ input: process.stdin }).on('line', (line) => {
  chain = chain.then(async () => {
    const request = JSON.parse(line);
    const { id, type, sessionId } = request;
    if (type === 'audio' && mode === 'exit-audio') process.exit(7);
    if (type === 'audio' && mode === 'hang-audio') await new Promise(() => {});
    if (type === 'audio' && mode === 'slow-audio')
      await new Promise((resolve) => setTimeout(resolve, 120));
    if (type === 'start') sessions.add(sessionId);
    if (!sessions.has(sessionId)) {
      reply({ id, error: 'fixture unknown session' });
      return;
    }
    const events =
      type === 'audio'
        ? [{ resultId: `${sessionId}:0`, revision: 1, text: 'hello', state: 'partial' }]
        : type === 'finish'
          ? [{ resultId: `${sessionId}:0`, revision: 2, text: 'hello world', state: 'final' }]
          : [];
    if (type === 'finish' || type === 'cancel') sessions.delete(sessionId);
    reply({ id, sessionId, events });
  });
});
