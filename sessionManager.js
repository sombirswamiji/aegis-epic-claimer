process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require('playwright');

const SESSIONS_DIR = path.join(__dirname, 'sessions');

function ensureSessionsDir() {
  if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  }
}

function getPersistentSessionDir(accountNum) {
  const dir = path.join(SESSIONS_DIR, `account_${accountNum}`);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getStorageStatePath(accountNum) {
  ensureSessionsDir();
  return path.join(SESSIONS_DIR, `storageState_${accountNum}.json`);
}

/**
 * Checks whether the current Epic Games Store browser page is logged in,
 * supporting both the modern <egs-navigation isloggedin="true"> web component
 * and the legacy [data-testid="user-avatar-title"] selector.
 */
async function checkStoreLoggedIn(page) {
  const nav = page.locator('egs-navigation').first();
  if ((await nav.count().catch(() => 0)) > 0) {
    const attr = await nav.getAttribute('isloggedin').catch(() => null);
    if (attr === 'true') {
      return { loggedIn: true, displayName: null };
    }
  }
  const legacyAvatar = page.locator('[data-testid="user-avatar-title"]').first();
  if (await legacyAvatar.isVisible({ timeout: 1500 }).catch(() => false)) {
    const name = await legacyAvatar.innerText().catch(() => null);
    return { loggedIn: true, displayName: name };
  }
  return { loggedIn: false, displayName: null };
}

/**
 * Ensures the browser context has completed Store SSO login.
 * If the user logged into accounts.epicgames.com, store.epicgames.com/login
 * shows a "Welcome back" account card on /id/login/switch-account — clicking
 * it completes Store SSO without needing a password or 2FA again.
 */
async function ensureStoreLoggedIn(page, fallbackLabel = 'Active') {
  await page.goto('https://store.epicgames.com/en-US/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('egs-navigation[isloggedin]', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2000);

  let status = await checkStoreLoggedIn(page);
  if (status.loggedIn) {
    return { loggedIn: true, displayName: status.displayName || fallbackLabel };
  }

  // Trigger Store SSO flow to check if accounts.epicgames.com already has an active session
  console.log('[SSO] Store not synced yet. Checking Epic SSO / saved account card...');
  await page.goto('https://store.epicgames.com/login?lang=en-US&redirectUrl=https%3A%2F%2Fstore.epicgames.com%2Fen-US%2F', {
    waitUntil: 'domcontentloaded',
    timeout: 30000
  });
  await page.waitForTimeout(5000);

  let pickedDisplayName = null;
  if (page.url().includes('switch-account')) {
    const card = page.locator('[data-testid="modal-content"] a, [data-testid="modal-content"] [role="button"], [data-testid="modal-content"] li').first();
    if (await card.isVisible({ timeout: 4000 }).catch(() => false)) {
      const cardText = await card.innerText().catch(() => '');
      const lines = cardText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      pickedDisplayName = lines.find(l => l.length > 2 && !l.includes('@')) || lines[0] || fallbackLabel;
      console.log(`[SSO] Found saved account card ("${pickedDisplayName}"). Completing Store SSO...`);
      await card.click();
      await page.waitForURL(url => url.toString().includes('store.epicgames.com'), { timeout: 20000 }).catch(() => {});
      await page.waitForSelector('egs-navigation[isloggedin="true"]', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(2000);
    }
  }

  status = await checkStoreLoggedIn(page);
  if (status.loggedIn) {
    return { loggedIn: true, displayName: status.displayName || pickedDisplayName || fallbackLabel };
  }

  return { loggedIn: false, displayName: null };
}

/**
 * Restores cloud storageState JSON files from EPIC_SESSIONS_B64 env var (gzip + base64).
 */
function restoreCloudSessionsFromEnv() {
  const b64 = (process.env.EPIC_SESSIONS_B64 || '').trim();
  if (!b64) return false;

  try {
    ensureSessionsDir();
    const compressed = Buffer.from(b64, 'base64');
    const jsonStr = zlib.gunzipSync(compressed).toString('utf8');
    const states = JSON.parse(jsonStr);

    let restoredCount = 0;
    for (const [acctNum, state] of Object.entries(states)) {
      if (state && typeof state === 'object') {
        fs.writeFileSync(getStorageStatePath(acctNum), JSON.stringify(state), 'utf8');
        restoredCount++;
      }
    }
    console.log(`[CloudSessions] Restored storage states for ${restoredCount} account(s) from EPIC_SESSIONS_B64.`);
    return restoredCount > 0;
  } catch (err) {
    console.error(`[CloudSessions] Failed to restore EPIC_SESSIONS_B64: ${err.message}`);
    return false;
  }
}

/**
 * Keeps only Epic/Cloudflare cookies and Epic origins to stay under GitHub's 48 KB secret limit.
 */
function trimStorageStateForCloud(state) {
  const keepCookie = (c) => {
    const d = (c.domain || '').toLowerCase();
    return (
      d.includes('epicgames.com') ||
      d.includes('unrealengine.com') ||
      d.includes('cloudflare') ||
      d.includes('hcaptcha')
    );
  };

  const keepOrigin = (o) => {
    const origin = (o.origin || '').toLowerCase();
    return origin.includes('epicgames.com');
  };

  return {
    cookies: (state.cookies || []).filter(keepCookie),
    origins: (state.origins || []).filter(keepOrigin)
  };
}

/**
 * Exports logged-in local Chrome persistent profiles into a compact gzip+base64 string
 * saved to cloud-sessions-secret.txt for pasting into GitHub Secrets (EPIC_SESSIONS_B64).
 */
async function exportSessionsForCloud(accountsCount = 3, accountLabels = {}) {
  console.log('\n☁️ EXPORTING SESSIONS FOR CLOUD (GITHUB ACTIONS)');
  console.log('======================================================');

  const states = {};
  const summary = [];

  for (let i = 1; i <= accountsCount; i++) {
    const label = accountLabels[String(i)] || `Account ${i}`;
    const userDataDir = getPersistentSessionDir(i);

    if (!fs.existsSync(userDataDir) || fs.readdirSync(userDataDir).length === 0) {
      console.log(`⚠️ Account ${i} (${label}): No local session directory found.`);
      summary.push({ accountNum: i, label, loggedIn: false, reason: 'No local session' });
      continue;
    }

    let context = null;
    try {
      const launchOpts = {
        headless: false,
        ignoreHTTPSErrors: true,
        args: ['--disable-blink-features=AutomationControlled']
      };
      if (process.platform === 'win32') {
        launchOpts.channel = 'chrome';
      }

      context = await chromium.launchPersistentContext(userDataDir, launchOpts);
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });

      const page = await context.newPage();
      const sso = await ensureStoreLoggedIn(page, label);

      if (!sso.loggedIn) {
        console.log(`❌ Account ${i} (${label}): NOT LOGGED IN! Run Login-Accounts.bat option [${i}] first.`);
        summary.push({ accountNum: i, label, loggedIn: false, reason: 'Not logged in' });
        continue;
      }

      const rawState = await context.storageState();
      const compactState = trimStorageStateForCloud(rawState);
      states[String(i)] = compactState;

      fs.writeFileSync(getStorageStatePath(i), JSON.stringify(compactState, null, 2), 'utf8');

      console.log(`✅ Account ${i} (${label}): Logged in as "${sso.displayName}" (${compactState.cookies.length} Epic cookies exported)`);
      summary.push({ accountNum: i, label, loggedIn: true, displayName: sso.displayName, cookiesCount: compactState.cookies.length });
    } catch (err) {
      console.error(`❌ Account ${i} (${label}) export failed: ${err.message}`);
      summary.push({ accountNum: i, label, loggedIn: false, reason: err.message });
    } finally {
      if (context) await context.close().catch(() => {});
    }
  }

  const exportedCount = Object.keys(states).length;
  if (exportedCount === 0) {
    console.log('\n❌ No logged-in accounts were exported! Please log in via Login-Accounts.bat first.');
    return { ok: false, exportedCount: 0, summary };
  }

  const jsonPayload = JSON.stringify(states);
  const compressed = zlib.gzipSync(Buffer.from(jsonPayload, 'utf8'));
  const b64 = compressed.toString('base64');
  const sizeKb = (Buffer.byteLength(b64, 'utf8') / 1024).toFixed(2);

  const outPath = path.join(__dirname, 'cloud-sessions-secret.txt');
  fs.writeFileSync(outPath, b64, 'utf8');

  console.log('\n======================================================');
  console.log(`✅ Exported ${exportedCount}/${accountsCount} account(s) successfully!`);
  console.log(`📦 Compressed Secret Size: ${sizeKb} KB (GitHub limit: 48 KB)`);
  console.log(`💾 Saved to: ${outPath}`);
  console.log('👉 Copy the full contents of cloud-sessions-secret.txt into GitHub Secret: EPIC_SESSIONS_B64');
  console.log('⚠️  NEVER share cloud-sessions-secret.txt or commit it to Git!');
  console.log('======================================================\n');

  return { ok: true, exportedCount, sizeKb, outPath, summary };
}

async function saveUpdatedStorageState(accountNum, context) {
  try {
    const rawState = await context.storageState();
    const compact = trimStorageStateForCloud(rawState);
    fs.writeFileSync(getStorageStatePath(accountNum), JSON.stringify(compact), 'utf8');
  } catch {
    // Non-fatal
  }
}

module.exports = {
  getPersistentSessionDir,
  getStorageStatePath,
  checkStoreLoggedIn,
  ensureStoreLoggedIn,
  restoreCloudSessionsFromEnv,
  exportSessionsForCloud,
  saveUpdatedStorageState
};
