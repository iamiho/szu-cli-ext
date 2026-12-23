import { existsSync } from 'node:fs';

import { classifyAuthPage } from './auth-detector.js';
import { assertBrowserAvailable } from './browser.js';
import { getLaunchOptions } from './browser-options.js';
import {
  buildCompletionContextForm,
  buildCompletionCourseForm,
  buildCompletionCoursesPayload,
  buildCompletionModulesPayload,
  parseCompletionProgress
} from './completion-parser.js';
import { openCourseEntry } from './course-entry.js';
import { sanitizeEhallSourceUrl } from './ehall-entry.js';
import { getProfilePath } from './paths.js';

const EHALL_HOME_URL = 'https://ehall.szu.edu.cn/new/index.html';
const COMPLETION_MODULE_URL = 'https://ehall.szu.edu.cn/jwapp/sys/xywccx/modules/xywccx';
const FALLBACK_COMPLETION_APP_ID = '4980269146247992';
const COURSE_ENDPOINTS = new Set(['dqxnxq.do', 'xskcb.do', 'xswpkc.do', 'xssjkkc.do']);

export async function getCreditProgress(options = {}) {
  const includeCurrent = options.includeCurrent !== false;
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

    let currentTerm = null;
    let currentCourses = [];

    if (includeCurrent) {
      const courseResult = await fetchCurrentCoursesInSession(page);
      currentTerm = courseResult.term;
      currentCourses = courseResult.courses;
    } else {
      await ensureEhallSession(page);
    }

    const compResult = await fetchCompletionInSession(page, options.timeoutSeconds ?? 180);
    const { plan, items: rawModules } = compResult.modulesPayload;

    const currentByCode = new Map();
    for (const course of currentCourses) {
      if (course.courseCode) {
        currentByCode.set(course.courseCode, course);
      }
    }

    const leafStatsByCode = new Map();
    const matchedCodes = new Set();

    for (const mod of rawModules) {
      const isLeaf = mod.moduleTypeCode === '01';
      if (!isLeaf || !(mod.remainingCredits > 0)) {
        leafStatsByCode.set(mod.moduleCode, {
          inProgressCredits: 0,
          inProgressCourses: [],
          effectiveRemainingCredits: mod.remainingCredits ?? 0,
          effectivelyPassed: mod.passed === true || (mod.remainingCredits ?? 0) === 0
        });
        continue;
      }

      const coursePayload = await fetchModuleCourses(page, compResult.contextRow, compResult.rawModuleMap.get(mod.moduleCode), compResult.apiBase);
      const inProgressCourses = [];
      let inProgressCredits = 0;

      for (const course of coursePayload.items) {
        if (!course.courseCode || course.passed || course.selected || matchedCodes.has(course.courseCode)) {
          continue;
        }
        if (currentByCode.has(course.courseCode)) {
          matchedCodes.add(course.courseCode);
          const credit = course.credit ?? 0;
          inProgressCredits += credit;
          inProgressCourses.push({
            courseCode: course.courseCode,
            courseName: course.courseName,
            credit,
            nature: course.nature
          });
        }
      }

      inProgressCredits = roundCredits(inProgressCredits);
      const effectiveRemainingCredits = roundCredits(Math.max(0, (mod.remainingCredits ?? 0) - inProgressCredits));
      leafStatsByCode.set(mod.moduleCode, {
        inProgressCredits,
        inProgressCourses,
        effectiveRemainingCredits,
        effectivelyPassed: effectiveRemainingCredits === 0
      });
    }

    const childrenByParent = new Map();
    for (const mod of rawModules) {
      if (mod.parentModuleCode && mod.parentModuleCode !== '-1') {
        if (!childrenByParent.has(mod.parentModuleCode)) {
          childrenByParent.set(mod.parentModuleCode, []);
        }
        childrenByParent.get(mod.parentModuleCode).push(mod.moduleCode);
      }
    }

    const aggregateCache = new Map();
    const resolveModuleStats = (moduleCode) => {
      if (aggregateCache.has(moduleCode)) {
        return aggregateCache.get(moduleCode);
      }
      const mod = rawModules.find((m) => m.moduleCode === moduleCode);
      if (!mod) {
        return { inProgressCredits: 0, inProgressCourses: [], effectiveRemainingCredits: 0, effectivelyPassed: false };
      }
      if (mod.moduleTypeCode === '01') {
        const stats = leafStatsByCode.get(moduleCode);
        aggregateCache.set(moduleCode, stats);
        return stats;
      }
      const childCodes = childrenByParent.get(moduleCode) ?? [];
      let sumInProgress = 0;
      const mergedCourses = [];
      for (const childCode of childCodes) {
        const childStats = resolveModuleStats(childCode);
        sumInProgress += childStats.inProgressCredits;
        mergedCourses.push(...childStats.inProgressCourses);
      }
      sumInProgress = roundCredits(sumInProgress);
      const effRem = roundCredits(Math.max(0, (mod.remainingCredits ?? 0) - sumInProgress));
      const res = {
        inProgressCredits: sumInProgress,
        inProgressCourses: mergedCourses,
        effectiveRemainingCredits: effRem,
        effectivelyPassed: effRem === 0
      };
      aggregateCache.set(moduleCode, res);
      return res;
    };

    const modules = rawModules.map((mod) => {
      const stats = resolveModuleStats(mod.moduleCode);
      return {
        ...mod,
        inProgressCredits: stats.inProgressCredits,
        effectiveRemainingCredits: stats.effectiveRemainingCredits,
        effectivelyPassed: stats.effectivelyPassed,
        inProgressCourses: stats.inProgressCourses
      };
    });

    const matchedInProgressCredits = roundCredits(
      rawModules
        .filter((m) => m.moduleTypeCode === '01')
        .reduce((acc, m) => acc + (leafStatsByCode.get(m.moduleCode)?.inProgressCredits ?? 0), 0)
    );
    const unmatchedCurrentCourses = currentCourses.filter(
      (c) => !c.courseCode || !matchedCodes.has(c.courseCode)
    );
    const effectiveRemainingCredits = roundCredits(
      Math.max(0, (plan.remainingCredits ?? 0) - matchedInProgressCredits)
    );

    return {
      plan,
      currentTerm,
      includeCurrent,
      currentCourseCount: currentCourses.length,
      matchedInProgressCredits,
      effectiveRemainingCredits,
      modules,
      unmatchedCurrentCourses,
      sourceUrl: compResult.sourceUrl
    };
  } finally {
    await context.close();
  }
}

async function fetchCurrentCoursesInSession(page) {
  const api = {};
  const listener = async (response) => {
    const name = response.url().split('/').pop()?.replace(/\?.*/, '');
    if (!COURSE_ENDPOINTS.has(name) || api[name.replace('.do', '')]) {
      return;
    }
    try {
      api[name.replace('.do', '')] = await response.json();
    } catch {
      // Ignore non-JSON responses
    }
  };
  page.on('response', listener);

  try {
    await openCourseEntry(page, {});
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (api.dqxnxq && api.xskcb) {
        break;
      }
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(1500);
  } finally {
    page.off('response', listener);
  }

  const termRow = api.dqxnxq?.datas?.dqxnxq?.rows?.[0] ?? null;
  const term = {
    id: termRow?.DM ?? null,
    name: termRow?.MC ?? null
  };

  const merged = new Map();
  for (const key of ['xskcb', 'xswpkc', 'xssjkkc']) {
    const rows = api[key]?.datas?.[key]?.rows ?? [];
    for (const row of rows) {
      const courseCode = row.KCH ? String(row.KCH) : null;
      if (!courseCode || merged.has(courseCode)) {
        continue;
      }
      merged.set(courseCode, {
        courseCode,
        courseName: row.KCM ? String(row.KCM) : null,
        source: key
      });
    }
  }

  return { term, courses: [...merged.values()] };
}

async function fetchCompletionInSession(page, timeoutSeconds) {
  let appId = FALLBACK_COMPLETION_APP_ID;
  try {
    const searchUrl = `https://ehall.szu.edu.cn/jsonp/serviceCenterData.json?containLabels=true&searchKey=${encodeURIComponent('学业完成查询')}&_=${Date.now()}`;
    const res = await page.request.get(searchUrl, { timeout: 10000 });
    if (res.ok()) {
      const json = await res.json();
      let found = null;
      const walk = (v) => {
        if (found) return;
        if (Array.isArray(v)) {
          v.forEach(walk);
          return;
        }
        if (!v || typeof v !== 'object') return;
        if (String(v.appName ?? v.name ?? '').includes('学业完成查询') && /^\d+$/.test(String(v.appId ?? ''))) {
          found = String(v.appId);
          return;
        }
        Object.values(v).forEach(walk);
      };
      walk(json);
      if (found) appId = found;
    }
  } catch {
    // Use verified fallback appId
  }

  const entryUrl = `https://ehall.szu.edu.cn/appShow?appId=${appId}`;
  const captured = {};
  const listener = async (response) => {
    const endpoint = response.url().split('/').pop()?.replace(/\?.*/, '');
    const key = {
      'cxscfa.do': 'cxscfa',
      'byscjd.do': 'progress'
    }[endpoint];
    if (!key) {
      return;
    }
    try {
      captured[key] = await response.json();
    } catch {
      // Ignore non-JSON
    }
  };
  page.on('response', listener);

  try {
    await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const title = await page.title().catch(() => '');
    if (title === '403') {
      const error = new Error('SZU eHall Academic Completion page returned 403.');
      error.code = 'PERMISSION_DENIED';
      throw error;
    }

    const start = Date.now();
    const deadline = start + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      const progress = parseCompletionProgress(captured.progress);
      if (progress.state === 'completed' && captured.cxscfa?.datas?.cxscfa?.rows?.[0]) {
        break;
      }
      // Fail fast if initial APIs never arrive after 20s
      if (!captured.progress && !captured.cxscfa && Date.now() - start > 20000) {
        const error = new Error('Academic Completion APIs did not fire within 20s.');
        error.code = 'PAGE_CHANGED';
        throw error;
      }
      await page.waitForTimeout(250);
    }
  } finally {
    page.off('response', listener);
  }

  const contextRow = captured.cxscfa?.datas?.cxscfa?.rows?.[0];
  if (!contextRow) {
    const error = new Error('Missing Academic Completion plan context.');
    error.code = 'PAGE_CHANGED';
    throw error;
  }

  const form = buildCompletionContextForm(contextRow);
  const pollStart = Date.now();
  let cxscfa = null;
  let cxscfakz = null;
  while (Date.now() - pollStart < 30000) {
    cxscfa = await postJson(page, `${COMPLETION_MODULE_URL}/cxscfa.do`, form);
    cxscfakz = await postJson(page, `${COMPLETION_MODULE_URL}/cxscfakz.do`, form);
    const faRow = cxscfa?.datas?.cxscfa?.rows?.[0] ?? null;
    const modRows = cxscfakz?.datas?.cxscfakz?.rows ?? [];
    const wcxf = Number(faRow?.WCXF ?? 0);
    if (faRow && modRows.length > 0 && (wcxf > 0 || Date.now() - pollStart > 12000)) {
      break;
    }
    await page.waitForTimeout(600);
  }

  const finalFaRow = cxscfa?.datas?.cxscfa?.rows?.[0] ?? null;
  const finalModRows = cxscfakz?.datas?.cxscfakz?.rows ?? [];
  if (!finalFaRow || finalModRows.length === 0) {
    const error = new Error('Academic Completion returned empty plan or module rows after calculation.');
    error.code = 'PAGE_CHANGED';
    throw error;
  }

  const apiBase = { progress: captured.progress, cxscfa, cxscfakz };
  const sourceUrl = sanitizeEhallSourceUrl(page.url());
  const modulesPayload = buildCompletionModulesPayload(apiBase, { sourceUrl });

  const rawModuleMap = new Map();
  for (const row of finalModRows) {
    if (row.KZH) {
      rawModuleMap.set(String(row.KZH), row);
    }
  }

  return { contextRow: finalFaRow, rawModuleMap, apiBase, modulesPayload, sourceUrl };
}

async function fetchModuleCourses(page, contextRow, rawModule, apiBase) {
  const cxscfakzkc = await postJson(
    page,
    `${COMPLETION_MODULE_URL}/cxscfakzkc.do`,
    buildCompletionCourseForm(contextRow, rawModule)
  );
  return buildCompletionCoursesPayload(
    { ...apiBase, cxscfakzkc },
    { moduleCode: String(rawModule.KZH), sourceUrl: COMPLETION_MODULE_URL }
  );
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
    error.hint = `Run \`szu-cli auth login --url ${loginUrl.href}\` and complete login.`;
    throw error;
  }
}

async function postJson(page, url, form) {
  const response = await page.request.post(url, { form, timeout: 20000 });
  try {
    return await response.json();
  } catch {
    const error = new Error(`eHall Academic Completion API did not return JSON: ${url.split('/').pop()}.`);
    error.code = 'PAGE_CHANGED';
    throw error;
  }
}

function roundCredits(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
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
