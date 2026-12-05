import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageDeployAssets } from '@iris/release-tools/assetRetention';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
const stageDir = path.join(root, '.work', 'deploy-dist');
const historyDir = path.join(root, '.work', 'deploy-asset-history');

const staged = stageDeployAssets({ distDir, stageDir, historyDir, maxGenerations: 4 });
console.log(
  `Staged ${staged.currentCount} current and ${staged.retainedCount} previous hashed assets (${staged.generationCount} generation${staged.generationCount === 1 ? '' : 's'} kept)`,
);

try {
  execFileSync('pnpm', ['exec', 'wrangler', 'deploy', '--assets', stageDir, ...process.argv.slice(2)], {
    cwd: root,
    stdio: 'inherit',
  });
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}
