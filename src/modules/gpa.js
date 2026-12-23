import { existsSync } from 'node:fs';

import { classifyAuthPage } from './auth-detector.js';
import { assertBrowserAvailable } from './browser.js';
import { getLaunchOptions } from './browser-options.js';
import { sanitizeEhallSourceUrl } from './ehall-entry.js';
import { loadGradeDetailInPage } from './grade-detail.js';
import {
  buildGrowthRankForm,
  buildGrowthSummaryPayload,
  parseGrowthTerms
} from './growth-parser.js';
import { getProfilePath } from './paths.js';

const EHALL_HOME_URL = 'https://ehall.szu.edu.cn/new/index.html';
const FALLBACK_GROWTH_APP_ID = '4769553753604771';
const GROWTH_MODULE_URL = 'https://ehall.szu.edu.cn/jwapp/sys/czjl/modules/czjl';

export async function getGpaOverview(options = {}) {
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

    // 1. 拉取百分制成绩明细（复用同一会话）
    const detail = await loadGradeDetailInPage(page, { term: options.term ?? null });

    // 2. 拉取「成长记录」官方累计 GPA 与专业排名
    const official = await fetchGrowthSummaryInPage(page);

    return {
      filterTerm: detail.filterTerm,
      official,
      percentage: detail.overall,
      years: detail.years,
      terms: detail.terms,
      sourceUrl: detail.sourceUrl
    };
  } finally {
    await context.close();
  }
}

async function fetchGrowthSummaryInPage(page) {
  const appId = await resolveAppId(page, '成长记录', FALLBACK_GROWTH_APP_ID);
  const entryUrl = `https://ehall.szu.edu.cn/appShow?appId=${appId}`;
  const captured = {};
  const listener = async (response) => {
    const endpoint = response.url().split('/').pop()?.replace(/\?.*/, '');
    const key = {
      'cxyxkxnxq.do': 'cxyxkxnxq',
      'cxxscjtj.do': 'cxxscjtj'
    }[endpoint];
    if (!key || captured[key]) {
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
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (captured.cxyxkxnxq && captured.cxxscjtj) {
        break;
      }
      await page.waitForTimeout(250);
    }
  } finally {
    page.off('response', listener);
  }

  const title = await page.title().catch(() => '');
  if (title === '403') {
    const error = new Error('SZU eHall Growth Record page returned 403.');
    error.code = 'PERMISSION_DENIED';
    throw error;
  }

  const studentId = captured.cxyxkxnxq?.datas?.cxyxkxnxq?.rows?.[0]?.XH
    ?? captured.cxxscjtj?.datas?.cxxscjtj?.rows?.[0]?.XH
    ?? null;
  const terms = parseGrowthTerms(captured.cxyxkxnxq);
  if (!studentId || terms.length === 0 || !captured.cxxscjtj) {
    const error = new Error('Missing Growth Record summary data.');
    error.code = 'PAGE_CHANGED';
    throw error;
  }

  let cumulativeRank = { datas: { cxxsjdpm: { rows: [] } } };
  let rankingTerm = null;
  for (const term of [...terms].reverse()) {
    const res = await page.request.post(`${GROWTH_MODULE_URL}/cxxsjdpm.do`, {
      form: buildGrowthRankForm(studentId, { termId: term.id, periodType: 'term' }),
      timeout: 20000
    });
    const json = await res.json().catch(() => null);
    if (json?.datas?.cxxsjdpm?.rows?.length) {
      cumulativeRank = json;
      rankingTerm = term;
      break;
    }
  }

  return buildGrowthSummaryPayload(
    {
      cxyxkxnxq: captured.cxyxkxnxq,
      cumulativeStats: captured.cxxscjtj,
      cumulativeRank,
      rankingTerm
    },
    { sourceUrl: sanitizeEhallSourceUrl(page.url()) }
  );
}

async function resolveAppId(page, name, fallbackId) {
  try {
    const url = `https://ehall.szu.edu.cn/jsonp/serviceCenterData.json?containLabels=true&searchKey=${encodeURIComponent(name)}&_=${Date.now()}`;
    const res = await page.request.get(url, { timeout: 10000 });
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
        const appName = String(v.appName ?? v.name ?? '');
        if (appName.includes(name) && /^\d+$/.test(String(v.appId ?? ''))) {
          found = String(v.appId);
          return;
        }
        Object.values(v).forEach(walk);
      };
      walk(json);
      if (found) return found;
    }
  } catch {
    // Use fallback appId
  }
  return fallbackId;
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

async function importPlaywright() {
  try {
    return await import('playwright');
  } catch {
    const error = new Error('Playwright is not installed. Run `npm install`.');
    error.code = 'BACKEND_UNAVAILABLE';
    throw error;
  }
}
