import { existsSync } from 'node:fs';

import { classifyAuthPage } from './auth-detector.js';
import { assertBrowserAvailable } from './browser.js';
import { getLaunchOptions } from './browser-options.js';
import { getProfilePath } from './paths.js';

const EHALL_HOME_URL = 'https://ehall.szu.edu.cn/new/index.html';
const FALLBACK_EXAM_APP_ID = '7815927872376224';
const JWKW_ORIGIN = 'https://jwkw.szu.edu.cn';
const CURRENT_USER_API = `${JWKW_ORIGIN}/jwapp/sys/homeapp/api/home/currentUser.do`;
const STUDENT_EXAMS_API = `${JWKW_ORIGIN}/jwapp/sys/homeapp/api/home/student/exams.do`;

export async function getExamStatus(options = {}) {
  const payload = await loadExamPayload(options);
  return {
    loggedIn: true,
    reason: 'jwkw-exam-page',
    termCode: payload.termCode,
    termName: payload.termName,
    currentWeek: payload.currentWeek,
    total: payload.total,
    sourceUrl: payload.sourceUrl
  };
}

export async function getExamList(options = {}) {
  return loadExamPayload(options);
}

async function loadExamPayload(options = {}) {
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

    const appId = await resolveExamAppId(page);
    const entryUrl = `https://ehall.szu.edu.cn/appShow?appId=${appId}`;
    await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForURL((url) => url.hostname === 'jwkw.szu.edu.cn', { timeout: 20000 });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

    const userJson = await fetchJson(page, CURRENT_USER_API, 'currentUser.do');
    if (String(userJson?.code) !== '0') {
      throw pageChanged(`Unexpected currentUser.do response code: ${userJson?.code ?? 'unknown'}.`);
    }

    const welcomeInfo = userJson?.datas?.welcomeInfo ?? {};
    const currentTermCode = welcomeInfo.xnxqdm ?? null;
    const termCode = options.term || currentTermCode;
    if (!termCode) {
      throw pageChanged('Unable to determine current term code from currentUser.do.');
    }

    const examsUrl = `${STUDENT_EXAMS_API}?termCode=${encodeURIComponent(termCode)}`;
    const examsJson = await fetchJson(page, examsUrl, 'student/exams.do');
    if (String(examsJson?.code) !== '0' || !Array.isArray(examsJson?.datas)) {
      throw pageChanged(`Unexpected student/exams.do response: code=${examsJson?.code ?? 'unknown'}.`);
    }

    const items = examsJson.datas
      .map((row) => ({
        courseCode: row.courseNo ?? null,
        courseName: row.courseName ?? null,
        courseDesc: row.courseDesc ?? null,
        teachers: row.teachers ?? null,
        examDate: normalizeExamDate(row.examDate),
        examTime: row.examTimeDescription ?? null,
        examPlace: row.examPlace ?? null,
        examSeatNo: row.examSeatNo ?? null,
        week: row.week ?? null,
        examStatus: row.examStatus ?? null,
        examTypeCode: row.examTypeCode ?? null,
        examType: row.examType ?? null,
        teachingClassId: row.teachingClassId ?? null,
        taskId: row.taskId ?? null
      }))
      .sort((a, b) => {
        const dateCmp = String(a.examDate ?? '').localeCompare(String(b.examDate ?? ''));
        if (dateCmp !== 0) {
          return dateCmp;
        }
        return String(a.examTime ?? '').localeCompare(String(b.examTime ?? ''));
      });

    return {
      termCode,
      termName: termCode === currentTermCode ? (welcomeInfo.xnxqmc ?? null) : null,
      currentWeek: welcomeInfo.classWeek ?? null,
      total: items.length,
      items,
      sourceUrl: examsUrl
    };
  } finally {
    await context.close();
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
      : 'The eHall portal could not be recognized; update the exam adapter.';
    throw error;
  }
}

async function resolveExamAppId(page) {
  const app = page.locator('[amp-appid]').filter({ hasText: '我的考试安排' }).first();
  try {
    const appId = await app.getAttribute('amp-appid', { timeout: 8000 });
    if (/^\d+$/.test(appId ?? '')) {
      return appId;
    }
  } catch (error) {
    if (error.name !== 'TimeoutError') {
      throw error;
    }
  }
  return FALLBACK_EXAM_APP_ID;
}

async function fetchJson(page, url, label) {
  const response = await page.request.get(url, { timeout: 20000 });
  if (response.status() === 401 || response.status() === 403) {
    const error = new Error(`SZU exam API ${label} returned ${response.status()}.`);
    error.code = response.status() === 401 ? 'LOGIN_REQUIRED' : 'PERMISSION_DENIED';
    error.hint = 'Run `szu-cli auth login --url https://ehall.szu.edu.cn/new/index.html` and retry.';
    throw error;
  }
  if (!response.ok()) {
    throw pageChanged(`SZU exam API ${label} returned HTTP ${response.status()}.`);
  }
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw pageChanged(`SZU exam API ${label} returned non-JSON content.`);
  }
}

function normalizeExamDate(value) {
  if (!value) {
    return null;
  }
  const match = String(value).match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : String(value);
}

function pageChanged(message) {
  const error = new Error(message);
  error.code = 'PAGE_CHANGED';
  error.hint = 'The SZU exam schedule page or API structure may have changed; update exam.js.';
  return error;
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
