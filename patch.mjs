import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SOURCE_MODULES_DIR = join(__dirname, 'src', 'modules');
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

function buildBlocks(eol) {
  const importBlock = [
    '// [szu-cli-ext:start:imports]',
    "import { getExamList, getExamStatus } from './modules/exam.js';",
    "import { exportGradeReport, getGradeDetail } from './modules/grade-detail.js';",
    "import { getGpaOverview } from './modules/gpa.js';",
    "import { getCreditProgress } from './modules/credit.js';",
    '// [szu-cli-ext:end:imports]'
  ].join(eol);

  const gradeBranchOrig = [
    "  if (domain === 'grade' && (action === 'status' || action === 'list')) {",
    '    try {',
    '      const options = parseGradeOptions(argv.slice(2));',
    "      const data = action === 'status'",
    '        ? await getGradeStatus(options)',
    '        : await getGradeList(options);',
    '      writeJson(successEnvelope(data, {',
    '        command: `grade ${action}`,',
    "        gateway: 'direct',",
    '        sourceUrl: data.sourceUrl',
    '      }));',
    '    } catch (error) {',
    '      handleKnownError(error, `grade ${action}`);',
    '    }',
    '    return;',
    '  }'
  ].join(eol);

  const commandsBlock = [
    '  // [szu-cli-ext:start:commands]',
    "  if (domain === 'grade' && ['status', 'list', 'detail', 'export'].includes(action)) {",
    '    try {',
    '      const options = parseGradeOptions(argv.slice(2));',
    "      const data = action === 'status'",
    '        ? await getGradeStatus(options)',
    "        : action === 'list'",
    '          ? await getGradeList(options)',
    "          : action === 'detail'",
    '            ? await getGradeDetail(options)',
    '            : await exportGradeReport(options);',
    '      writeJson(successEnvelope(data, {',
    '        command: `grade ${action}`,',
    "        gateway: 'direct',",
    '        sourceUrl: data.sourceUrl',
    '      }));',
    '    } catch (error) {',
    '      handleKnownError(error, `grade ${action}`);',
    '    }',
    '    return;',
    '  }',
    '',
    "  if (domain === 'exam' && (action === 'status' || action === 'list')) {",
    '    try {',
    '      const options = parseExamOptions(argv.slice(2));',
    "      const data = action === 'status'",
    '        ? await getExamStatus(options)',
    '        : await getExamList(options);',
    '      writeJson(successEnvelope(data, {',
    '        command: `exam ${action}`,',
    "        gateway: 'direct',",
    '        sourceUrl: data.sourceUrl',
    '      }));',
    '    } catch (error) {',
    '      handleKnownError(error, `exam ${action}`);',
    '    }',
    '    return;',
    '  }',
    '',
    "  if (domain === 'gpa' && (!action || action === 'summary' || action.startsWith('--'))) {",
    '    try {',
    "      const sliceStart = !action || action.startsWith('--') ? 1 : 2;",
    '      const options = parseGpaOptions(argv.slice(sliceStart));',
    '      const data = await getGpaOverview(options);',
    '      writeJson(successEnvelope(data, {',
    "        command: 'gpa summary',",
    "        gateway: 'direct',",
    '        sourceUrl: data.sourceUrl',
    '      }));',
    '    } catch (error) {',
    "      handleKnownError(error, 'gpa summary');",
    '    }',
    '    return;',
    '  }',
    '',
    "  if (domain === 'credit' && (!action || action === 'summary' || action.startsWith('--'))) {",
    '    try {',
    "      const sliceStart = !action || action.startsWith('--') ? 1 : 2;",
    '      const options = parseCreditOptions(argv.slice(sliceStart));',
    '      const data = await getCreditProgress(options);',
    '      writeJson(successEnvelope(data, {',
    "        command: 'credit summary',",
    "        gateway: 'direct',",
    '        sourceUrl: data.sourceUrl',
    '      }));',
    '    } catch (error) {',
    "      handleKnownError(error, 'credit summary');",
    '    }',
    '    return;',
    '  }',
    '  // [szu-cli-ext:end:commands]'
  ].join(eol);

  const gradeParserOrig = [
    'function parseGradeOptions(argv) {',
    '  const options = {',
    '    headless: true,',
    '    url: null,',
    '    term: null',
    '  };',
    '',
    '  for (let i = 0; i < argv.length; i += 1) {',
    '    const arg = argv[i];',
    "    if (arg === '--json') {",
    '      continue;',
    '    }',
    "    if (arg === '--url') {",
    '      options.url = requireValue(argv, i, arg);',
    '      i += 1;',
    '      continue;',
    '    }',
    "    if (arg === '--term') {",
    '      options.term = requireValue(argv, i, arg);',
    '      i += 1;',
    '      continue;',
    '    }',
    "    if (arg === '--headed') {",
    '      options.headless = false;',
    '      continue;',
    '    }',
    '    throw new Error(`Unknown option: ${arg}`);',
    '  }',
    '',
    '  return options;',
    '}'
  ].join(eol);

  const parsersBlock = [
    '// [szu-cli-ext:start:parsers]',
    'function parseGradeOptions(argv) {',
    '  const options = {',
    '    headless: true,',
    '    url: null,',
    '    term: null,',
    '    out: null,',
    '    csv: null,',
    '    txt: null,',
    '    mergeTxt: null',
    '  };',
    '',
    '  for (let i = 0; i < argv.length; i += 1) {',
    '    const arg = argv[i];',
    "    if (arg === '--json') {",
    '      continue;',
    '    }',
    "    if (arg === '--url') {",
    '      options.url = requireValue(argv, i, arg);',
    '      i += 1;',
    '      continue;',
    '    }',
    "    if (arg === '--term') {",
    '      options.term = requireValue(argv, i, arg);',
    '      i += 1;',
    '      continue;',
    '    }',
    "    if (arg === '--out') {",
    '      options.out = requireValue(argv, i, arg);',
    '      i += 1;',
    '      continue;',
    '    }',
    "    if (arg === '--csv') {",
    '      options.csv = requireValue(argv, i, arg);',
    '      i += 1;',
    '      continue;',
    '    }',
    "    if (arg === '--txt') {",
    '      options.txt = requireValue(argv, i, arg);',
    '      i += 1;',
    '      continue;',
    '    }',
    "    if (arg === '--merge-txt') {",
    '      options.mergeTxt = requireValue(argv, i, arg);',
    '      i += 1;',
    '      continue;',
    '    }',
    "    if (arg === '--headed') {",
    '      options.headless = false;',
    '      continue;',
    '    }',
    '    throw new Error(`Unknown option: ${arg}`);',
    '  }',
    '',
    '  return options;',
    '}',
    '',
    'function parseExamOptions(argv) {',
    '  const options = { headless: true, term: null };',
    '  for (let i = 0; i < argv.length; i += 1) {',
    '    const arg = argv[i];',
    "    if (arg === '--json') continue;",
    "    if (arg === '--term') { options.term = requireValue(argv, i, arg); i += 1; continue; }",
    "    if (arg === '--headed') { options.headless = false; continue; }",
    '    throw new Error(`Unknown option: ${arg}`);',
    '  }',
    '  return options;',
    '}',
    '',
    'function parseGpaOptions(argv) {',
    '  const options = { headless: true, term: null };',
    '  for (let i = 0; i < argv.length; i += 1) {',
    '    const arg = argv[i];',
    "    if (arg === '--json') continue;",
    "    if (arg === '--term') { options.term = requireValue(argv, i, arg); i += 1; continue; }",
    "    if (arg === '--headed') { options.headless = false; continue; }",
    '    throw new Error(`Unknown option: ${arg}`);',
    '  }',
    '  return options;',
    '}',
    '',
    'function parseCreditOptions(argv) {',
    '  const options = { headless: true, includeCurrent: true, timeoutSeconds: 180 };',
    '  for (let i = 0; i < argv.length; i += 1) {',
    '    const arg = argv[i];',
    "    if (arg === '--json') continue;",
    "    if (arg === '--no-current') { options.includeCurrent = false; continue; }",
    "    if (arg === '--timeout') { options.timeoutSeconds = Number(requireValue(argv, i, arg)); i += 1; continue; }",
    "    if (arg === '--headed') { options.headless = false; continue; }",
    '    throw new Error(`Unknown option: ${arg}`);',
    '  }',
    '  return options;',
    '}',
    '// [szu-cli-ext:end:parsers]'
  ].join(eol);

  return { importBlock, gradeBranchOrig, commandsBlock, gradeParserOrig, parsersBlock };
}

function main() {
  const szuCliRoot = resolveSzuCliRoot(process.argv.slice(2));
  const targetModulesDir = join(szuCliRoot, 'src', 'modules');
  const mainJsPath = join(szuCliRoot, 'src', 'main.js');
  const backupPath = `${mainJsPath}${BACKUP_SUFFIX}`;

  if (!existsSync(mainJsPath)) {
    throw new Error(`szu-cli entry not found: ${mainJsPath}. Install szu-cli first or pass --target <path>.`);
  }

  mkdirSync(targetModulesDir, { recursive: true });
  for (const file of MODULE_FILES) {
    const src = join(SOURCE_MODULES_DIR, file);
    const dst = join(targetModulesDir, file);
    if (!existsSync(src)) {
      throw new Error(`Missing extension module: ${src}`);
    }
    copyFileSync(src, dst);
    console.log(`[sync] ${file} -> ${dst}`);
  }

  const original = readFileSync(mainJsPath, 'utf8');
  if (!existsSync(backupPath) && !original.includes('// [szu-cli-ext:start:')) {
    copyFileSync(mainJsPath, backupPath);
    console.log(`[backup] ${backupPath}`);
  }

  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let content = original;
  content = removeMarkedBlock(content, 'imports');
  content = removeMarkedBlock(content, 'commands');
  content = removeMarkedBlock(content, 'parsers');

  const { importBlock, gradeBranchOrig, commandsBlock, gradeParserOrig, parsersBlock } = buildBlocks(eol);

  const importAnchor = "import { getGradeList, getGradeStatus } from './modules/grade.js';";
  if (!content.includes(importAnchor)) {
    throw new Error('Could not find grade import anchor in szu-cli src/main.js.');
  }
  content = content.replace(importAnchor, `${importAnchor}${eol}${importBlock}${eol}`);

  if (content.includes(gradeBranchOrig)) {
    content = content.replace(gradeBranchOrig, commandsBlock);
  } else {
    const growthAnchor = "  if (domain === 'growth' && (action === 'status' || action === 'summary' || action === 'list')) {";
    if (!content.includes(growthAnchor)) {
      throw new Error('Could not find grade/growth command anchor in szu-cli src/main.js.');
    }
    content = content.replace(growthAnchor, `${commandsBlock}${eol}${eol}${growthAnchor}`);
  }

  if (content.includes(gradeParserOrig)) {
    content = content.replace(gradeParserOrig, parsersBlock);
  } else {
    const growthParserAnchor = 'function parseGrowthOptions(argv) {';
    if (!content.includes(growthParserAnchor)) {
      throw new Error('Could not find parseGradeOptions/parseGrowthOptions anchor in szu-cli src/main.js.');
    }
    content = content.replace(growthParserAnchor, `${parsersBlock}${eol}${eol}${growthParserAnchor}`);
  }

  if (content === original) {
    console.log('[skip] src/main.js already up to date.');
  } else {
    writeFileSync(mainJsPath, content, 'utf8');
    console.log(`[patch] Updated ${mainJsPath}`);
  }
  console.log('[done] szu-cli-ext installed successfully.');
}

main();
