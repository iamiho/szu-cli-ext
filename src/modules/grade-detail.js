import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyAuthPage } from './auth-detector.js';
import { assertBrowserAvailable } from './browser.js';
import { getLaunchOptions } from './browser-options.js';
import { getProfilePath } from './paths.js';

const EHALL_HOME_URL = 'https://ehall.szu.edu.cn/new/index.html';
const CJCX_ENTRY_URL = 'https://ehall.szu.edu.cn/jwapp/sys/cjcx/*default/index.do?EMAP_LANG=zh&THEME=cherry#/cjcx';
const XSCJCX_API_URL = 'https://ehall.szu.edu.cn/jwapp/sys/cjcx/modules/cjcx/xscjcx.do';
const EXPORT_SCRIPT = fileURLToPath(new URL('./export_grades.py', import.meta.url));

export async function getGradeDetail(options = {}) {
  const rawRows = await fetchAllGradeRows({ ...options, includeSplit: true });
  return buildGradeDetailPayload(rawRows, options);
}

export async function loadGradeDetailInPage(page, options = {}) {
  const rawRows = await fetchGradeRowsInPage(page);
  return buildGradeDetailPayload(rawRows, options);
}

function buildGradeDetailPayload(rawRows, options = {}) {
  let items = rawRows
    .map(normalizeDetailRow)
    .sort((a, b) => {
      const termCmp = String(a.termId ?? '').localeCompare(String(b.termId ?? ''));
      if (termCmp !== 0) {
        return termCmp;
      }
      return String(a.courseCode ?? '').localeCompare(String(b.courseCode ?? ''));
    });

  if (options.term) {
    items = items.filter((item) => item.termId === options.term);
  }

  const validItems = items.filter((item) => item.valid !== false);
  const overall = summarizeBucket(validItems, { key: options.term ?? 'all', label: options.term ?? '全部有效课程' });
  const years = summarizeGroups(validItems, (item) => item.academicYear ?? '未知学年');
  const terms = summarizeGroups(validItems, (item) => item.termId ?? '未知学期', (item) => item.termName ?? item.termId ?? '未知学期');

  return {
    filterTerm: options.term ?? null,
    overall,
    years,
    terms,
    items,
    sourceUrl: XSCJCX_API_URL
  };
}

export async function exportGradeReport(options = {}) {
  const payload = await getGradeDetail(options);
  const outputPath = resolve(options.out || process.env.SZU_CLI_GRADE_OUT || 'szu_grades.xlsx');
  const csvPath = options.csv ? resolve(options.csv) : null;
  const txtPath = options.txt ? resolve(options.txt) : null;
  const mergeTxt = options.mergeTxt ? resolve(options.mergeTxt) : null;

  if (!existsSync(EXPORT_SCRIPT)) {
    const error = new Error(`Export script not found: ${EXPORT_SCRIPT}`);
    error.code = 'BACKEND_UNAVAILABLE';
    throw error;
  }

  const runtime = resolvePythonRuntime();
  const args = [...runtime.prefixArgs, EXPORT_SCRIPT, '--out', outputPath];
  if (csvPath) {
    args.push('--csv', csvPath);
  }
  if (txtPath) {
    args.push('--txt', txtPath);
  }
  if (mergeTxt) {
    args.push('--merge-txt', mergeTxt);
  }

  const result = spawnSync(runtime.cmd, args, {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8'
    }
  });

  if (result.error) {
    const error = new Error(`Failed to execute export_grades.py: ${result.error.message}`);
    error.code = 'UNKNOWN_ERROR';
    throw error;
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    const error = new Error(`export_grades.py exited with code ${result.status}: ${detail}`);
    error.code = 'UNKNOWN_ERROR';
    throw error;
  }

  let exported = {};
  try {
    exported = JSON.parse(result.stdout.trim());
  } catch {
    exported = { raw: result.stdout.trim() };
  }

  return {
    outputPath,
    outputDir: dirname(outputPath),
    csvPath,
    txtPath,
    mergeTxt,
    mergedSplitCount: exported.mergedSplitCount ?? 0,
    liveSplitCount: exported.liveSplitCount ?? 0,
    legacySplitCount: exported.legacySplitCount ?? 0,
    sheets: exported.sheets ?? [],
    filterTerm: payload.filterTerm,
    overall: payload.overall,
    years: payload.years,
    terms: payload.terms,
    sourceUrl: payload.sourceUrl
  };
}

async function fetchAllGradeRows(options = {}) {
  const profilePath = getProfilePath();
  if (!existsSync(profilePath)) {
    const error = new Error('Browser profile does not exist.');
    error.code = 'LOGIN_REQUIRED';
    error.hint = 'Run `szu-cli auth login --url https://ehall.szu.edu.cn/new/index.html` first.';
    throw error;
  }

  assertBrowserAvailable({ persist: false });
  const { chromium } = await importPlaywright();
  const context = await chromium.launchPersistentContext(
    profilePath,
    getLaunchOptions({ headless: options.headless ?? true })
  );

  try {
    const page = context.pages()[0] ?? await context.newPage();
    await ensureEhallSession(page);
    return await fetchGradeRowsInPage(page, options);
  } finally {
    await context.close();
  }
}

async function fetchGradeRowsInPage(page, options = {}) {
  process.stderr.write('[grade] loading official grade rows...\n');
  await page.goto(CJCX_ENTRY_URL, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1000);

  const pageSize = 500;
  let pageNumber = 1;
  let totalSize = null;
  const rows = [];

  while (true) {
    const response = await page.request.post(XSCJCX_API_URL, {
      form: {
        pageSize: String(pageSize),
        pageNumber: String(pageNumber)
      },
      timeout: 20000
    });

    if (response.status() === 401 || response.status() === 403) {
      const error = new Error(`SZU grade detail API returned HTTP ${response.status()}.`);
      error.code = response.status() === 401 ? 'LOGIN_REQUIRED' : 'PERMISSION_DENIED';
      error.hint = 'Run `szu-cli auth login --url https://ehall.szu.edu.cn/new/index.html` and retry.';
      throw error;
    }
    if (!response.ok()) {
      throw pageChanged(`xscjcx.do returned HTTP ${response.status()}.`);
    }

    let json;
    try {
      json = JSON.parse(await response.text());
    } catch {
      throw pageChanged('xscjcx.do returned non-JSON content.');
    }

    const section = json?.datas?.xscjcx;
    if (String(json?.code) !== '0' || !Array.isArray(section?.rows)) {
      throw pageChanged(`Unexpected xscjcx.do response: code=${json?.code ?? 'unknown'}.`);
    }

    rows.push(...section.rows);
    totalSize = toNumber(section.totalSize) ?? rows.length;
    if (section.rows.length === 0 || rows.length >= totalSize || pageNumber >= 20) {
      break;
    }
    pageNumber += 1;
  }

  if (options.includeSplit) {
    await enrichSplitRowsInPage(page, rows);
  }

  return rows;
}

const SPLIT_QUERY_URL = XSCJCX_API_URL;
const SPLIT_QUERY_DELAY_MS = 50;

async function enrichSplitRowsInPage(page, rows) {
  const byTeachingClass = new Map(
    rows
      .filter((row) => row?.JXBID)
      .map((row) => [String(row.JXBID), row])
  );

  const totalQueries = 101 + 101 + 11;
  let completedQueries = 0;
  const reportedCourses = new Set();

  try {
    // 先拿系数，再拿分数；这样每门课最后一个分项命中时即可显示完整成绩行。
    writeProgressLog('[grade] reading score weights...');
    renderSplitProgress(completedQueries, totalQueries);
    for (let coefficient = 0; coefficient <= 100; coefficient += 10) {
      const matched = await querySplitRows(page, 'PSCJXS', coefficient);
      mergeSplitRows(byTeachingClass, matched, {
        PSCJXS: coefficient,
        QMCJXS: 100 - coefficient
      });
      reportCompletedCourses(matched, byTeachingClass, reportedCourses);
      completedQueries += 1;
      renderSplitProgress(completedQueries, totalQueries);
    }

    // 教务接口在无筛选的响应中不返回分项成绩；按分数等值查询后再合并回原始行。
    writeProgressLog('[grade] reading usual scores...');
    renderSplitProgress(completedQueries, totalQueries);
    for (const field of ['PSCJ', 'QMCJ']) {
      for (let score = 0; score <= 100; score += 1) {
        const matched = await querySplitRows(page, field, score);
        mergeSplitRows(byTeachingClass, matched, { [field]: score });
        reportCompletedCourses(matched, byTeachingClass, reportedCourses);
        completedQueries += 1;
        renderSplitProgress(completedQueries, totalQueries);
      }
    }
  } finally {
    process.stderr.write('\n');
  }
}

function reportCompletedCourses(matchedRows, byTeachingClass, reportedCourses) {
  for (const row of matchedRows) {
    const target = byTeachingClass.get(String(row?.JXBID ?? ''));
    if (!target || reportedCourses.has(String(target.JXBID))) {
      continue;
    }
    const hasUsualScore = target.PSCJ !== undefined;
    const hasFinalScore = target.QMCJ !== undefined || target.QMCJXS === 0;
    const hasWeights = target.PSCJXS !== undefined && target.QMCJXS !== undefined;
    if (!hasUsualScore || !hasFinalScore || !hasWeights) {
      continue;
    }
    reportedCourses.add(String(target.JXBID));
    const finalScore = target.QMCJ === undefined ? 'None' : target.QMCJ;
    writeProgressLog(
      `[grade] ${target.KCM} | usual ${target.PSCJ} (${target.PSCJXS}%) `
      + `| final ${finalScore} (${target.QMCJXS}%) | total ${target.ZCJ ?? 'None'}`
    );
  }
}

function writeProgressLog(line) {
  // 当前进度行被日志替换，下一次 renderSplitProgress 会在日志下方重建唯一进度行。
  process.stderr.write(`\x1b[2K\r${line}\n`);
}

function renderSplitProgress(done, total) {
  const width = 30;
  const ratio = total > 0 ? done / total : 1;
  const filled = Math.min(width, Math.round(ratio * width));
  const bar = '#'.repeat(filled) + '-'.repeat(width - filled);
  const percent = Math.min(100, Math.floor(ratio * 100));
  const prefix = done === 0 ? '' : '\x1b[2K\r';
  process.stderr.write(`${prefix}[grade] split [${bar}] ${done}/${total} ${percent}%`);
}

async function querySplitRows(page, field, value) {
  const response = await page.request.post(SPLIT_QUERY_URL, {
    form: {
      querySetting: JSON.stringify([
        { name: field, value: String(value), linkOpt: 'and', builder: 'equal' }
      ]),
      pageSize: '500',
      pageNumber: '1'
    },
    timeout: 20000
  });

  if (response.status() === 401 || response.status() === 403) {
    const error = new Error(`SZU split grade API returned HTTP ${response.status()}.`);
    error.code = response.status() === 401 ? 'LOGIN_REQUIRED' : 'PERMISSION_DENIED';
    error.hint = 'Run `szu-cli auth login --url https://ehall.szu.edu.cn/new/index.html` and retry.';
    throw error;
  }
  if (response.status() === 429) {
    const error = new Error('SZU split grade API rate-limited the request sequence.');
    error.code = 'RATE_LIMITED';
    error.hint = 'Stop and retry later; do not repeat the request sequence immediately.';
    throw error;
  }
  if (!response.ok()) {
    throw pageChanged(`xscjcx.do split query returned HTTP ${response.status()}.`);
  }

  let json;
  try {
    json = JSON.parse(await response.text());
  } catch {
    throw pageChanged('xscjcx.do split query returned non-JSON content.');
  }
  const section = json?.datas?.xscjcx;
  if (String(json?.code) !== '0' || !Array.isArray(section?.rows)) {
    throw pageChanged(`Unexpected xscjcx.do split response: code=${json?.code ?? 'unknown'}.`);
  }

  if (SPLIT_QUERY_DELAY_MS > 0) {
    await page.waitForTimeout(SPLIT_QUERY_DELAY_MS);
  }
  return section.rows;
}

function mergeSplitRows(byTeachingClass, matchedRows, values) {
  for (const row of matchedRows) {
    const target = byTeachingClass.get(String(row?.JXBID ?? ''));
    if (!target) {
      continue;
    }
    for (const [field, value] of Object.entries(values)) {
      target[field] = value;
    }
  }
}

async function ensureEhallSession(page) {
  const loginUrl = new URL('/login', EHALL_HOME_URL);
  loginUrl.searchParams.set('service', EHALL_HOME_URL);
  await page.goto(loginUrl.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
  try {
    await page.waitForFunction(() => (
      document.body?.innerText.includes('安全退出')
      || (location.hostname === 'authserver.szu.edu.cn' && document.querySelector('input[type="password"]'))
    ), null, { timeout: 15000 });
  } catch (error) {
    if (error.name !== 'TimeoutError') {
      throw error;
    }
  }

  const state = {
    url: page.url(),
    title: await page.title(),
    text: await page.locator('body').innerText({ timeout: 10000 }).catch(() => '')
  };
  const auth = classifyAuthPage(state);
  if (!auth.loggedIn) {
    const error = new Error('Browser profile is not logged in to SZU eHall.');
    error.code = ['cas-login-page', 'ehall-login-prompt'].includes(auth.reason)
      ? 'LOGIN_REQUIRED'
      : 'PAGE_CHANGED';
    error.hint = error.code === 'LOGIN_REQUIRED'
      ? `Run \`szu-cli auth login --url ${loginUrl.href}\` and complete login.`
      : 'The eHall portal could not be recognized; update grade-detail.js.';
    throw error;
  }
}

function normalizeDetailRow(row) {
  const termId = stringOrNull(row.XNXQDM);
  const yearMatch = termId ? termId.match(/^(\d{4}-\d{4})/) : null;
  return {
    termId,
    termName: stringOrNull(row.XNXQDM_DISPLAY),
    academicYear: yearMatch ? yearMatch[1] : null,
    courseCode: stringOrNull(row.KCH),
    courseName: stringOrNull(row.KCM),
    teachingClassId: stringOrNull(row.JXBID),
    section: stringOrNull(row.KXH),
    courseNature: stringOrNull(row.KCXZDM_DISPLAY),
    courseCategory: stringOrNull(row.KCLBDM_DISPLAY),
    department: stringOrNull(row.KKDWDM_DISPLAY),
    examType: stringOrNull(row.KSLXDM_DISPLAY),
    studyMode: stringOrNull(row.CXCKDM_DISPLAY),
    examDate: stringOrNull(row.KSSJ),
    credit: toNumber(row.XF),
    hours: toNumber(row.XS),
    percentageScore: toNumber(row.ZCJ),
    // 教务成绩明细接口同时返回平时/期末分项；保留这些原始数值，供导出链路直接使用。
    pscj: toNumber(row.PSCJ),
    psxs: toNumber(row.PSCJXS),
    qmcj: toNumber(row.QMCJ),
    qmxs: toNumber(row.QMCJXS),
    letterGrade: stringOrNull(row.DJCJMC),
    gradePoint: toNumber(row.XFJD),
    creditGradePoint: toNumber(row.JDF),
    passed: row.SFJG === undefined || row.SFJG === null ? null : String(row.SFJG) === '1',
    valid: row.SFYX === undefined || row.SFYX === null ? null : String(row.SFYX) === '1'
  };
}

function summarizeGroups(items, keyFn, labelFn = keyFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (!map.has(key)) {
      map.set(key, { label: labelFn(item), items: [] });
    }
    map.get(key).items.push(item);
  }
  return [...map.entries()]
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    .map(([key, group]) => summarizeBucket(group.items, { key, label: group.label }));
}

function summarizeBucket(items, meta) {
  let totalCredits = 0;
  let scoredCredits = 0;
  let gpaCredits = 0;
  let scoreSum = 0;
  let gpaSum = 0;
  let scoredCourses = 0;
  let gpaCourses = 0;

  for (const item of items) {
    const credit = item.credit ?? 0;
    totalCredits += credit;
    if (item.percentageScore !== null && credit > 0) {
      scoredCourses += 1;
      scoredCredits += credit;
      scoreSum += item.percentageScore * credit;
    }
    if (item.gradePoint !== null && credit > 0) {
      gpaCourses += 1;
      gpaCredits += credit;
      gpaSum += item.gradePoint * credit;
    }
  }

  return {
    key: meta.key,
    label: meta.label,
    totalCourses: items.length,
    scoredCourses,
    gpaCourses,
    totalCredits: roundNumber(totalCredits, 2),
    scoredCredits: roundNumber(scoredCredits, 2),
    gpaCredits: roundNumber(gpaCredits, 2),
    weightedScore: scoredCredits > 0 ? roundNumber(scoreSum / scoredCredits, 2) : null,
    weightedGpa: gpaCredits > 0 ? roundNumber(gpaSum / gpaCredits, 5) : null
  };
}

function stringOrNull(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  return String(value);
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function roundNumber(value, digits) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function pageChanged(message) {
  const error = new Error(message);
  error.code = 'PAGE_CHANGED';
  error.hint = 'The SZU grade detail API structure may have changed; update grade-detail.js.';
  return error;
}

function resolvePythonRuntime() {
  if (process.env.SZU_CLI_PYTHON) {
    return { cmd: process.env.SZU_CLI_PYTHON, prefixArgs: [] };
  }

  const candidates = process.platform === 'win32'
    ? [
        { cmd: 'python', prefixArgs: [] },
        { cmd: 'py', prefixArgs: ['-3'] },
        { cmd: 'python3', prefixArgs: [] }
      ]
    : [
        { cmd: 'python3', prefixArgs: [] },
        { cmd: 'python', prefixArgs: [] }
      ];

  for (const candidate of candidates) {
    const probe = spawnSync(
      candidate.cmd,
      [...candidate.prefixArgs, '-c', 'import openpyxl'],
      { stdio: 'ignore', windowsHide: true, timeout: 5000 }
    );
    if (!probe.error && probe.status === 0) {
      return candidate;
    }
  }

  const error = new Error('No Python 3 runtime with `openpyxl` found.');
  error.code = 'BACKEND_UNAVAILABLE';
  error.hint = 'Install dependencies with `pip install -r requirements.txt` (or `pip install openpyxl`), or set SZU_CLI_PYTHON.';
  throw error;
}

async function importPlaywright() {
  try {
    return await import('playwright');
  } catch {
    const error = new Error('Playwright is not installed. Run `npm install`.');
    error.code = 'BACKEND_UNAVAILABLE';
    throw error;
  }
}
