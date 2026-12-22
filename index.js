process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const cron = require('node-cron');
const claimer = require('./claimer');
const sheetSync = require('./sheetSync');
const listener = require('./listener');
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
const SCHEDULE = config.checkSchedule || '0 10 * * *'; // Default 10:00 AM daily

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ? args[0].toLowerCase() : 'help';

  console.log(`🛡️  AEGIS FREEBIES - EPIC STORE AUTO-CLAIMER ENGINE  🛡️`);
  console.log(`======================================================`);

  switch (command) {
    case 'login': {
      const acctNum = parseInt(args[1], 10);
      if (isNaN(acctNum) || acctNum < 1 || acctNum > ACCOUNTS_COUNT) {
        console.log(`❌ Please specify a valid account number (1 to ${ACCOUNTS_COUNT}).`);
        console.log(`👉 Example: node index.js login 1`);
        process.exit(1);
      }
      await claimer.runInteractiveLogin(acctNum);
      break;
    }

    case 'claim': {
      await claimer.runClaimsForAllAccounts({ source: process.env.CI === 'true' ? 'cloud' : 'local', sendTelegram: true });
      break;
    }

    case 'export-sessions': {
      const res = await sessionManager.exportSessionsForCloud(ACCOUNTS_COUNT, config.accountLabels || {});
      if (!res.ok) process.exit(1);
      break;
    }

    case 'restore-sessions': {
      const ok = sessionManager.restoreCloudSessionsFromEnv();
      if (!ok) {
        console.error('❌ EPIC_SESSIONS_B64 is empty or invalid.');
        process.exit(1);
      }
      break;
    }

    case 'telegram-test': {
      const chatId = await telegramBot.ensureChatId();
      if (!chatId) {
        console.log('❌ Telegram Chat ID not detected yet!');
        console.log('👉 Open Telegram -> search @my_epic_freebies_bot -> tap START (/start), then re-run this command.');
        process.exit(1);
      }
      const ok = await telegramBot.sendWelcomeMenu(chatId);
      if (ok) {
        console.log(`✅ Welcome menu with buttons sent to Telegram Chat ID: ${chatId}`);
      } else {
        process.exit(1);
      }
      break;
    }

    case 'telegram-bot': {
      await telegramBot.startTelegramBot({
        runClaims: claimer.runClaimsForAllAccounts,
        fetchFreeGames: claimer.fetchFreeGamesDetailed,
        checkAccountsStatus: claimer.checkAccountsStatus
      });
      break;
    }

    case 'test-sync': {
      console.log(`[Test] Sending mock data to Google Sheets Web App...`);
      if (!config.googleSheetWebAppUrl) {
        console.log(`❌ Error: 'googleSheetWebAppUrl' is not set in config.json!`);
        process.exit(1);
      }
      const statusSuccess = await sheetSync.updateAccountStatus(1, 'ACTIVE', 'TestProfileName');
      if (statusSuccess) {
        console.log(`✅ SUCCESS! Google Sheet Dashboard updated Account 1 status to ACTIVE.`);
        const claimSuccess = await sheetSync.logClaimAttempt(1, 'Aegis Freebies Setup Tool', 'CLAIMED', 'Mock claim generated to test end-to-end sync.');
        if (claimSuccess) {
          console.log(`✅ SUCCESS! Logged mock claim to 'Claim History' tab.`);
        } else {
          console.log(`❌ Failed to log claim. Check Apps Script logs.`);
        }
      } else {
        console.log(`❌ Failed to update status. Check Apps Script deployment settings.`);
      }
      break;
    }

    case 'listener': {
      await listener.startListener();
      break;
    }

    case 'schedule': {
      console.log(`⏰ Scheduler mode active. Schedule: "${SCHEDULE}" (Asia/Kolkata)`);
      cron.schedule(SCHEDULE, async () => {
        console.log(`\n⏰ Cron Triggered: Running scheduled Epic Games Store claimer...`);
        await claimer.runClaimsForAllAccounts({ source: 'schedule', sendTelegram: true });
      }, { timezone: 'Asia/Kolkata' });
      break;
    }

    case 'help':
    default: {
      showHelp();
      break;
    }
  }
}

function showHelp() {
  console.log(`Usage: node index.js <command> [arguments]\n`);
  console.log(`Available Commands:`);
  console.log(`  claim              Claim free games across all accounts + send Telegram report.`);
  console.log(`  telegram-bot       Start interactive Telegram Bot (@my_epic_freebies_bot) with buttons.`);
  console.log(`  telegram-test      Auto-detect Chat ID and send interactive Telegram button menu.`);
  console.log(`  export-sessions    Export logged-in Epic sessions to cloud-sessions-secret.txt (GitHub Secrets).`);
  console.log(`  restore-sessions   Restore sessions from EPIC_SESSIONS_B64 env var (used in Cloud).`);
  console.log(`  login <number>     Log in to an Epic Games account (1-${ACCOUNTS_COUNT}).`);
  console.log(`  listener           Start Google Sheet trigger listener.`);
  console.log(`  schedule           Start daily 10:00 AM IST scheduler.`);
  console.log(`  test-sync          Test Google Sheet Web App sync.`);
  console.log(`======================================================`);
}

main().catch(err => {
  console.error('[Error] Fatal error in execution:', err.message);
  process.exit(1);
});
