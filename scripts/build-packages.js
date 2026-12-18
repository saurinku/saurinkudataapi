// Build the shared packages for both the monorepo and the standalone API repo.
const { execFileSync } = require('child_process');
const path = require('path');

const root = path.resolve(__dirname, '..');
const tsc = require.resolve('typescript/bin/tsc');

for (const name of ['types', 'utils', 'validation']) {
  execFileSync(process.execPath, [tsc, '-p', path.join('packages', name)], {
    cwd: root,
    stdio: 'inherit',
  });
}
