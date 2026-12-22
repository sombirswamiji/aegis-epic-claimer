process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const ENV_PATH = path.join(__dirname, '.env');
const CONFIG_PATH = path.join(__dirname, 'config.json');

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch {
    // Ignore parse errors
  }
  return {};
}

function getBotToken() {
  const cfg = loadConfig();
  return (process.env.TELEGRAM_BOT_TOKEN || cfg.telegramBotToken || '').trim();
}

function getChatId() {
  const cfg = loadConfig();
  return String(process.env.TELEGRAM_CHAT_ID || cfg.telegramChatId || '').trim();
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatIST(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  }) + ' IST';
}

function persistChatIdToEnv(chatId) {
  const idStr = String(chatId).trim();
  process.env.TELEGRAM_CHAT_ID = idStr;

  try {
    let content = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
    if (/^TELEGRAM_CHAT_ID=.*$/m.test(content)) {
      content = content.replace(/^TELEGRAM_CHAT_ID=.*$/m, `TELEGRAM_CHAT_ID=${idStr}`);
    } else {
      content = `${content.trimEnd()}\nTELEGRAM_CHAT_ID=${idStr}\n`;
    }
    fs.writeFileSync(ENV_PATH, content, 'utf8');
    console.log(`[Telegram] Saved TELEGRAM_CHAT_ID=${idStr} into .env`);
  } catch (err) {
    console.warn(`[Telegram] Could not save chatId to .env: ${err.message}`);
  }
}

async function tgApi(method, payload = null, timeoutMs = 20000) {
  const token = getBotToken();
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  }
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const res = payload
    ? await axios.post(url, payload, { timeout: timeoutMs })
    : await axios.get(url, { timeout: timeoutMs });
  return res.data;
}

async function ensureChatId() {
  const existing = getChatId();
  if (existing) return existing;

  try {
    const data = await tgApi('getUpdates', { limit: 20 });
    if (data.ok && Array.isArray(data.result) && data.result.length > 0) {
      for (let i = data.result.length - 1; i >= 0; i--) {
        const upd = data.result[i];
        const chatId = upd.message?.chat?.id || upd.callback_query?.message?.chat?.id;
        if (chatId) {
          persistChatIdToEnv(chatId);
          return String(chatId);
        }
      }
    }
  } catch (err) {
    console.warn(`[Telegram] Failed checking getUpdates for chatId: ${err.message}`);
  }

  return '';
}

function getMainMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🚀 Claim Games Now', callback_data: 'action:claim' },
        { text: '🎁 Today Free Games', callback_data: 'action:free' }
      ],
      [
        { text: '📊 Accounts Status', callback_data: 'action:status' }
      ]
    ]
  };
}

async function sendTelegramMessage(text, options = {}) {
  const token = getBotToken();
  if (!token) {
    console.log('[Telegram] Skipped: TELEGRAM_BOT_TOKEN not set.');
    return false;
  }

  const chatId = options.chatId || (await ensureChatId());
  if (!chatId) {
    console.log('[Telegram] Skipped: TELEGRAM_CHAT_ID not set yet. Send /start to @my_epic_freebies_bot first!');
    return false;
  }

  const safeText = String(text).length > 3950
    ? String(text).slice(0, 3900) + '\n\n<i>...truncated (too long)</i>'
    : String(text);

  try {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: safeText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: options.replyMarkup || undefined
    });
    return true;
  } catch (err) {
    console.error(`[Telegram] Failed to send message: ${err.response?.data?.description || err.message}`);
    return false;
  }
}

/**
 * Formats a rich Telegram photo caption (<= 1024 chars) with:
 * Game Name + Overview + Genre/Price + Expiry + Direct Claim Link.
 */
function buildGameShowcaseCaption(game) {
  const lines = [];
  lines.push(`🎮 <b>${escapeHtml(game.title)}</b>`);

  const pricePart = game.originalPriceFmt && game.originalPriceFmt !== '0'
    ? `💰 <b>FREE</b> <s>${escapeHtml(game.originalPriceFmt)}</s>`
    : `💰 <b>100% FREE</b>`;
  const endPart = game.endDate ? ` • ⏳ Ends ${escapeHtml(formatIST(game.endDate))}` : '';
  lines.push(`${pricePart}${endPart}`);

  if (game.genres) {
    lines.push(`🏷️ <b>Genre:</b> ${escapeHtml(game.genres)}`);
  }

  const rawOverview = (game.overview || '').trim();
  const overview = rawOverview.length > 420 ? `${rawOverview.slice(0, 417)}...` : rawOverview;
  if (overview) {
    lines.push('');
    lines.push(`📝 <b>Overview:</b>\n${escapeHtml(overview)}`);
  }

  if (game.url) {
    lines.push('');
    lines.push(`🔗 <b>Claim Link:</b> <a href="${escapeHtml(game.url)}">${escapeHtml(game.url)}</a>`);
  }

  return lines.join('\n').slice(0, 1000);
}

/**
 * Sends a rich Game Showcase Photo Card (Photo + Name + Overview + Direct Claim Button).
 */
async function sendGameShowcaseCard(game, chatId = null) {
  const targetChatId = chatId || (await ensureChatId());
  if (!targetChatId) return false;

  const caption = buildGameShowcaseCaption(game);
  const inlineButtons = [];
  const row = [];
  if (game.url) row.push({ text: '🔗 Claim Game Link', url: game.url });
  row.push({ text: '🚀 Auto-Claim Now', callback_data: 'action:claim' });
  inlineButtons.push(row);
  const replyMarkup = { inline_keyboard: inlineButtons };

  const photoCandidates = [game.imageUrl, game.fallbackImageUrl].filter(Boolean);
  for (const photoUrl of photoCandidates) {
    try {
      await tgApi('sendPhoto', {
        chat_id: targetChatId,
        photo: photoUrl,
        caption,
        parse_mode: 'HTML',
        reply_markup: replyMarkup
      });
      return true;
    } catch (err) {
      console.warn(`[Telegram] sendPhoto failed for ${photoUrl}: ${err.response?.data?.description || err.message}`);
    }
  }

  // Fallback to text card if photo URL couldn't be fetched by Telegram
  return await sendTelegramMessage(caption, { chatId: targetChatId, replyMarkup });
}

/**
 * Formats consolidated multi-account report.
 */
function formatClaimReport(summary) {
  const {
    source = 'local',
    freeGames = [],
    upcomingGames = [],
    accountsReport = [],
    finishedAt = new Date()
  } = summary;

  const modeBadge = process.env.CI === 'true' || source === 'cloud'
    ? '☁️ Cloud (GitHub Actions)'
    : '💻 Local PC';

  const lines = [];
  lines.push(`🛡️ <b>AEGIS FREEBIES — DAILY REPORT</b>`);
  lines.push(`🕒 ${escapeHtml(formatIST(finishedAt))}`);
  lines.push(`⚙️ Mode: <b>${escapeHtml(modeBadge)}</b>`);
  lines.push('');

  if (freeGames.length === 0) {
    lines.push('📭 <b>Active Free Games:</b> Koi naya active free game nahi mila.');
  } else {
    lines.push(`🎁 <b>Active Free Games (${freeGames.length}):</b>`);
    for (const g of freeGames) {
      const orig = g.originalPriceFmt && g.originalPriceFmt !== '0' ? ` (${escapeHtml(g.originalPriceFmt)} → FREE)` : ' (FREE)';
      const endInfo = g.endDate ? ` • Ends ${escapeHtml(formatIST(g.endDate))}` : '';
      if (g.url) {
        lines.push(`• <a href="${escapeHtml(g.url)}">${escapeHtml(g.title)}</a>${orig}${endInfo}`);
      } else {
        lines.push(`• <b>${escapeHtml(g.title)}</b>${orig}${endInfo}`);
      }
    }
  }

  let totalClaimed = 0;
  let totalOwned = 0;
  let totalFailed = 0;

  if (accountsReport.length > 0) {
    lines.push('');
    lines.push(`👥 <b>Account-Wise Claim Status:</b>`);

    for (const acct of accountsReport) {
      const labelPart = acct.accountLabel ? ` (${escapeHtml(acct.accountLabel)})` : '';
      const epicPart = acct.accountName && acct.accountName !== `Account ${acct.accountNum}`
        ? ` — <code>${escapeHtml(acct.accountName)}</code>`
        : '';

      lines.push('');
      lines.push(`<b>#${acct.accountNum}${labelPart}</b>${epicPart}`);

      if (acct.status === 'NEEDS LOGIN' && acct.games.length === 0) {
        lines.push(`  🔑 <b>NEEDS LOGIN</b> — ${escapeHtml(acct.note || 'Session expired / not logged in')}`);
        totalFailed++;
        continue;
      }

      if (acct.games.length === 0) {
        lines.push(`  ℹ️ ${escapeHtml(acct.note || 'No games processed')}`);
        continue;
      }

      for (const gr of acct.games) {
        let icon = '❌';
        if (gr.status === 'CLAIMED') {
          icon = '🎉';
          totalClaimed++;
        } else if (gr.status === 'ALREADY OWNED') {
          icon = '✅';
          totalOwned++;
        } else if (gr.status === 'NEEDS LOGIN') {
          icon = '🔑';
          totalFailed++;
        } else {
          totalFailed++;
        }

        const note = gr.status === 'FAILED' || gr.status === 'NEEDS LOGIN'
          ? ` — <i>${escapeHtml((gr.details || '').slice(0, 90))}</i>`
          : '';
        lines.push(`  ${icon} <b>${escapeHtml(gr.title)}</b>: ${escapeHtml(gr.status)}${note}`);
      }
    }
  }

  lines.push('');
  lines.push(`📊 <b>Summary:</b> 🎉 Claimed: <b>${totalClaimed}</b> | ✅ Owned: <b>${totalOwned}</b> | ❌ Failed/Login: <b>${totalFailed}</b>`);

  if (upcomingGames.length > 0) {
    lines.push('');
    lines.push(`⏳ <b>Coming Next:</b>`);
    for (const ug of upcomingGames.slice(0, 3)) {
      const starts = ug.startDate ? ` (${escapeHtml(formatIST(ug.startDate))})` : '';
      lines.push(`• ${escapeHtml(ug.title)}${starts}`);
    }
  }

  return lines.join('\n');
}

async function sendClaimReport(summary) {
  const chatId = await ensureChatId();
  if (!chatId) return false;

  // Send visual Photo + Overview + Claim Link card for every active free game first
  for (const game of (summary.freeGames || [])) {
    await sendGameShowcaseCard(game, chatId);
  }

  const message = formatClaimReport(summary);
  const sent = await sendTelegramMessage(message, {
    chatId,
    replyMarkup: getMainMenuKeyboard()
  });
  if (sent) {
    console.log('[Telegram] ✅ Game showcase cards & consolidated report sent to Telegram!');
  }
  return sent;
}

async function sendWelcomeMenu(chatId = null) {
  const text = [
    '🛡️ <b>Aegis Freebies Bot Connected!</b>',
    '',
    'Ab har roz aapko free games ka <b>Photo + Name + Overview + Claim Link</b> aur sabhi accounts ki consolidated report yahan Telegram par milegi.',
    'Niche diye buttons se aap kabhi bhi remotely claim trigger ya status check kar sakte hain:'
  ].join('\n');

  return await sendTelegramMessage(text, {
    chatId,
    replyMarkup: getMainMenuKeyboard()
  });
}

async function triggerGitHubWorkflow() {
  const token = (process.env.GITHUB_TOKEN || '').trim();
  const repo = (process.env.GITHUB_REPO || '').trim();
  const workflowId = (process.env.GITHUB_WORKFLOW_ID || 'daily-claim.yml').trim();
  const ref = (process.env.GITHUB_REF || 'main').trim();

  if (!token || !repo) {
    return { triggered: false, reason: 'GITHUB_TOKEN/GITHUB_REPO not configured' };
  }

  try {
    await axios.post(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflowId}/dispatches`,
      { ref },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28'
        },
        timeout: 15000
      }
    );
    return { triggered: true };
  } catch (err) {
    return { triggered: false, reason: err.response?.data?.message || err.message };
  }
}

async function startTelegramBot({ runClaims, fetchFreeGames, checkAccountsStatus }) {
  const token = getBotToken();
  if (!token) {
    console.error('❌ TELEGRAM_BOT_TOKEN is missing! Set it in .env first.');
    process.exit(1);
  }

  const me = await tgApi('getMe');
  console.log('');
  console.log('🤖 AEGIS TELEGRAM BOT CONTROLLER ACTIVE');
  console.log('======================================================');
  console.log(`✅ Connected Bot: @${me.result.username} (${me.result.first_name})`);

  const knownChat = await ensureChatId();
  if (knownChat) {
    console.log(`✅ Authorized Chat ID: ${knownChat}`);
    await sendWelcomeMenu(knownChat);
  } else {
    console.log(`👉 Open Telegram -> @${me.result.username} -> click START (/start) to pair your account!`);
  }
  console.log('🟢 Listening for Telegram commands & button taps... (Ctrl+C to stop)\n');

  let offset = 0;
  let isClaimRunning = false;

  async function handleCommandOrAction(action, chatId) {
    const allowedChat = getChatId();
    if (allowedChat && String(chatId) !== String(allowedChat)) {
      await sendTelegramMessage('⛔ Unauthorized user.', { chatId });
      return;
    }

    if (!allowedChat) {
      persistChatIdToEnv(chatId);
    }

    if (action === '/start' || action === '/menu' || action === '/help') {
      await sendWelcomeMenu(chatId);
      return;
    }

    if (action === '/free' || action === 'action:free') {
      await sendTelegramMessage('🔍 Epic Games Store check ho raha hai...', { chatId });
      const { activeFreeGames, upcomingGames } = await fetchFreeGames({ detailed: true });

      if (activeFreeGames.length === 0) {
        await sendTelegramMessage('📭 Abhi koi active free game nahi hai.', { chatId, replyMarkup: getMainMenuKeyboard() });
      } else {
        for (const g of activeFreeGames) {
          await sendGameShowcaseCard(g, chatId);
        }
      }

      if (upcomingGames.length > 0) {
        const lines = ['⏳ <b>Coming Next:</b>'];
        for (const u of upcomingGames.slice(0, 3)) {
          const startStr = u.startDate ? ` (${escapeHtml(formatIST(u.startDate))})` : '';
          lines.push(`• ${escapeHtml(u.title)}${startStr}`);
        }
        await sendTelegramMessage(lines.join('\n'), { chatId, replyMarkup: getMainMenuKeyboard() });
      }
      return;
    }

    if (action === '/status' || action === 'action:status') {
      await sendTelegramMessage('⏳ Teeno accounts ka login status check ho raha hai...', { chatId });
      const statuses = await checkAccountsStatus();
      const lines = ['📊 <b>Accounts Session Status:</b>', ''];
      for (const s of statuses) {
        const icon = s.loggedIn ? '✅' : '🔑';
        const stateText = s.loggedIn ? `ACTIVE (${escapeHtml(s.displayName)})` : 'NEEDS LOGIN';
        lines.push(`${icon} <b>Account ${s.accountNum}</b> (${escapeHtml(s.label)}): <b>${stateText}</b>`);
      }
      await sendTelegramMessage(lines.join('\n'), { chatId, replyMarkup: getMainMenuKeyboard() });
      return;
    }

    if (action === '/claim' || action === 'action:claim') {
      if (isClaimRunning) {
        await sendTelegramMessage('⚠️ Ek claim run already chal raha hai. Complete hone ka wait karein!', { chatId });
        return;
      }

      const ghToken = (process.env.GITHUB_TOKEN || '').trim();
      const ghRepo = (process.env.GITHUB_REPO || '').trim();
      if (ghToken && ghRepo) {
        await sendTelegramMessage('☁️ Cloud Claimer (GitHub Actions) trigger bhej rahe hain...', { chatId });
        const res = await triggerGitHubWorkflow();
        if (res.triggered) {
          await sendTelegramMessage('✅ <b>Cloud Claimer Started!</b>\n1–2 minute mein game showcase + consolidated report yahan aa jayegi.', {
            chatId,
            replyMarkup: getMainMenuKeyboard()
          });
          return;
        }
        await sendTelegramMessage(`⚠️ Cloud trigger failed (${escapeHtml(res.reason)}). Local PC par run kar rahe hain...`, { chatId });
      }

      isClaimRunning = true;
      await sendTelegramMessage('🚀 <b>Claimer Start Ho Gaya!</b>\nSabhi accounts check ho rahe hain. Report 1–2 min mein aayegi...', { chatId });
      try {
        await runClaims({ source: 'telegram', sendTelegram: true });
      } catch (err) {
        await sendTelegramMessage(`❌ Claim run error: <code>${escapeHtml(err.message)}</code>`, {
          chatId,
          replyMarkup: getMainMenuKeyboard()
        });
      } finally {
        isClaimRunning = false;
      }
    }
  }

  while (true) {
    try {
      const data = await tgApi('getUpdates', { offset, timeout: 25 }, 35000);
      if (data.ok && Array.isArray(data.result)) {
        for (const upd of data.result) {
          offset = upd.update_id + 1;

          if (upd.callback_query) {
            const cq = upd.callback_query;
            const chatId = cq.message?.chat?.id;
            await tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Processing...' }).catch(() => {});
            if (chatId) {
              await handleCommandOrAction(cq.data, chatId);
            }
          } else if (upd.message && upd.message.text) {
            const chatId = upd.message.chat.id;
            const cmd = upd.message.text.trim().split(/\s+/)[0].toLowerCase();
            await handleCommandOrAction(cmd, chatId);
          }
        }
      }
    } catch (err) {
      console.warn(`[TelegramPoll] ${err.message} — retrying in 5s...`);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

module.exports = {
  ensureChatId,
  sendTelegramMessage,
  sendGameShowcaseCard,
  sendClaimReport,
  sendWelcomeMenu,
  startTelegramBot,
  formatClaimReport,
  getMainMenuKeyboard
};
