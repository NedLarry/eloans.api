// Development loop: tsc in watch mode, and node restarting whenever the compiled output changes.
import { spawn } from 'node:child_process';

const run = (cmd, args) => spawn(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });

const build = run('npx', ['tsc', '-p', 'tsconfig.build.json', '--watch', '--preserveWatchOutput']);
run('node', ['scripts/copy-assets.mjs']);

// Give the first compile a head start so node does not boot against an empty dist.
setTimeout(() => {
  const app = run('node', ['--env-file-if-exists=.env', '--watch-path=dist', 'dist/main.js']);
  const stop = () => { build.kill(); app.kill(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}, 6000);
