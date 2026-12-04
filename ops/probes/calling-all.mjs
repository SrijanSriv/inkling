import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

for (const name of ['calling-checks.mjs', 'calling-audio-checks.mjs', 'calling-media-checks.mjs', 'calling-owner-checks.mjs']) {
  execFileSync(process.execPath, ['--import', fileURLToPath(new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url)),
    fileURLToPath(new URL(name, import.meta.url))], { stdio: 'inherit', timeout: 60000 });
}
