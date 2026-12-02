import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeUiStamp } from '../src/ui-build-stamp.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stamp = writeUiStamp(join(root, 'ui', 'dist'), join(root, 'ui'), root);
console.log(`ui stamp ${stamp.sourceHash.slice(0, 12)} head ${stamp.head ?? 'unknown'}`);
