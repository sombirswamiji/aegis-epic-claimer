process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const claimer = require('./claimer');

// ============================================================
//  AEGIS FREEBIES - GOOGLE SHEET TRIGGER LISTENER
// ============================================================
//  This listener polls the Google Sheets Web App every N
//  seconds for a trigger signal set by the Sheet button.
//  When it sees state = PENDING, it fires the auto-claimer.
// ============================================================

// Load config
let config = {};
const configPath = path.join(__dirname, 'config.json');
try {
  if (fs.existsSync(configPath)) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
} catch (err) {
  console.error('[Listener] Failed to load config.json:', err.message);
}

const WEBAPP_URL = config.googleSheetWebAppUrl || '';
const POLL_INTERVAL_MS = (config.listenerPollIntervalSeconds || 20) * 1000;

let isClaimRunning = false;
let pollCount = 0;

// ============================================================
//  HELPERS
// ============================================================

function timestamp() {
  return new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });
}

function log(msg) {
  console.log(`[${timestamp()}] ${msg}`);
}

/**
 * Fetch current trigger state from Google Sheets Web App
 */
async function getTriggerState() {
  if (!WEBAPP_URL) return null;
  try {
    const url = `${WEBAPP_URL}?action=get_trigger`;
    const response = await axios.get(url, { timeout: 15000 });
    if (response.data && response.data.triggerState) {
      return response.data;
    }
    return null;
  } catch (err) {
    log(`[Poll] Warning: Could not reach Google Sheets: ${err.message}`);
    return null;
  }
}

/**
 * Update the trigger state in Google Sheets
 */
async function setTriggerState(newState, details = '') {
  if (!WEBAPP_URL) return;
  try {
    await axios.post(WEBAPP_URL, {
      action: 'reset_trigger',
      triggerState: newState,
      details
    }, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 15000
    });
  } catch (err) {
    log(`[State] Warning: Could not update trigger state to '${newState}': ${err.message}`);
  }
}

// ============================================================
//  MAIN POLLING LOOP
// ============================================================

async function poll() {
  pollCount++;

  // Show a heartbeat every 5 polls (every 100 seconds by default)
  if (pollCount % 5 === 0) {
    log(`[Heartbeat] Listener alive — poll #${pollCount}. Status: ${isClaimRunning ? '🔄 RUNNING' : '✅ IDLE'}`);
  }

  if (isClaimRunning) {
    // Don't double-trigger while a claim run is in progress
    return;
  }

  const state = await getTriggerState();
  if (!state) return;

  if (state.triggerState === 'PENDING') {
    log(`\n⚡ [TRIGGER DETECTED] Google Sheet trigger is PENDING!`);
    log(`[Trigger] Triggered by: ${state.lastTriggeredBy || 'Google Sheet'}`);
    log(`[Trigger] Triggered at: ${state.lastTriggered || 'Unknown'}`);
    log(`[Trigger] Starting auto-claimer now...\n`);

    isClaimRunning = true;

    // Immediately mark as RUNNING so Sheet shows live status
    await setTriggerState('RUNNING', 'Listener picked up trigger. Claimer starting...');

    try {
      await claimer.runClaimsForAllAccounts();
      log(`\n✅ [COMPLETE] All claims finished successfully!`);
      await setTriggerState('IDLE', `Claim run completed at ${timestamp()}`);
    } catch (err) {
      log(`\n❌ [ERROR] Claim run failed: ${err.message}`);
      await setTriggerState('IDLE', `Claim run failed: ${err.message}`);
    } finally {
      isClaimRunning = false;
    }
  }
}

// ============================================================
//  STARTUP
// ============================================================

async function startListener() {
  console.log('');
  console.log('🛡️  AEGIS FREEBIES - GOOGLE SHEET TRIGGER LISTENER  🛡️');
  console.log('======================================================');

  if (!WEBAPP_URL) {
    console.error('❌ Error: googleSheetWebAppUrl is not set in config.json!');
    console.error('👉 Please set your Google Sheets Web App URL first.');
    process.exit(1);
  }

  console.log(`✅ Google Sheets Web App URL configured.`);
  console.log(`⏱️  Poll interval: every ${POLL_INTERVAL_MS / 1000} seconds`);
  console.log(`\n📋 HOW TO USE:`);
  console.log(`   1. Open your Google Sheet.`);
  console.log(`   2. Click the "🛡️ Aegis Claimer" menu (top menu bar).`);
  console.log(`   3. Click "⚡ Trigger Claim Now".`);
  console.log(`   4. Within ${POLL_INTERVAL_MS / 1000}s, this listener will pick it up and start claiming!`);
  console.log(`\n[Listener] Performing initial connection test...`);

  // Initial connection test
  const state = await getTriggerState();
  if (state) {
    console.log(`✅ Connection test PASSED! Current trigger state: ${state.triggerState || 'IDLE'}`);
    // Reset any stale PENDING/RUNNING states from a previous crash
    if (state.triggerState === 'RUNNING' || state.triggerState === 'PENDING') {
      log(`[Init] Stale '${state.triggerState}' state detected from last run. Resetting to IDLE...`);
      await setTriggerState('IDLE', 'Listener restarted — state reset.');
    }
  } else {
    console.error(`❌ Connection test FAILED. Could not reach Google Sheets Web App.`);
    console.error(`   Check your internet connection and config.json URL.`);
    process.exit(1);
  }

  console.log(`\n🟢 Listener is now ACTIVE. Watching for trigger signals...`);
  console.log(`   Press Ctrl+C to stop.\n`);

  // Announce to Google Sheet that listener is online
  await setTriggerState('IDLE', `Listener connected at ${timestamp()}`);

  // Start polling loop
  setInterval(poll, POLL_INTERVAL_MS);

  // Handle graceful shutdown
  process.on('SIGINT', async () => {
    console.log('\n\n[Listener] Shutting down...');
    await setTriggerState('IDLE', 'Listener stopped by user.');
    console.log('[Listener] Goodbye!');
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    await setTriggerState('IDLE', 'Listener process terminated.');
    process.exit(0);
  });
}

module.exports = { startListener };
