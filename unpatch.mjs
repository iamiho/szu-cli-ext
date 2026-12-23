import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const MODULE_FILES = ['exam.js', 'grade-detail.js', 'export_grades.py', 'gpa.js', 'credit.js'];
const BACKUP_SUFFIX = '.szu-cli-ext.bak';

function resolveSzuCliRoot(argv) {
  const targetIdx = argv.indexOf('--target');
  if (targetIdx !== -1 && argv[targetIdx + 1]) {
    return resolve(argv[targetIdx + 1]);
  }
  const res = process.platform === 'win32'
    ? spawnSync('npm.cmd root -g', { encoding: 'utf8', shell: true })
    : spawnSync('npm', ['root', '-g'], { encoding: 'utf8' });
  if (res.status !== 0 || !res.stdout?.trim()) {
    throw new Error('Failed to locate global npm root via `npm root -g`. Pass --target <path-to-szu-cli>.');
  }
  return join(res.stdout.trim(), 'szu-cli');
}

function removeMarkedBlock(text, name) {
  const startTag = `// [szu-cli-ext:start:${name}]`;
  const endTag = `// [szu-cli-ext:end:${name}]`;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^[ \\t]*${esc(startTag)}[\\s\\S]*?^[ \\t]*${esc(endTag)}(?:\\r?\\n)+`, 'gm');
  return text.replace(re, '');
}

function main() {
  const szuCliRoot = resolveSzuCliRoot(process.argv.slice(2));
  const targetModulesDir = join(szuCliRoot, 'src', 'modules');
  const mainJsPath = join(szuCliRoot, 'src', 'main.js');
  const backupPath = `${mainJsPath}${BACKUP_SUFFIX}`;

  if (existsSync(backupPath)) {
    copyFileSync(backupPath, mainJsPath);
    unlinkSync(backupPath);
    console.log(`[restore] Restored original ${mainJsPath} from backup.`);
  } else if (existsSync(mainJsPath)) {
    const content = readFileSync(mainJsPath, 'utf8');
    if (content.includes('// [szu-cli-ext:start:')) {
      console.warn('[warn] No backup file found. Removing marked blocks; reinstall szu-cli if grade command needs restoring.');
      let cleaned = content;
      cleaned = removeMarkedBlock(cleaned, 'imports');
      cleaned = removeMarkedBlock(cleaned, 'commands');
      cleaned = removeMarkedBlock(cleaned, 'parsers');
      writeFileSync(mainJsPath, cleaned, 'utf8');
    } else {
      console.log('[skip] src/main.js does not contain szu-cli-ext markers.');
    }
  }

  for (const file of MODULE_FILES) {
    const dst = join(targetModulesDir, file);
    if (existsSync(dst)) {
      unlinkSync(dst);
      console.log(`[remove] ${dst}`);
    }
  }

  console.log('[done] szu-cli-ext uninstalled.');
}

main();
