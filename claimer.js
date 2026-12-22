process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const { chromium } = require('playwright');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const sheetSync = require('./sheetSync');
const sessionManager = require('./sessionManager');
const telegramBot = require('./telegramBot');

function loadConfig() {
  const configPath = path.join(__dirname, 'config.json');
  try {
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch (err) {
    console.error('[Config] Failed to load config.json:', err.message);
  }
  return {};
}

const config = loadConfig();
const ACCOUNTS_COUNT = parseInt(process.env.ACCOUNTS_COUNT || config.accountsCount || 3, 10);
const ACCOUNT_LABELS = config.accountLabels || {};
const IS_CI = process.env.CI === 'true';

// Read selectors override with default fallbacks
const selectors = {
  userAvatarTitle: '[data-testid="user-avatar-title"]',
  ageGateButton: 'button:has-text("Continue"), button:has-text("CONTINUE"), button:has-text("View Product"), button:has-text("Yes"), [data-testid="age-gate-continue-button"]',
  cookieConsentButton: 'button:has-text("Accept All"), button:has-text("Accept Cookies"), button:has-text("ACCEPT ALL"), #accept-cookie-policy',
  inLibrarySelector: 'button, [role="button"], [data-testid="purchase-cta-button"]',
  inLibraryTextPattern: 'In Library|Owned|Already Owned|IN LIBRARY',
  purchaseCtaButton: '[data-testid="purchase-cta-button"]',
  getGameTextPattern: '^Get$|^GET$|^Get Game$|^Free$|^FREE$',
  checkoutIframe: 'iframe[title*="Purchase"], iframe[title*="purchase"], iframe[title*="Checkout"], iframe[title*="checkout"], iframe[src*="purchase"], iframe[src*="payment"], iframe[src*="epicgames"]',
  placeOrderButton: 'button:not(:has(.payment-loading--loading)), [role="button"]:not(:has(.payment-loading--loading)), .payment-btn:not(:has(.payment-loading--loading))',
  placeOrderTextPattern: 'Place Order|Add to library',
  cloudflareTurnstileIframe: 'iframe[src*="challenges.cloudflare.com"], iframe[title*="Turnstile"], iframe[src*="turnstile"]',
  hcaptchaIframe: 'iframe[src*="captcha"], iframe[title*="recaptcha"]',
  checkoutAgreeButton: 'button:has-text("I Agree"), button:has-text("Agree"), button:has-text("Accept")'
};

const selectorsPath = path.join(__dirname, 'selectors.json');
try {
  if (fs.existsSync(selectorsPath)) {
    Object.assign(selectors, JSON.parse(fs.readFileSync(selectorsPath, 'utf8')));
  }
} catch (err) {
  console.error('[Selectors] Failed to load selectors.json:', err.message);
}

function getAccountLabel(accountNum) {
  return ACCOUNT_LABELS[String(accountNum)] || `Account ${accountNum}`;
}

function askQuestion(query) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise(resolve => rl.question(query, ans => {
    rl.close();
    resolve(ans);
  }));
}

/**
 * Alerts the user via terminal bell + Telegram message without spawning PowerShell
 * (avoids corporate Endpoint Security / Kaspersky blocking Node -> PowerShell).
 */
function sendWindowsToast(title, message) {
  if (IS_CI) return;
  try {
    process.stdout.write('\x07');
  } catch {
    // Ignore
  }
  telegramBot.sendTelegramMessage(`🔔 <b>${title}</b>\n${message}`).catch(() => {});
}

/**
 * Deletes error screenshots older than 7 days.
 */
function cleanupOldScreenshots() {
  const directory = __dirname;
  fs.readdir(directory, (err, files) => {
    if (err) return;
    const now = Date.now();
    const expiryMs = 7 * 24 * 60 * 60 * 1000;

    files.forEach(file => {
      if (file.endsWith('.png') && (file.includes('_error_') || file.includes('error_account_') || file.includes('checkout_error_'))) {
        const filePath = path.join(directory, file);
        fs.stat(filePath, (statErr, stats) => {
          if (!statErr && (now - stats.mtimeMs > expiryMs)) {
            fs.unlink(filePath, () => {});
          }
        });
      }
    });
  });
}

async function safeGoto(page, url, retries = 3) {
  for (let i = 1; i <= retries; i++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      return;
    } catch (err) {
      console.warn(`[Navigation] Connection failed on ${url} (Attempt ${i}/${retries}): ${err.message}`);
      if (i === retries) throw err;
      await page.waitForTimeout(5000);
    }
  }
}

/**
 * Launches a browser context for an account using storageState (Cloud / CI mode)
 * or persistent Chrome profile (local Windows mode).
 */
async function openAccountContext(accountNum, { headlessOverride = null } = {}) {
  const storagePath = sessionManager.getStorageStatePath(accountNum);
  const userDataDir = sessionManager.getPersistentSessionDir(accountNum);
  const hasPersistent = fs.existsSync(userDataDir) && fs.readdirSync(userDataDir).length > 0;
  const hasStorageState = fs.existsSync(storagePath);

  const useStorageState = hasStorageState && (IS_CI || process.env.USE_STORAGE_STATE === 'true' || !hasPersistent);
  const headless = headlessOverride !== null
    ? headlessOverride
    : (process.env.HEADLESS === 'true');

  if (useStorageState) {
    const launchArgs = [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-dev-shm-usage'
    ];
    const browserOpts = { headless, args: launchArgs };
    if (process.platform === 'win32' && !process.env.PLAYWRIGHT_CHROMIUM_ONLY) {
      browserOpts.channel = 'chrome';
    }
    const browser = await chromium.launch(browserOpts);
    const context = await browser.newContext({
      storageState: storagePath,
      viewport: { width: 1280, height: 800 },
      locale: 'en-US',
      ignoreHTTPSErrors: true
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    return {
      missing: false,
      mode: 'storageState',
      context,
      close: async () => {
        await sessionManager.saveUpdatedStorageState(accountNum, context);
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
      }
    };
  }

  if (!hasPersistent) {
    return { missing: true };
  }

  const persistentOpts = {
    headless,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage']
  };
  if (process.platform === 'win32') {
    persistentOpts.channel = 'chrome';
  }

  const context = await chromium.launchPersistentContext(userDataDir, persistentOpts);
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  return {
    missing: false,
    mode: 'persistent',
    context,
    close: async () => {
      await context.close().catch(() => {});
    }
  };
}

/**
 * 1. INTERACTIVE LOGIN FLOW (Headed browser)
 */
async function runInteractiveLogin(accountNum) {
  console.log(`\n======================================================`);
  console.log(`🔑 INTERACTIVE LOGIN: EPIC GAMES ACCOUNT ${accountNum}`);
  console.log(`======================================================`);

  const userDataDir = sessionManager.getPersistentSessionDir(accountNum);
  console.log(`[Storage] Session cookies will be saved in: ${userDataDir}`);

  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: process.platform === 'win32' ? 'chrome' : undefined,
    headless: false,
    ignoreHTTPSErrors: true,
    viewport: null,
    args: ['--start-maximized', '--disable-blink-features=AutomationControlled'],
    acceptDownloads: true
  });

  try {
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const page = await context.newPage();
    await safeGoto(page, 'https://store.epicgames.com/login?lang=en-US&redirectUrl=https%3A%2F%2Fstore.epicgames.com%2Fen-US%2F');

    console.log(`\n👉 INSTRUCTIONS:`);
    console.log(`1. In the opened browser window, log in to your Epic Games ID.`);
    console.log(`2. Complete any 2FA code verification or captcha challenges.`);
    console.log(`3. Once logged in, return here and press ENTER to save.`);

    sendWindowsToast(`Epic Games Account ${accountNum}`, `Please complete login in the opened Chrome window!`);
    await askQuestion('\n🟢 Logged in successfully? Press [ENTER] to save cookies and close browser... ');

    let username = getAccountLabel(accountNum);
    try {
      const sso = await sessionManager.ensureStoreLoggedIn(page, username);
      if (sso.loggedIn && sso.displayName) {
        username = sso.displayName;
        console.log(`[Logged In] Store SSO active as: ${username}`);
      }
    } catch {
      console.log(`[Warning] Could not fetch username automatically. Session will still be saved.`);
    }

    await sessionManager.saveUpdatedStorageState(accountNum, context);
    await sheetSync.updateAccountStatus(accountNum, 'ACTIVE', username);
  } finally {
    await context.close().catch(() => {});
    console.log(`✅ Session for Account ${accountNum} successfully saved!`);
  }
}

function cleanSlug(rawSlug) {
  if (!rawSlug || typeof rawSlug !== 'string') return null;
  const trimmed = rawSlug.trim();
  if (!trimmed || trimmed === '[]' || trimmed === 'null') return null;
  return trimmed;
}

function extractProductSlug(game) {
  if (game.catalogNs?.mappings && game.catalogNs.mappings.length > 0) {
    const homeMapping = game.catalogNs.mappings.find(m => m.pageType === 'productHome');
    if (cleanSlug(homeMapping?.pageSlug)) return cleanSlug(homeMapping.pageSlug);
    if (cleanSlug(game.catalogNs.mappings[0]?.pageSlug)) return cleanSlug(game.catalogNs.mappings[0].pageSlug);
  }
  if (game.offerMappings && game.offerMappings.length > 0) {
    const homeMapping = game.offerMappings.find(m => m.pageType === 'productHome');
    if (cleanSlug(homeMapping?.pageSlug)) return cleanSlug(homeMapping.pageSlug);
    if (cleanSlug(game.offerMappings[0]?.pageSlug)) return cleanSlug(game.offerMappings[0].pageSlug);
  }
  return cleanSlug(game.productSlug) || cleanSlug(game.urlSlug);
}

function extractPosterImage(keyImages = []) {
  const priority = ['OfferImageWide', 'DieselStoreFrontWide', 'OfferImageTall', 'Thumbnail', 'CodeRedemption_340x440'];
  for (const type of priority) {
    const found = keyImages.find(img => img.type === type && img.url && !img.url.includes('teaser'));
    if (found) return found.url;
  }
  const anyNonTeaser = keyImages.find(img => img.url && img.type !== 'VaultClosed' && !img.url.includes('teaser'));
  return anyNonTeaser ? anyNonTeaser.url : (keyImages[0]?.url || '');
}

async function enrichGameMetadata(game) {
  try {
    const searchRes = await axios.get(
      `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(game.title)}&l=english&cc=IN`,
      { timeout: 6000 }
    );
    const items = searchRes.data?.items || [];
    const exact = items.find(i => i.name?.toLowerCase() === game.title.toLowerCase()) || items[0];
    if (!exact) return game;

    if ((!game.originalPriceFmt || game.originalPriceFmt === '0') && exact.price?.initial) {
      game.originalPriceFmt = `₹${Math.round(exact.price.initial / 100)}`;
    }
    if (!game.fallbackImageUrl && exact.tiny_image) {
      game.fallbackImageUrl = exact.tiny_image;
    }

    const detailRes = await axios.get(
      `https://store.steampowered.com/api/appdetails?appids=${exact.id}&l=english`,
      { timeout: 6000 }
    );
    const appData = detailRes.data?.[String(exact.id)]?.data;
    if (appData) {
      if (!game.overview && appData.short_description) {
        game.overview = appData.short_description.replace(/<[^>]+>/g, '').trim();
      }
      if (!game.genres && Array.isArray(appData.genres) && appData.genres.length > 0) {
        game.genres = appData.genres.map(g => g.description).slice(0, 3).join(', ');
      }
      if (appData.header_image) {
        game.fallbackImageUrl = appData.header_image;
      }
    }
  } catch {
    // Metadata enrichment is optional
  }
  return game;
}

function parseFreeGamesResponse(responseData) {
  const elements = responseData?.data?.Catalog?.searchStore?.elements || [];
  const activeFreeGames = [];
  const upcomingGames = [];
  const now = new Date();

  for (const game of elements) {
    const discountPrice = game.price?.totalPrice?.discountPrice;
    const originalPrice = game.price?.totalPrice?.originalPrice || 0;
    const promotionalOffers = game.promotions?.promotionalOffers;
    const upcomingPromotionalOffers = game.promotions?.upcomingPromotionalOffers;

    let isFreeNow = false;
    let endDate = null;

    if (discountPrice === 0 && originalPrice > 0) {
      isFreeNow = true;
    }

    if (promotionalOffers && promotionalOffers.length > 0) {
      const offers = promotionalOffers[0].promotionalOffers || [];
      for (const offer of offers) {
        const discountPercentage = offer.discountSetting?.discountPercentage;
        const start = new Date(offer.startDate);
        const end = new Date(offer.endDate);
        if (discountPercentage === 0 && now >= start && now <= end) {
          isFreeNow = true;
          endDate = offer.endDate;
          break;
        }
      }
    }

    if (isFreeNow) {
      const slug = extractProductSlug(game);
      const rawDesc = (game.description || '').trim();
      const hasUsefulDesc = rawDesc.length > 25 && rawDesc.toLowerCase() !== (game.title || '').trim().toLowerCase();

      activeFreeGames.push({
        title: game.title,
        slug,
        id: game.id,
        endDate,
        overview: hasUsefulDesc ? rawDesc : '',
        genres: '',
        imageUrl: extractPosterImage(game.keyImages || []),
        fallbackImageUrl: '',
        originalPriceFmt: game.price?.totalPrice?.fmtPrice?.originalPrice || '',
        url: slug ? `https://store.epicgames.com/en-US/p/${slug}` : null
      });
    } else if (upcomingPromotionalOffers && upcomingPromotionalOffers.length > 0) {
      const upcoming = upcomingPromotionalOffers[0].promotionalOffers?.[0];
      if (upcoming && upcoming.discountSetting?.discountPercentage === 0) {
        upcomingGames.push({
          title: game.title,
          startDate: upcoming.startDate,
          endDate: upcoming.endDate
        });
      }
    }
  }

  return { activeFreeGames, upcomingGames };
}

/**
 * 2. FETCH CURRENT FREE GAMES (Fast Axios first, Playwright browser fallback)
 */
async function fetchFreeGamesDetailed() {
  console.log('[API] Querying Epic Games Store for free promotions...');
  const url = 'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=en-US&country=IN&allowCountries=IN';

  // Fast direct API path (~1 second)
  try {
    const res = await axios.get(url, { timeout: 15000 });
    if (res.data?.data?.Catalog?.searchStore?.elements) {
      const parsed = parseFreeGamesResponse(res.data);
      await Promise.all(parsed.activeFreeGames.map(enrichGameMetadata));
      console.log(`[API] Found ${parsed.activeFreeGames.length} active free title(s):`);
      parsed.activeFreeGames.forEach(g => console.log(` - 🎁 ${g.title} (${g.url || 'No URL slug'})`));
      return parsed;
    }
  } catch (err) {
    console.warn(`[API] Direct API fetch failed (${err.message}), trying browser fallback...`);
  }

  // Fallback via browser session
  let handle = null;
  try {
    handle = await openAccountContext(1, { headlessOverride: true });
    if (handle.missing) {
      console.error('[API] Cannot run browser fallback without session.');
      return { activeFreeGames: [], upcomingGames: [] };
    }
    const page = await handle.context.newPage();
    await safeGoto(page, url);
    await page.waitForTimeout(3000);
    const bodyText = await page.locator('body').innerText();
    const responseData = JSON.parse(bodyText);
    const parsed = parseFreeGamesResponse(responseData);
    await Promise.all(parsed.activeFreeGames.map(enrichGameMetadata));

    console.log(`[API] Found ${parsed.activeFreeGames.length} active free title(s):`);
    parsed.activeFreeGames.forEach(g => console.log(` - 🎁 ${g.title} (${g.url || 'No URL slug'})`));
    return parsed;
  } catch (err) {
    console.error(`[API] Failed to fetch free games promotions: ${err.message}`);
    return { activeFreeGames: [], upcomingGames: [] };
  } finally {
    if (handle && handle.close) await handle.close();
  }
}

async function fetchFreeGames() {
  const { activeFreeGames } = await fetchFreeGamesDetailed();
  return activeFreeGames;
}

/**
 * Checks if CAPTCHA iframe is visible in page or checkout frame.
 */
async function isAnyCaptchaVisible(page, frameLocator) {
  const targets = [
    frameLocator.locator(selectors.cloudflareTurnstileIframe),
    page.locator(selectors.cloudflareTurnstileIframe),
    frameLocator.locator(selectors.hcaptchaIframe),
    page.locator(selectors.hcaptchaIframe),
    page.locator('iframe[src*="hcaptcha.com"]')
  ];
  for (const loc of targets) {
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      if (await loc.nth(i).isVisible({ timeout: 500 }).catch(() => false)) {
        return true;
      }
    }
  }
  return page.frames().some(f => {
    const u = f.url();
    return u.includes('hcaptcha.com') && u.includes('frame=challenge');
  });
}

/**
 * Reliably polls for checkout CTA buttons ("Add to library" / "Place Order")
 * without Promise.race early-rejection bugs when iframes attach/detach.
 */
async function waitForCheckoutButton(page, frameLocator, { timeoutMs = 25000, stopOnCaptcha = false, logCountdown = false } = {}) {
  const directAddToLibrary = page.locator('button').filter({ hasText: /Add to library/i }).first();
  const directPlaceOrder = page.locator('button').filter({ hasText: /Place Order/i }).first();
  const placeOrderButton = frameLocator.locator(selectors.placeOrderButton).filter({ hasText: new RegExp(selectors.placeOrderTextPattern, 'i') }).first();
  const mainPlaceOrder = page.locator(selectors.placeOrderButton).filter({ hasText: new RegExp(selectors.placeOrderTextPattern, 'i') }).first();

  const deadline = Date.now() + timeoutMs;
  let elapsedSec = 0;

  while (Date.now() < deadline) {
    if (await directAddToLibrary.isVisible().catch(() => false)) {
      return { button: directAddToLibrary, source: '"Add to library" button on page' };
    }
    if (await directPlaceOrder.isVisible().catch(() => false)) {
      return { button: directPlaceOrder, source: '"Place Order" button on page' };
    }
    if (await placeOrderButton.isVisible().catch(() => false)) {
      return { button: placeOrderButton, source: 'checkout button inside iframe' };
    }
    if (await mainPlaceOrder.isVisible().catch(() => false)) {
      return { button: mainPlaceOrder, source: 'checkout button on main page' };
    }

    if (stopOnCaptcha && await isAnyCaptchaVisible(page, frameLocator)) {
      return { button: null, captchaDetected: true };
    }

    await page.waitForTimeout(1000);
    elapsedSec++;
    if (logCountdown && elapsedSec % 15 === 0) {
      const remaining = Math.max(0, Math.round((deadline - Date.now()) / 1000));
      if (remaining > 0) console.log(`⏳ Waiting for you to solve Captcha in Chrome... (${remaining}s left)`);
    }
  }

  return { button: null, captchaDetected: false };
}

/**
 * 3. CLAIM AUTOMATION FOR A SPECIFIC ACCOUNT
 */
async function claimGamesForAccount(accountNum, freeGames) {
  const accountLabel = getAccountLabel(accountNum);
  const report = {
    accountNum,
    accountLabel,
    accountName: `Account ${accountNum}`,
    status: 'ACTIVE',
    note: '',
    games: []
  };

  let handle;
  try {
    handle = await openAccountContext(accountNum);
  } catch (err) {
    report.status = 'NEEDS LOGIN';
    report.note = `Browser init error: ${err.message}`;
    return report;
  }

  if (handle.missing) {
    console.log(`\n⚠️ Account ${accountNum} (${accountLabel}) has no login session saved!`);
    await sheetSync.updateAccountStatus(accountNum, 'NEEDS LOGIN', 'Not Connected');
    report.status = 'NEEDS LOGIN';
    report.note = 'No session saved yet. Login via Login-Accounts.bat first.';
    return report;
  }

  console.log(`\n======================================================`);
  console.log(`⚡ RUNNING AUTO-CLAIMER: ACCOUNT ${accountNum} (${accountLabel}) [${handle.mode}]`);
  console.log(`======================================================`);

  const { context } = handle;

  try {
    const page = await context.newPage();

    // Verify & sync Store SSO login (auto-clicks "Welcome back" card if needed)
    const sso = await sessionManager.ensureStoreLoggedIn(page, accountLabel);
    if (!sso.loggedIn) {
      console.log(`❌ Account ${accountNum} (${accountLabel}) is NOT logged in.`);
      sendWindowsToast(`Epic Games Account ${accountNum}`, `Login required! Run Login-Accounts.bat.`);
      await sheetSync.updateAccountStatus(accountNum, 'NEEDS LOGIN', 'Not Connected');
      report.status = 'NEEDS LOGIN';
      report.note = 'Session expired or not logged in. Run Login-Accounts.bat.';
      return report;
    }

    report.accountName = sso.displayName || accountLabel;
    console.log(`[Logged In] Store SSO active (${report.accountName})`);
    await sheetSync.updateAccountStatus(accountNum, 'ACTIVE', report.accountName);

    let gameIndex = 0;
    for (const game of freeGames) {
      if (!game.url) {
        console.log(`[Claim] Skipping '${game.title}' - Product page slug is missing.`);
        report.games.push({ title: game.title, url: '', status: 'FAILED', details: 'Missing store URL slug' });
        continue;
      }

      if (gameIndex > 0) {
        const betweenDelayMs = IS_CI ? 15000 : 30000;
        console.log(`\n[Claim] Pausing ${betweenDelayMs / 1000}s between games...`);
        await page.waitForTimeout(betweenDelayMs);
      }
      gameIndex++;

      console.log(`\n[Claiming] Navigating to: ${game.title} (${game.url})`);

      try {
        await safeGoto(page, game.url);
        await page.bringToFront().catch(() => {});

        if (page.url().includes('/id/login') || page.url().includes('login-check')) {
          console.log(`❌ Account ${accountNum} session has expired (redirected to login page).`);
          sendWindowsToast(`Epic Games Account ${accountNum}`, `Session expired. Manual login required!`);
          await sheetSync.logClaimAttempt(accountNum, game.title, 'FAILED', 'Session expired. Please run interactive login.');
          await sheetSync.updateAccountStatus(accountNum, 'NEEDS LOGIN', report.accountName);
          report.status = 'NEEDS LOGIN';
          report.games.push({ title: game.title, url: game.url, status: 'NEEDS LOGIN', details: 'Session expired' });
          continue;
        }

        await page.waitForTimeout(6000);

        // Bypass Age Gate only if button is visible AND enabled (short 4s timeout)
        try {
          const ageGateButton = page.locator(selectors.ageGateButton);
          if ((await ageGateButton.count()) > 0 && await ageGateButton.first().isVisible({ timeout: 2500 })) {
            if (await ageGateButton.first().isEnabled({ timeout: 1000 }).catch(() => false)) {
              console.log(`[AgeGate] Clicking 'Continue'...`);
              await ageGateButton.first().click({ force: true, timeout: 4000 });
              await page.waitForTimeout(2500);
            }
          }
        } catch (err) {
          console.log(`[AgeGate] Skip: ${err.message}`);
        }

        // Accept Cookie Consent banners if present
        try {
          const cookieButton = page.locator(selectors.cookieConsentButton);
          if ((await cookieButton.count()) > 0 && await cookieButton.first().isVisible({ timeout: 1500 })) {
            await cookieButton.first().click({ force: true, timeout: 3000 });
            await page.waitForTimeout(1000);
          }
        } catch {
          // Ignore
        }

        const inLibraryLocator = page.locator(selectors.inLibrarySelector).filter({ hasText: new RegExp(selectors.inLibraryTextPattern, 'i') });
        const getButton = page.locator('button, [role="button"]')
          .filter({ hasText: new RegExp(selectors.getGameTextPattern, 'i') })
          .or(page.locator(selectors.purchaseCtaButton));

        // Wait up to 20s for React hydration to render either "In Library" or "Get" button
        await Promise.race([
          inLibraryLocator.first().waitFor({ state: 'visible', timeout: 20000 }),
          getButton.first().waitFor({ state: 'visible', timeout: 20000 })
        ]).catch(() => {});

        const isAlreadyOwned = (await inLibraryLocator.count()) > 0 && await inLibraryLocator.first().isVisible().catch(() => false);

        if (isAlreadyOwned) {
          console.log(`🎉 '${game.title}' is ALREADY IN LIBRARY.`);
          await sheetSync.logClaimAttempt(accountNum, game.title, 'ALREADY OWNED', 'Already present in your Epic Games Library.');
          report.games.push({ title: game.title, url: game.url, status: 'ALREADY OWNED', details: 'Already in Library' });
          continue;
        }

        const isGetVisible = (await getButton.count()) > 0 && await getButton.first().isVisible().catch(() => false);
        if (!isGetVisible) {
          const turnstileProduct = page.locator(selectors.cloudflareTurnstileIframe);
          if ((await turnstileProduct.count()) > 0 && await turnstileProduct.first().isVisible({ timeout: 2000 }).catch(() => false)) {
            if (!IS_CI) {
              console.log(`\n🔔 [Security] Cloudflare Turnstile detected! Solve in Chrome window (60s)...`);
              sendWindowsToast(`Epic Games Account ${accountNum}`, `Cloudflare Captcha detected! Please solve.`);
              await getButton.first().waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
            } else {
              console.warn(`[Security] Cloudflare Turnstile detected in Cloud mode.`);
            }
          }
        }

        const btnText = await getButton.first().innerText().catch(() => '');
        if (btnText.match(new RegExp(selectors.inLibraryTextPattern, 'i'))) {
          console.log(`🎉 '${game.title}' is ALREADY IN LIBRARY (button: "${btnText}").`);
          await sheetSync.logClaimAttempt(accountNum, game.title, 'ALREADY OWNED', 'Already present in your Epic Games Library.');
          report.games.push({ title: game.title, url: game.url, status: 'ALREADY OWNED', details: 'Already in Library' });
          continue;
        }

        if (!btnText.match(/Get|GET|Free|FREE/i)) {
          console.log(`⚠️ '${game.title}' button text is "${btnText}". Skipping.`);
          const detail = `Button shows '${btnText || 'unavailable'}'`;
          await sheetSync.logClaimAttempt(accountNum, game.title, 'FAILED', detail);
          report.games.push({ title: game.title, url: game.url, status: 'FAILED', details: detail });
          continue;
        }

        console.log(`[Action] Waiting for 'GET' button to become clickable...`);
        for (let t = 0; t < 10; t++) {
          if (await getButton.first().isEnabled().catch(() => false)) break;
          await page.waitForTimeout(1000);
        }

        console.log(`[Action] Clicking 'GET' button to load checkout...`);
        try {
          await getButton.first().click({ timeout: 10000 });
        } catch {
          await getButton.first().click({ force: true, timeout: 10000 });
        }

        // Handle "Welcome back" switch-account confirmation screen if Epic shows it after clicking GET
        await page.waitForTimeout(2500);
        if (page.url().includes('switch-account')) {
          const card = page.locator('[data-testid="modal-content"] a, [data-testid="modal-content"] [role="button"], [data-testid="modal-content"] li').first();
          if (await card.isVisible({ timeout: 4000 }).catch(() => false)) {
            console.log(`[SSO] "Welcome back" confirmation screen detected. Clicking account card...`);
            await card.click();
            await page.waitForURL(url => url.toString().includes('store.epicgames.com'), { timeout: 20000 }).catch(() => {});
            await page.waitForTimeout(2500);
          }
        }

        // Check if clicking GET redirected straight to login (expired session!)
        if (page.url().includes('/id/login') || (await page.locator('input[type="email"], #email').isVisible({ timeout: 1500 }).catch(() => false))) {
          console.log(`❌ Account ${accountNum} prompted for Sign-In after clicking GET! Session expired.`);
          await sheetSync.logClaimAttempt(accountNum, game.title, 'FAILED', 'Session expired — login required.');
          await sheetSync.updateAccountStatus(accountNum, 'NEEDS LOGIN', report.accountName);
          report.status = 'NEEDS LOGIN';
          report.games.push({ title: game.title, url: game.url, status: 'NEEDS LOGIN', details: 'Session expired (Sign-in prompt)' });
          continue;
        }

        console.log(`[Checkout] Waiting for checkout button (Add to library / Place Order)...`);
        const frameLocator = page.frameLocator(selectors.checkoutIframe);

        let activeOrderButton = null;
        const firstWait = await waitForCheckoutButton(page, frameLocator, {
          timeoutMs: 25000,
          stopOnCaptcha: true,
          logCountdown: false
        });

        if (firstWait.button) {
          activeOrderButton = firstWait.button;
          console.log(`[Checkout] ✅ Found ${firstWait.source}.`);
        } else if (firstWait.captchaDetected) {
          console.log(`[Checkout] Captcha detected early before checkout button.`);
        } else {
          console.log(`[Checkout] Timeout waiting for checkout button (25s). Checking login/captcha...`);
        }

        // Re-check for login prompt inside checkout overlay or iframe
        const loginEmailVisible = await page.locator('input[type="email"], #email, text="Sign in to Epic Games"').isVisible({ timeout: 1000 }).catch(() => false);
        if (!activeOrderButton && loginEmailVisible) {
          console.log(`❌ Account ${accountNum} session expired (Sign-in dialog shown).`);
          await sheetSync.logClaimAttempt(accountNum, game.title, 'FAILED', 'Session expired — login required.');
          await sheetSync.updateAccountStatus(accountNum, 'NEEDS LOGIN', report.accountName);
          report.status = 'NEEDS LOGIN';
          report.games.push({ title: game.title, url: game.url, status: 'NEEDS LOGIN', details: 'Session expired (Sign-in dialog)' });
          continue;
        }

        if (!activeOrderButton) {
          const errPath = path.join(__dirname, `checkout_error_account_${accountNum}.png`);
          await page.screenshot({ path: errPath }).catch(() => {});

          const captchaVisible = firstWait.captchaDetected || (await isAnyCaptchaVisible(page, frameLocator));
          if (captchaVisible && !IS_CI) {
            console.log(`\n🔔 [Security] Captcha challenge detected! Please solve the puzzle in Chrome within 90s...`);
            sendWindowsToast(`Epic Games Account ${accountNum}`, `Checkout Captcha detected! Please solve in Chrome.`);
            const captchaWait = await waitForCheckoutButton(page, frameLocator, {
              timeoutMs: 90000,
              stopOnCaptcha: false,
              logCountdown: true
            });
            if (captchaWait.button) {
              activeOrderButton = captchaWait.button;
              console.log(`[Checkout] ✅ Captcha solved! Found ${captchaWait.source}.`);
            }
          }
        }

        if (!activeOrderButton) {
          const captchaVisible = await isAnyCaptchaVisible(page, frameLocator);
          const details = captchaVisible
            ? 'Blocked by hCaptcha/Cloudflare puzzle (needs manual solve).'
            : 'Checkout button timed out (possible expired session or UI change).';
          await sheetSync.logClaimAttempt(accountNum, game.title, 'FAILED', details);
          report.games.push({ title: game.title, url: game.url, status: 'FAILED', details });
          continue;
        }

        console.log(`[Action] Placing free order...`);
        await activeOrderButton.click({ force: true, delay: 15 });

        const agreeButton = page.locator(selectors.checkoutAgreeButton);
        if ((await agreeButton.count()) > 0 && await agreeButton.first().isVisible({ timeout: 4000 }).catch(() => false)) {
          console.log(`[Checkout] Terms popup detected. Clicking Agree...`);
          await agreeButton.first().click({ force: true });
        }

        await page.waitForTimeout(4000);
        if ((await isAnyCaptchaVisible(page, frameLocator)) && !IS_CI) {
          console.log(`\n🔔 [Security] Post-payment captcha detected! Solve within 60s...`);
          sendWindowsToast(`Epic Games Account ${accountNum}`, `Post-payment captcha detected! Solution required.`);
          await page.waitForFunction(() => {
            const text = document.body.innerText;
            return text.includes("It's all yours") || text.includes('Thank You') || text.includes('Thank you') || !window.location.href.includes('purchase');
          }, { timeout: 60000 }).catch(() => {});
        }

        let orderConfirmed = false;
        try {
          await page.waitForFunction(() => {
            const text = document.body.innerText;
            return text.includes("It's all yours") || text.includes('Thank You') || text.includes('Thank you') || /\bIn Library\b/i.test(text);
          }, { timeout: 25000 });
          orderConfirmed = true;
          console.log(`[Checkout] ✅ Order confirmed ("It's all yours" / In Library)!`);
        } catch {
          console.log(`[Checkout] Reloading product page to verify library status...`);
        }

        await safeGoto(page, game.url);
        await page.waitForTimeout(5000);
        const doubleCheckOwned = (await inLibraryLocator.count()) > 0 && await inLibraryLocator.first().isVisible().catch(() => false);

        if (doubleCheckOwned || orderConfirmed) {
          console.log(`🎉 SUCCESS! '${game.title}' CLAIMED SUCCESSFULLY!`);
          await sheetSync.logClaimAttempt(accountNum, game.title, 'CLAIMED', 'Game successfully claimed and added to library!');
          report.games.push({ title: game.title, url: game.url, status: 'CLAIMED', details: 'Claimed & added to library' });
        } else {
          console.warn(`[Warning] Could not verify '${game.title}' in library after checkout.`);
          await sheetSync.logClaimAttempt(accountNum, game.title, 'FAILED', 'Checkout submitted but In Library status not confirmed.');
          report.games.push({ title: game.title, url: game.url, status: 'FAILED', details: 'Ownership could not be confirmed after checkout' });
        }
      } catch (err) {
        console.error(`❌ Unexpected error claiming '${game.title}':`, err.message);
        await sheetSync.logClaimAttempt(accountNum, game.title, 'FAILED', `Error: ${err.message}`);
        report.games.push({ title: game.title, url: game.url, status: 'FAILED', details: err.message.slice(0, 120) });
      }
    }
  } finally {
    console.log(`[Browser] Closing session for Account ${accountNum}...`);
    await handle.close();
  }

  return report;
}

/**
 * Checks login status across all configured accounts (for Telegram /status button).
 */
async function checkAccountsStatus() {
  sessionManager.restoreCloudSessionsFromEnv();
  const results = [];

  for (let i = 1; i <= ACCOUNTS_COUNT; i++) {
    const label = getAccountLabel(i);
    let handle;
    try {
      handle = await openAccountContext(i, { headlessOverride: true });
      if (handle.missing) {
        results.push({ accountNum: i, label, loggedIn: false, displayName: 'No session' });
        continue;
      }
      const page = await handle.context.newPage();
      const sso = await sessionManager.ensureStoreLoggedIn(page, label);
      results.push({
        accountNum: i,
        label,
        loggedIn: sso.loggedIn,
        displayName: sso.loggedIn ? sso.displayName : 'Expired / Logged out'
      });
    } catch (err) {
      results.push({ accountNum: i, label, loggedIn: false, displayName: `Error: ${err.message.slice(0, 40)}` });
    } finally {
      if (handle && handle.close) await handle.close();
    }
  }
  return results;
}

/**
 * 4. GLOBAL CLAIMS FOR ALL ACCOUNTS + CONSOLIDATED TELEGRAM REPORT
 */
async function runClaimsForAllAccounts({ source = 'local', sendTelegram = true } = {}) {
  console.log('\n🛡️ STARTING AUTOMATIC CLAIMS PROCESS FOR ALL EPIC IDs');
  console.log('------------------------------------------------------');

  sessionManager.restoreCloudSessionsFromEnv();
  cleanupOldScreenshots();

  const { activeFreeGames, upcomingGames } = await fetchFreeGamesDetailed();
  const accountsReport = [];

  if (activeFreeGames.length === 0) {
    console.log('[API] No active free games found today.');
  } else {
    for (let i = 1; i <= ACCOUNTS_COUNT; i++) {
      try {
        if (i > 1) {
          const cooldownMs = IS_CI ? 10000 : 20000;
          console.log(`\n🛡️ [Cooldown] Pausing ${cooldownMs / 1000}s between accounts...`);
          await new Promise(resolve => setTimeout(resolve, cooldownMs));
        }
        const acctReport = await claimGamesForAccount(i, activeFreeGames);
        accountsReport.push(acctReport);
      } catch (err) {
        console.error(`[Error] Global claim failed for Account ${i}:`, err.message);
        accountsReport.push({
          accountNum: i,
          accountLabel: getAccountLabel(i),
          accountName: `Account ${i}`,
          status: 'FAILED',
          note: err.message,
          games: []
        });
      }
    }
  }

  const summary = {
    source: IS_CI ? 'cloud' : source,
    freeGames: activeFreeGames,
    upcomingGames,
    accountsReport,
    finishedAt: new Date()
  };

  if (sendTelegram) {
    await telegramBot.sendClaimReport(summary);
  }

  console.log('\n🛡️ AUTO-CLAIM COMPLETE!');
  return summary;
}

module.exports = {
  runInteractiveLogin,
  fetchFreeGames,
  fetchFreeGamesDetailed,
  claimGamesForAccount,
  checkAccountsStatus,
  runClaimsForAllAccounts
};
