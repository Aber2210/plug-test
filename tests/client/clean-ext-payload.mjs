// Shared test helper: stage a minimal, clean unpacked MV3 extension payload in os.tmpdir().
// Why: Chrome's unpacked-extension directory watcher stalls launchPersistentContext when pointed at
// the repository root containing large review/worktree directories (artifacts/, worktrees).
// Staging only the whitelisted extension payload makes launch deterministic and fast, without touching
// any product source or assertion criteria. Cleanup is best-effort and never flips test verdict.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EXT_DIRS = ['js', 'css', 'images', '_locales', 'client-core', 'shared'];

export function stageCleanExtension(repoRoot, prefix = 'moox-clean-ext-', opts = {}) {
  const root = path.resolve(repoRoot);
  const workDir = fs.mkdtempSync(path.join(opts.baseDir || os.tmpdir(), prefix));
  const extDir = path.join(workDir, 'ext');
  const profDir = path.join(workDir, 'profile');
  fs.mkdirSync(extDir, { recursive: true });
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const src = path.join(root, entry.name);
    if (entry.isFile() && (entry.name.endsWith('.html') || entry.name === 'manifest.json' || entry.name === 'service_worker.js' || entry.name === 'config.json')) {
      fs.copyFileSync(src, path.join(extDir, entry.name));
    } else if (entry.isDirectory() && EXT_DIRS.includes(entry.name)) {
      fs.cpSync(src, path.join(extDir, entry.name), { recursive: true });
    }
  }
  if (!fs.existsSync(path.join(extDir, 'manifest.json'))) {
    throw new Error('stageCleanExtension: manifest.json missing in source root ' + root);
  }
  const cleanup = () => {
    try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 500 }); }
    catch (e) { console.warn('WARN clean-ext cleanup failed (not affecting verdict): ' + (e && e.message || e)); }
  };
  return { workDir, extDir, profDir, cleanup };
}
