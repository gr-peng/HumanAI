import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const storageRoot = path.join(appRoot, '.local-media');
export const rehearsalSpeechPath = path.join(appRoot, 'rehearsal', 'asr', 'service.py');
export const processorPaths = Object.freeze({
  repair: path.join(appRoot, 'recording', 'processors', 'repair.py'),
  cloud: path.join(appRoot, 'recording', 'processors', 'cloud.py'),
  speech: path.join(appRoot, 'recording', 'processors', 'speech.py'),
});
