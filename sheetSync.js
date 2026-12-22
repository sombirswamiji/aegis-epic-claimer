process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// Load configurations
let config = {};
const configPath = path.join(__dirname, 'config.json');
try {
  if (fs.existsSync(configPath)) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
} catch (err) {
  console.error('[Config] Failed to load config.json:', err.message);
}

const WEBAPP_URL = config.googleSheetWebAppUrl || '';
const DISCORD_WEBHOOK = config.discordWebhookUrl || '';

/**
 * Sends a POST request to the Google Sheets Apps Script Web App
 */
async function sendToSheet(payload) {
  if (process.env.DISABLE_SHEET_SYNC === 'true') {
    return false;
  }
  if (!WEBAPP_URL) {
    console.log(`[SheetSync] [Disabled] Google Sheet Web App URL not configured. Action skipped: ${payload.action}`);
    return false;
  }

  try {
    const response = await axios.post(WEBAPP_URL, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 30000 // 30 seconds timeout
    });

    if (response.data && response.data.status === 'success') {
      return true;
    } else {
      console.warn('[SheetSync] Sync failed with response:', response.data);
      return false;
    }
  } catch (err) {
    console.error(`[SheetSync] Network error syncing with Google Sheets: ${err.message}`);
    return false;
  }
}

/**
 * Sends an alert to Discord Webhook
 */
async function sendDiscordAlert(accountNum, gameTitle, status) {
  if (!DISCORD_WEBHOOK) return;

  let color = 16711680; // Red for Error/default
  let statusEmoji = '❌';

  if (status === 'CLAIMED') {
    color = 1091329; // Deep Emerald Green (hex: #10B981 -> 1091329 decimal)
    statusEmoji = '🎉 [NEW FREE GAME CLAIMED]';
  } else if (status === 'ALREADY OWNED') {
    color = 16766464; // Amber Yellow (hex: #F59E0B -> 16766464 decimal)
    statusEmoji = '✅ [Already in Library]';
  }

  const embed = {
    title: `${statusEmoji} ${gameTitle}`,
    description: `Automatically claimed on **Account ${accountNum}** via Aegis Freebies.`,
    color: color,
    fields: [
      {
        name: 'Account',
        value: `Epic ID ${accountNum}`,
        inline: true
      },
      {
        name: 'Status',
        value: status,
        inline: true
      }
    ],
    timestamp: new Date().toISOString(),
    footer: {
      text: '🛡️ Aegis Freebies Auto-Claimer System'
    }
  };

  try {
    await axios.post(DISCORD_WEBHOOK, { embeds: [embed] });
  } catch (err) {
    console.error(`[DiscordAlert] Failed to send webhook: ${err.message}`);
  }
}

/**
 * Updates the connection status of an Epic Account on the sheet
 * @param {number} accountNum 
 * @param {string} status 'ACTIVE' | 'NEEDS LOGIN'
 * @param {string} accountName 
 */
async function updateAccountStatus(accountNum, status, accountName = 'Not Connected') {
  console.log(`[Status] Account ${accountNum} status updated to: ${status} (${accountName})`);
  return await sendToSheet({
    action: 'update_status',
    accountNum,
    status: status.toUpperCase(),
    accountName
  });
}

/**
 * Logs a claim attempt to the sheet and triggers Discord notifications
 * @param {number} accountNum 
 * @param {string} gameTitle 
 * @param {string} status 'CLAIMED' | 'ALREADY OWNED' | 'FAILED'
 * @param {string} details 
 */
async function logClaimAttempt(accountNum, gameTitle, status, details = '') {
  const cleanStatus = status.toUpperCase();
  console.log(`[ClaimLog] Account ${accountNum} -> ${gameTitle}: ${cleanStatus} (${details})`);
  
  // 1. Sync to Google Sheets
  const sheetSuccess = await sendToSheet({
    action: 'log_claim',
    accountNum,
    gameTitle,
    status: cleanStatus,
    details
  });

  // 2. Notify on Discord if successful/new
  if (cleanStatus === 'CLAIMED') {
    await sendDiscordAlert(accountNum, gameTitle, cleanStatus);
  }

  return sheetSuccess;
}

module.exports = {
  updateAccountStatus,
  logClaimAttempt
};
