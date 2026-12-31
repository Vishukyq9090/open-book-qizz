import { Telegraf, Markup } from 'telegraf';
import dotenv from 'dotenv';
import http from 'http';
import cron from 'node-cron';

import {
  cleanEnv, CORE_SUBJECTS, DEFAULT_GIFT_TAGLINE, escHtml, escPlain, EXAM_TARGET_MAP,
  EXAMS, getISTDate, getMonthKey, getNextISTHourSubject, getPollTimer, getSubjectForHour,
  getTodayKey, MIN_WITHDRAW_INR, normalizeSubject, REFERRAL_MIN_ANSWERS,
  REFERRAL_REWARD_INR, SCHEDULE_15H, shuffleQuestionOptions, sleep, SYLLABUS_MAP
} from './config';
import {
  clearUserState, dbStatusText, deleteLobby, getCfg, getLobby, getSubjectStats,
  getUserState, initDB, logErr, logEvent, pool, pruneCfgCache,
  runDatabaseAutoCleaner, saveLobby, setCfg, setDbStatusText, setUserState
} from './db';
import { buildGroupTestDeck, buildTelegramPollText, fetchQuestionsFast } from './fetcher';
import { deliverOfflineTestPaper } from './pdfGenerator';
import { explainQuestionGrounded, pruneExplainCache } from './rag';
import {
  collectGroqKeys, generateQuestionsBatch, lastSeedReport, pruneSeederCooldowns,
  resetSeederCooldowns, SEED_BATCH_SIZE, todaySeededCount
} from './seeder';
import {
  BACKLOG_PRIORITY_THRESHOLD, getVerifierTelemetry, repairAndReverifyOne,
  runAuditBatch, runAutonomousVerificationTick
} from './verifier';
import { pruneEvidenceCache } from './webGrounding';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const BOOT_TIME = Date.now();
const BOT_TOKEN = cleanEnv(process.env.BOT_TOKEN);
const WEBHOOK_URL = cleanEnv(process.env.WEBHOOK_URL).replace(/\/+$/, '');
const WEBHOOK_SECRET = cleanEnv(process.env.WEBHOOK_SECRET);
const WEBHOOK_PATH = '/tg-webhook';

const RAW_ADMIN_IDS = cleanEnv(process.env.ADMIN_ID);
const MASTER_IDS = new Set(RAW_ADMIN_IDS.split(/[\s,|;]+/).map((x) => x.trim()).filter(Boolean));
const ADMIN_ID = Array.from(MASTER_IDS)[0] || '';
const isMaster = (uid?: number | string): boolean => Boolean(uid) && MASTER_IDS.has(String(uid).trim());

if (!BOT_TOKEN) console.error('[BOOT] BOT_TOKEN missing in environment!');
if (!ADMIN_ID) console.warn('[BOOT] ADMIN_ID env var unset — admin panel disabled until configured.');

const bot = new Telegraf(BOT_TOKEN);

process.on('uncaughtException', (e) => logErr('uncaughtException', e));
process.on('unhandledRejection', (e) => logErr('unhandledRejection', e));

interface ActiveGroupTest {
  nextTimer?: NodeJS.Timeout;
  subject: string;
  currentQ: number;
  deck: any[];
  sending: boolean;
  stopped: boolean;
  negMarking: number;
  customTimerSec: number;
  lastQuestionId?: number;
}

interface SoloSession {
  chatId: number;
  subject: string;
  mode: 'SOLO' | 'MISTAKES';
  questions: any[];
  index: number;
  right: number;
  wrong: number;
  skipped: number;
  currentPollId?: string;
  lastQuestionId?: number;
  nextTimer?: NodeJS.Timeout;
  active: boolean;
}

const activeTests = new Map<number, ActiveGroupTest>();
const soloSessions = new Map<number, SoloSession>();
const tempChatMsgs = new Map<number, number[]>();
const banCache = new Map<number, { banned: boolean; ts: number }>();
const knownChannels = new Map<number, number>();
const rateLimitMap = new Map<number, number>();
const pollCache = new Map<string, { chat_id: number; question_id: number; correct_index: number; neg_marking: number; ts: number }>();
const cronTasks: ReturnType<typeof cron.schedule>[] = [];
const intervalHandles: NodeJS.Timeout[] = [];
let autoSeedTimer: NodeJS.Timeout | null = null;
let isShuttingDown = false;
let isLaunching = false;
let launchRetryDelay = 5000;

const webhookHandler = WEBHOOK_URL
  ? bot.webhookCallback(WEBHOOK_PATH, WEBHOOK_SECRET ? { secretToken: WEBHOOK_SECRET } : undefined)
  : null;

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (webhookHandler && req.method === 'POST' && urlPath === WEBHOOK_PATH) {
    return webhookHandler(req, res);
  }
  if (urlPath === '/healthz' || urlPath === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      status: 'ok',
      version: 'V12 Self-Healing AI (Stars Only)',
      mode: WEBHOOK_URL ? 'webhook' : 'polling',
      uptimeSec: Math.floor((Date.now() - BOOT_TIME) / 1000),
      db: dbStatusText,
      activeGroupTests: activeTests.size,
      activeSoloSessions: soloSessions.size,
      todaySeeded: todaySeededCount,
      verifier: getVerifierTelemetry()
    }));
  }
  if (urlPath === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      activeGroupTests: activeTests.size,
      activeSoloSessions: soloSessions.size,
      pollCacheSize: pollCache.size,
      todaySeeded: todaySeededCount,
      groqKeysConfigured: collectGroqKeys().length,
      verifier: getVerifierTelemetry()
    }));
  }
  res.writeHead(404);
  res.end('Not found');
}).listen(PORT);

const safeSend = async (chatId: number | string, html: string, extra: any = {}) => {
  try {
    return await bot.telegram.sendMessage(chatId, html, { parse_mode: 'HTML', ...extra });
  } catch {
    return await bot.telegram.sendMessage(chatId, html.replace(/<[^>]+>/g, ''), extra).catch(() => null);
  }
};

const safeEdit = async (ctx: any, html: string, extra: any = {}) => {
  try {
    return await ctx.editMessageText(html, { parse_mode: 'HTML', ...extra });
  } catch {
    return await ctx.editMessageText(html.replace(/<[^>]+>/g, ''), extra).catch(() => null);
  }
};

const trackTempMessage = (chatId: number, msgId?: number) => {
  if (!msgId) return;
  const arr = tempChatMsgs.get(chatId) || [];
  arr.push(msgId);
  tempChatMsgs.set(chatId, arr.slice(-15));
};

const clearTempGroupMessages = async (chatId: number) => {
  const ids = tempChatMsgs.get(chatId) || [];
  tempChatMsgs.delete(chatId);
  if (ids.length === 0) return;
  await Promise.allSettled(ids.map((mid) => bot.telegram.deleteMessage(chatId, mid).catch(() => {})));
};

const pruneMemoryCaches = () => {
  const now = Date.now();
  for (const [k, ts] of rateLimitMap.entries()) if (now - ts > 60000) rateLimitMap.delete(k);
  for (const [k, v] of banCache.entries()) if (now - v.ts > 600000) banCache.delete(k);
  for (const [k, v] of pollCache.entries()) if (now - v.ts > 7200000) pollCache.delete(k);
  if (knownChannels.size > 500) knownChannels.clear();
  pruneCfgCache();
  pruneSeederCooldowns();
  pruneExplainCache();
};

const isGroupAdminOrMaster = async (ctx: any, chatId: number, uid: number): Promise<boolean> => {
  if (isMaster(uid)) return true;
  try {
    const member = await ctx.telegram.getChatMember(chatId, uid);
    return ['creator', 'administrator'].includes(member.status);
  } catch {
    return false;
  }
};

const canManageChannel = async (ctx: any, chatId: number, uid: number): Promise<boolean> => {
  if (isMaster(uid)) return true;
  const r = await pool.query('SELECT owner_id FROM channels WHERE chat_id=$1', [chatId]).catch(() => ({ rows: [] }));
  if (r.rows[0]?.owner_id && Number(r.rows[0].owner_id) === uid) return true;
  return isGroupAdminOrMaster(ctx, chatId, uid);
};

// =========================================================
// MIDDLEWARE: CHANNEL SYNC, SERVICE CLEAN, RATE LIMIT, BAN
// =========================================================
bot.use(async (ctx, next) => {
  if (ctx.chat && ['group', 'supergroup', 'channel'].includes(ctx.chat.type)) {
    const lastSync = knownChannels.get(ctx.chat.id) || 0;
    if (Date.now() - lastSync > 600000) {
      knownChannels.set(ctx.chat.id, Date.now());
      const gChat: any = ctx.chat;
      pool.query(
        "INSERT INTO channels(chat_id, title, chat_type, owner_id, is_active, approval_status, trial_ends_at) VALUES($1,$2,$3,$4,TRUE,'APPROVED', NOW() + INTERVAL '30 days') ON CONFLICT(chat_id) DO UPDATE SET title=$2",
        [ctx.chat.id, gChat.title || 'Quiz Group', ctx.chat.type, ctx.from?.id || Number(ADMIN_ID) || null]
      ).catch((err) => logErr('channelSync', err));
    }
  }

  const msgAny: any = ctx.message || ctx.channelPost;
  if (msgAny && ctx.chat && ctx.chat.type !== 'private') {
    if (msgAny.new_chat_members || msgAny.left_chat_member || msgAny.pinned_message || msgAny.new_chat_title || msgAny.new_chat_photo || msgAny.delete_chat_photo || msgAny.group_chat_created) {
      if ((await getCfg('service_clean_enabled')) !== 'false') await ctx.deleteMessage().catch(() => {});
      return;
    }
  }

  if (ctx.from && !isMaster(ctx.from.id)) {
    const uid = ctx.from.id;
    if (ctx.message || ctx.callbackQuery) {
      const lastTs = rateLimitMap.get(uid) || 0;
      if (Date.now() - lastTs < 700) {
        if (ctx.callbackQuery) await ctx.answerCbQuery('कृपया धीरे क्लिक करें...').catch(() => {});
        return;
      }
      rateLimitMap.set(uid, Date.now());
    }
    let bState = banCache.get(uid);
    if (!bState || Date.now() - bState.ts > 300000) {
      const r = await pool.query('SELECT is_banned FROM users WHERE telegram_id=$1', [uid]).catch(() => ({ rows: [] }));
      bState = { banned: Boolean(r.rows[0]?.is_banned), ts: Date.now() };
      banCache.set(uid, bState);
    }
    if (bState.banned) {
      if (ctx.chat?.type === 'private') return ctx.reply('आपको एडमिन द्वारा प्रतिबंधित किया गया है।');
      return;
    }
  }
  return next();
});

const checkTwoFSub = async (uid: number) => {
  if (isMaster(uid) || (await getCfg('fsub_enabled')) !== 'true') return { ok: true, missing: [] as { title: string; link: string }[] };
  const missing: { title: string; link: string }[] = [];
  const pairs = [
    ['fsub1_id', 'fsub1_link', '📢 1. Join Main Official Channel'],
    ['fsub2_id', 'fsub2_link', '💬 2. Join Official Quiz Group']
  ];
  await Promise.all(
    pairs.map(async ([idKey, linkKey, label]) => {
      const [cid, link] = await Promise.all([getCfg(idKey), getCfg(linkKey)]);
      if (cid && link) {
        try {
          const m = await bot.telegram.getChatMember(cid, uid);
          if (['left', 'kicked'].includes(m.status)) missing.push({ title: label, link });
        } catch {}
      }
    })
  );
  return { ok: missing.length === 0, missing };
};

// Referral Fraud Protection: credits ONLY after referred user completes REFERRAL_MIN_ANSWERS quiz answers
const creditReferralIfEligible = async (uid: number) => {
  try {
    const res = await pool.query(
      `WITH claimed AS (
         UPDATE users SET ref_credited = TRUE
         WHERE telegram_id = $1
           AND referred_by IS NOT NULL
           AND referred_by <> $1
           AND ref_credited = FALSE
           AND COALESCE(quiz_answers_count, 0) >= $2
         RETURNING referred_by, first_name
       )
       UPDATE users u
       SET wallet_balance = COALESCE(u.wallet_balance, 0) + $3,
           referral_count = COALESCE(u.referral_count, 0) + 1
       FROM claimed c
       WHERE u.telegram_id = c.referred_by
       RETURNING c.referred_by, c.first_name`,
      [uid, REFERRAL_MIN_ANSWERS, REFERRAL_REWARD_INR]
    );
    if (res.rows.length > 0) {
      const r = res.rows[0];
      logEvent('referral_credited', { userId: Number(r.referred_by), meta: { referredUser: uid, reward: REFERRAL_REWARD_INR } });
      await safeSend(
        Number(r.referred_by),
        `🎉 <b>नया रेफ़रल सफल हुआ!</b>\n👤 छात्र: <b>${escHtml(r.first_name || 'Student')}</b> ने ${REFERRAL_MIN_ANSWERS} सवाल हल किए।\n💰 आपके वॉलेट में <b>+₹${REFERRAL_REWARD_INR}</b> जोड़ दिए गए!`
      );
    }
  } catch (err) {
    logErr('creditReferralIfEligible', err);
  }
};

// =========================================================
// TELEGRAM STARS PAYMENTS ONLY (10⭐ PDF | 100⭐ GROUP PRO)
// =========================================================
const isGroupAllowedToPost = (row: any): { ok: boolean; reason: string; daysLeft: number } => {
  if (!row) return { ok: true, reason: 'MASTER', daysLeft: 365 };
  if (row.owner_id && isMaster(Number(row.owner_id))) return { ok: true, reason: 'MASTER', daysLeft: 999 };
  if (row.approval_status === 'REJECTED') return { ok: false, reason: 'REJECTED', daysLeft: 0 };
  const now = Date.now();
  if (row.sub_ends_at && new Date(row.sub_ends_at).getTime() > now) {
    return { ok: true, reason: 'SUB_ACTIVE', daysLeft: Math.ceil((new Date(row.sub_ends_at).getTime() - now) / 86400000) };
  }
  if (row.trial_ends_at && new Date(row.trial_ends_at).getTime() > now) {
    return { ok: true, reason: 'TRIAL_ACTIVE', daysLeft: Math.ceil((new Date(row.trial_ends_at).getTime() - now) / 86400000) };
  }
  return { ok: false, reason: 'EXPIRED', daysLeft: 0 };
};

const sendGroupStarsInvoice = async (destChatId: number, targetGroupId: number) => {
  try {
    await bot.telegram.sendInvoice(destChatId, {
      title: 'Professor Quiz Bot - 1 Year Pro Activation',
      description: '30-दिन के फ्री ट्रायल के बाद 1 साल (365 दिन) अनलिमिटेड लाइव क्विज़ (Telegram Stars से भुगतान)।',
      payload: `sub_group_${targetGroupId}`,
      provider_token: '',
      currency: 'XTR',
      prices: [{ label: '1 Year Group Activation', amount: 100 }]
    });
  } catch (err) { logErr('sendGroupStarsInvoice', err); }
};

const sendPdfStarsInvoice = async (destChatId: number, subject: string) => {
  try {
    await bot.telegram.sendInvoice(destChatId, {
      title: `A4 Watermarked Test Paper (${subject})`,
      description: '50 Questions (Verified-First) + OMR Sheet + Answer Key (Telegram Stars से भुगतान)।',
      payload: `pdf_paper_${subject}`,
      provider_token: '',
      currency: 'XTR',
      prices: [{ label: 'A4 Printable Test Paper (50 Qs)', amount: 10 }]
    });
  } catch (err) { logErr('sendPdfStarsInvoice', err); }
};

bot.on('pre_checkout_query', (ctx) => ctx.answerPreCheckoutQuery(true).catch(() => {}));
bot.on('successful_payment', async (ctx) => {
  const payload = ctx.message.successful_payment.invoice_payload;
  const uid = ctx.from.id;
  if (payload.startsWith('sub_group_')) {
    const targetChatId = Number(payload.replace('sub_group_', ''));
    await pool.query(
      "UPDATE channels SET sub_ends_at = GREATEST(COALESCE(sub_ends_at, NOW()), NOW()) + INTERVAL '365 days', approval_status = 'APPROVED', is_active = TRUE WHERE chat_id = $1",
      [targetChatId]
    );
    logEvent('stars_payment_group', { chatId: targetChatId, userId: uid, meta: { stars: 100 } });
    await safeSend(ctx.chat.id, '🎉 <b>भुगतान सफल (100 ⭐)!</b> आपका ग्रुप <b>1 साल (365 दिन)</b> के लिए एक्टिवेट हो गया है!');
    if (ADMIN_ID) await safeSend(ADMIN_ID, `⭐ <b>100 Stars Group Payment!</b> Group: <code>${targetChatId}</code> | By: ${uid}`);
  } else if (payload.startsWith('pdf_paper_')) {
    const sub = payload.replace('pdf_paper_', '');
    logEvent('stars_payment_pdf', { chatId: ctx.chat.id, userId: uid, subject: sub, meta: { stars: 10 } });
    await safeSend(ctx.chat.id, '✅ <b>10 ⭐ प्राप्त हुए!</b> आपका watermarked A4 पेपर तैयार किया जा रहा है...');
    await deliverOfflineTestPaper(bot, ctx.chat.id, sub, { name: ctx.from.first_name || 'Student', userId: uid }, false, false);
  }
});

// =========================================================
// QUESTION REPORTING & AUTO-QUARANTINE
// =========================================================
const submitQuestionReport = async (ctx: any, qid: number, reason: string) => {
  if (!Number.isInteger(qid) || qid <= 0) {
    return ctx.reply('उपयोग: /reportq <Question_ID> [गलती का कारण]');
  }
  const exists = await pool.query('SELECT id FROM questions WHERE id=$1', [qid]).catch(() => ({ rows: [] }));
  if (exists.rows.length === 0) return ctx.reply('यह Question ID नहीं मिला।');

  await pool.query(
    'INSERT INTO question_reports(question_id, reporter_telegram_id, reason) VALUES($1,$2,$3)',
    [qid, ctx.from.id, reason.substring(0, 180)]
  ).catch((err) => logErr('reportq', err));
  logEvent('question_reported', { chatId: ctx.chat?.id, userId: ctx.from.id, meta: { qid, reason } });

  const cntRes = await pool.query(
    "SELECT COUNT(DISTINCT reporter_telegram_id)::int AS c FROM question_reports WHERE question_id=$1 AND status='open'",
    [qid]
  ).catch(() => ({ rows: [{ c: 1 }] }));
  const count = Number(cntRes.rows[0]?.c || 1);

  if (isMaster(ctx.from.id) || count >= 2) {
    await pool.query(
      "UPDATE questions SET status='needs_review', review_note=$2, repair_attempts=0, next_repair_at=NOW() WHERE id=$1 AND status IN ('approved','verified')",
      [qid, `auto-quarantine (${count} reports): ${reason}`.substring(0, 180)]
    ).catch(() => {});
    return `✅ प्रश्न <b>#${qid}</b> को AI Self-Healing queue में भेज दिया गया है — यह क्विज़ से हट गया है और AI इसे web-verify करके सही करेगा।`;
  }
  return `🙏 धन्यवाद! प्रश्न <b>#${qid}</b> की रिपोर्ट दर्ज हो गई (${count}/2 पर auto-review)।`;
};

bot.command('reportq', async (ctx) => {
  const parts = String(ctx.message.text || '').trim().split(/\s+/);
  const qid = Number(parts[1]);
  const reason = parts.slice(2).join(' ').trim() || 'user_flagged';
  const msg = await submitQuestionReport(ctx, qid, reason);
  if (typeof msg === 'string') return safeSend(ctx.chat.id, msg);
});

bot.action(/^repq_(\d+)$/, async (ctx) => {
  const qid = Number(ctx.match[1]);
  await ctx.answerCbQuery(`Reporting #${qid}...`);
  const msg = await submitQuestionReport(ctx, qid, 'button_flag');
  if (typeof msg === 'string') return safeSend(ctx.chat?.id || ctx.from.id, msg);
});

bot.action(/^expq_(\d+)$/, async (ctx) => {
  const qid = Number(ctx.match[1]);
  await ctx.answerCbQuery('Loading explanation...');
  const res = await explainQuestionGrounded(ctx.from.id, qid);
  return safeSend(
    ctx.chat?.id || ctx.from.id,
    res.text,
    Markup.inlineKeyboard([[Markup.button.callback(`🚩 Report Wrong Q (#${qid})`, `repq_${qid}`)]])
  );
});

// =========================================================
// LIVE GROUP TEST ENGINE (DYNAMIC TIMER + GROUP SETTINGS)
// =========================================================
const getTopicSummaryMeta = async (subject: string) => {
  const normSub = normalizeSubject(subject);
  const topics = SYLLABUS_MAP[normSub] || ['संपूर्ण पाठ्यक्रम'];
  const [progRes, stats] = await Promise.all([
    pool.query('SELECT topic_index FROM syllabus_progress WHERE subject=$1', [normSub]).catch(() => ({ rows: [] })),
    getSubjectStats()
  ]);
  const tIdx = Number(progRes.rows[0]?.topic_index || 0);
  const currentTopic = topics[tIdx % topics.length];
  const totalSubjectQs = normSub.startsWith('MIXED') ? stats.total : (stats.map[normSub] || 0);
  const verifiedSubjectQs = normSub.startsWith('MIXED') ? stats.verifiedTotal : (stats.verifiedMap[normSub] || 0);
  return { currentTopic, totalSubjectQs, verifiedSubjectQs };
};

const announceAndPinLeaderboard = async (chatId: number, subject: string, negMarking: number, lastQid?: number) => {
  try {
    await clearTempGroupMessages(chatId);
    const [giftTag, seoTags, top] = await Promise.all([
      getCfg('gift_tagline'),
      getCfg('seo_tags'),
      pool.query('SELECT user_id, username, right_count, wrong_count, net_marks FROM test_scores WHERE chat_id=$1 ORDER BY net_marks DESC, right_count DESC LIMIT 10', [chatId])
    ]);

    let msg = `🏛 <b>SUBJECT TEST CLOSED: ${escHtml(subject)}</b> 🏛\n`;
    msg += `• ⚖️ <b>Rule:</b> +1.00 Right | -${negMarking.toFixed(2)} Wrong\n━━━━━━━━━━━━━━━━━━━━━\n`;
    if (top.rows.length === 0) {
      msg += 'इस सत्र में किसी छात्र का स्कोर दर्ज नहीं हुआ।\n\n';
    } else {
      msg += '🏆 <b>TOP 10 MERIT LIST:</b>\n';
      top.rows.forEach((r, i) => {
        const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `🎖${i + 1}.`;
        const deducted = (Number(r.wrong_count) * negMarking).toFixed(2);
        msg += `${medal} <a href="tg://user?id=${r.user_id}">${escHtml(r.username)}</a> ➔ <b>${Number(r.net_marks).toFixed(2)}/50</b> (✅${r.right_count} ❌${r.wrong_count} ✂️-${deducted})\n`;
      });
      msg += '\n';
    }
    msg += `${escHtml((giftTag || DEFAULT_GIFT_TAGLINE).replace(/\*/g, ''))}\n`;
    msg += `📓 DM में /mistakes लिखें | 📄 /pdf | 📊 /myreport\n${escHtml(seoTags)}`;

    const rows: any[][] = [
      [Markup.button.callback('🙋‍♂️ Ready for Next Quiz (0/3)', `ready_quiz_${chatId}`), Markup.button.callback('👑 Admin Start', `gstart_${chatId}`)]
    ];
    if (lastQid) rows.push([Markup.button.callback(`🚩 Report Last Q (#${lastQid})`, `repq_${lastQid}`)]);

    const sent = await safeSend(chatId, msg, Markup.inlineKeyboard(rows));
    if (sent && 'message_id' in sent) await bot.telegram.pinChatMessage(chatId, sent.message_id, { disable_notification: false }).catch(() => {});
    logEvent('group_test_completed', { chatId, subject, meta: { participants: top.rows.length } });
  } catch (err) { logErr('announceLeaderboard', err); }
};

const stopTestInGroup = async (chatId: number, saveCheckpoint: boolean = true) => {
  const running = activeTests.get(chatId);
  if (!running) return;
  running.stopped = true;
  if (running.nextTimer) clearTimeout(running.nextTimer);
  activeTests.delete(chatId);

  if (saveCheckpoint && running.currentQ < 50) {
    await pool.query(
      "UPDATE channels SET checkpoints = jsonb_set(COALESCE(checkpoints, '{}'::jsonb), ARRAY[$1], to_jsonb($2::int)) WHERE chat_id = $3",
      [running.subject, running.currentQ, chatId]
    ).catch((err) => logErr('saveCheckpoint', err));
    const sent = await safeSend(
      chatId,
      `⏸ <b>${escHtml(running.subject)} टेस्ट Q.${running.currentQ} पर रुका।</b> अगले राउंड में यहीं से आगे बढ़ेगा!`,
      Markup.inlineKeyboard([[Markup.button.callback('🙋‍♂️ Resume (0/3)', `ready_quiz_${chatId}`), Markup.button.callback('👑 Admin Start', `gstart_${chatId}`)]])
    );
    if (sent && 'message_id' in sent) trackTempMessage(chatId, sent.message_id);
  }
};

const sendQuizSafe = async (chatId: number, questionText: string, opts: string[], finalIdx: number, explanation: string, pollDuration: number) => {
  try {
    return await bot.telegram.sendQuiz(chatId, questionText, opts, { correct_option_id: finalIdx, explanation, open_period: pollDuration, is_anonymous: false });
  } catch {
    return await bot.telegram.sendQuiz(chatId, questionText, opts, { correct_option_id: finalIdx, explanation, open_period: pollDuration, is_anonymous: true }).catch(() => null);
  }
};

const openThreePlayerLobby = async (chatId: number, subject: string) => {
  await clearTempGroupMessages(chatId);
  await saveLobby({ chatId, subject, readyUsers: {} });
  const meta = await getTopicSummaryMeta(subject);
  const sent = await safeSend(
    chatId,
    `🔔 <b>LIVE QUIZ LOBBY: ${escHtml(subject)}</b>\n• 📌 <b>Topic:</b> ${escHtml(meta.currentTopic)}\n• 👥 <b>Status:</b> 0/3 छात्र तैयार\n\n👇 "I'm Ready" दबाएँ — 3 होते ही (या Admin Start पर) क्विज़ शुरू होगा!`,
    Markup.inlineKeyboard([
      [Markup.button.callback("🙋‍♂️ I'm Ready! (0/3)", `ready_quiz_${chatId}`)],
      [Markup.button.callback('👑 Admin Instant Start', `gstart_${chatId}`)]
    ])
  );
  if (sent && 'message_id' in sent) trackTempMessage(chatId, sent.message_id);
};

const startHourlySubjectTest = async (chatId: number, subject: string, resumeOffset: number = 0, forceStart: boolean = false) => {
  if (activeTests.has(chatId)) await stopTestInGroup(chatId, true);
  await clearTempGroupMessages(chatId);
  await deleteLobby(chatId);

  const normSub = normalizeSubject(subject);
  const [chRes, minCheckCfg, seoTags, meta] = await Promise.all([
    pool.query('SELECT * FROM channels WHERE chat_id=$1', [chatId]).catch(() => ({ rows: [] })),
    getCfg('min_participants_enabled'),
    getCfg('seo_tags'),
    getTopicSummaryMeta(normSub)
  ]);

  let ch = chRes.rows[0];
  if (!ch) {
    await pool.query(
      "INSERT INTO channels(chat_id, title, chat_type, owner_id, is_active, approval_status, trial_ends_at) VALUES($1,'Quiz Group','supergroup',$2,TRUE,'APPROVED', NOW() + INTERVAL '30 days') ON CONFLICT DO NOTHING",
      [chatId, Number(ADMIN_ID) || null]
    ).catch(() => {});
    ch = { chat_id: chatId, title: 'Quiz Group', chat_type: 'supergroup', approval_status: 'APPROVED', is_active: true, checkpoints: {}, language_pref: 'ALL', timer_sec: 0, neg_marking: 0.25 };
  }

  const perm = isGroupAllowedToPost(ch);
  if (!perm.ok) {
    if (perm.reason === 'EXPIRED') {
      await safeSend(chatId, '⚠️ <b>30 दिन का फ्री ट्रायल समाप्त हो गया!</b> 1 साल (365 दिन) के लिए <b>100 ⭐ (Telegram Stars)</b> से एक्टिवेट करें:');
      return sendGroupStarsInvoice(chatId, chatId);
    }
    return;
  }

  if (minCheckCfg !== 'false' && !forceStart && chatId < 0 && resumeOffset === 0 && ch.chat_type !== 'channel') {
    return openThreePlayerLobby(chatId, normSub);
  }

  const negMarking = Math.max(0, Math.min(1, Number(ch.neg_marking ?? 0.25)));
  const customTimerSec = Number(ch.timer_sec || 0);
  const languagePref = String(ch.language_pref || 'ALL');
  const allowedSubjects = Array.isArray(ch.selected_subjects) && ch.selected_subjects.length > 0 ? ch.selected_subjects : undefined;

  const savedQ = Number(ch.checkpoints?.[normSub] || 0);
  let currentQ = savedQ > 0 && savedQ < 50 ? savedQ : resumeOffset;
  const remainingNeeded = Math.max(1, 50 - currentQ);

  const [deck] = await Promise.all([
    buildGroupTestDeck(chatId, normSub, remainingNeeded, { languagePref, allowedSubjects }),
    currentQ === 0 ? pool.query('DELETE FROM test_scores WHERE chat_id=$1', [chatId]).catch(() => {}) : Promise.resolve()
  ]);

  if (deck.length === 0) {
    return safeSend(chatId, `⚠️ <b>${escHtml(normSub)}</b> के प्रश्न अभी उपलब्ध नहीं हैं।`);
  }

  const customCap = ch.custom_caption ? `• 📢 <b>Note:</b> ${escHtml(ch.custom_caption)}\n` : '';
  await safeSend(
    chatId,
    `🏛 <b>LIVE TEST: ${escHtml(normSub)}</b>${currentQ > 0 ? ` <i>(Resume Q.${currentQ + 1})</i>` : ''}\n` +
    `• 📌 <b>Topic:</b> ${escHtml(meta.currentTopic)}\n` +
    `• ✅ <b>Bank:</b> ${meta.totalSubjectQs} Qs (✓ ${meta.verifiedSubjectQs} Verified)\n` +
    `• 📋 <b>Rule:</b> 50 Qs | -${negMarking.toFixed(2)} Negative | Lang: ${escHtml(languagePref)}\n` +
    customCap + escHtml(seoTags),
    Markup.inlineKeyboard([[Markup.button.callback('🛑 Stop Test', `pause_test_${chatId}`), Markup.button.callback('📄 A4 Paper (1st Free)', `buy_pdf_${normSub}`)]])
  );

  let deckCursor = 0;
  const state: ActiveGroupTest = { subject: normSub, currentQ, deck, sending: false, stopped: false, negMarking, customTimerSec };
  activeTests.set(chatId, state);

  const scheduleNext = (delaySec: number) => {
    if (state.stopped) return;
    if (state.nextTimer) clearTimeout(state.nextTimer);
    state.nextTimer = setTimeout(sendNextQuestion, delaySec * 1000);
  };

  const sendNextQuestion = async () => {
    if (state.stopped || state.sending) return;
    state.sending = true;
    let nextGapSec = 26;
    try {
      currentQ++;
      state.currentQ = currentQ;

      if (currentQ > 50 || deckCursor >= state.deck.length) {
        await stopTestInGroup(chatId, false);
        await pool.query("UPDATE channels SET checkpoints = jsonb_set(COALESCE(checkpoints, '{}'::jsonb), ARRAY[$1], '0'::jsonb) WHERE chat_id=$2", [normSub, chatId]).catch(() => {});
        await announceAndPinLeaderboard(chatId, normSub, negMarking, state.lastQuestionId);
        return;
      }

      const q = state.deck[deckCursor++];
      state.lastQuestionId = Number(q.id);
      const pollDuration = getPollTimer(q.subject || normSub, q.difficulty || 'Medium', customTimerSec);
      // Dynamic smart pacing: pollDuration + 6s breathing room (instead of fixed 60s wait!)
      nextGapSec = pollDuration + 6;

      const pyqTag = q.is_pyq && q.pyq_verified ? '⭐PYQ' : (q.status === 'verified' ? '✓' : '');
      const prefixShort = `Q.${currentQ}/50 #${q.id} (${pollDuration}s) ${pyqTag}`.trim();
      const metaLine = `${q.difficulty || 'Medium'} | ${(q.topic || normSub).substring(0, 22)}`;
      const questionText = buildTelegramPollText(prefixShort, metaLine, q.question_text);
      const sh = shuffleQuestionOptions({
        option_a: q.option_a.substring(0, 95), option_b: q.option_b.substring(0, 95),
        option_c: q.option_c.substring(0, 95), option_d: q.option_d.substring(0, 95),
        correct_option: q.correct_option
      });

      const sentPoll = await sendQuizSafe(chatId, questionText, sh.opts, sh.correctIndex, ('💡 ' + (q.explanation || 'व्याख्या उपलब्ध नहीं।')).substring(0, 195), pollDuration);
      pool.query('INSERT INTO asked_history(chat_id, question_id, asked_at) VALUES($1,$2,NOW()) ON CONFLICT DO NOTHING', [chatId, q.id]).catch(() => {});
      if (sentPoll?.poll?.id) {
        pollCache.set(sentPoll.poll.id, { chat_id: chatId, question_id: q.id, correct_index: sh.correctIndex, neg_marking: negMarking, ts: Date.now() });
        pool.query('INSERT INTO poll_tracking(poll_id, chat_id, question_id, correct_index) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [sentPoll.poll.id, chatId, q.id, sh.correctIndex]).catch(() => {});
      }
    } catch (err) {
      logErr('sendNextQuestion', err);
    } finally {
      state.sending = false;
      if (!state.stopped) scheduleNext(nextGapSec);
    }
  };

  sendNextQuestion();
};

// =========================================================
// SOLO PRACTICE & SPACED-REPETITION MISTAKE ENGINE
// =========================================================
const finishSoloSession = async (uid: number, stoppedManually: boolean = false) => {
  const session = soloSessions.get(uid);
  if (!session) return;
  if (session.nextTimer) clearTimeout(session.nextTimer);
  session.active = false;
  soloSessions.delete(uid);

  const attempted = session.right + session.wrong;
  const netMarks = (session.right - session.wrong * 0.25).toFixed(2);
  const accuracy = attempted > 0 ? ((session.right / attempted) * 100).toFixed(1) : '0.0';
  const totalQs = session.questions.length;
  const title = session.mode === 'MISTAKES' ? '📓 <b>MISTAKE REVISION COMPLETED</b>' : `⚡ <b>SOLO SCORECARD: ${escHtml(session.subject)}</b>`;

  const btns: any[][] = [
    [Markup.button.callback(`🔁 Re-Test ${session.subject}`, `solo_${session.subject}`), Markup.button.callback('📓 Revise Mistakes', 'u_mistakes')]
  ];
  if (session.lastQuestionId) {
    btns.push([
      Markup.button.callback(`🤖 Explain Last (#${session.lastQuestionId})`, `expq_${session.lastQuestionId}`),
      Markup.button.callback(`🚩 Report Wrong (#${session.lastQuestionId})`, `repq_${session.lastQuestionId}`)
    ]);
  }
  btns.push([Markup.button.callback('📊 Report Card', 'u_report'), Markup.button.callback('🔙 Menu', 'u_home')]);

  logEvent('solo_completed', { chatId: session.chatId, userId: uid, subject: session.subject, meta: { mode: session.mode, right: session.right, wrong: session.wrong } });

  await safeSend(
    session.chatId,
    `${title}${stoppedManually ? ' <i>(Stopped)</i>' : ''}\n━━━━━━━━━━━━━━━━━━━━━\n` +
    `📋 कुल: ${totalQs} | ✍️ Attempted: ${attempted} | ⏭ Skipped: ${session.skipped}\n` +
    `✅ सही: ${session.right} | ❌ गलत: ${session.wrong}\n` +
    `🎯 Accuracy: <b>${accuracy}%</b> | 🏆 Net Marks: <b>${netMarks}/${totalQs}</b>`,
    Markup.inlineKeyboard(btns)
  );
};

const sendNextSoloQuestion = async (uid: number) => {
  const session = soloSessions.get(uid);
  if (!session || !session.active) return;
  if (session.index >= session.questions.length) return finishSoloSession(uid, false);

  const q = session.questions[session.index];
  session.lastQuestionId = Number(q.id);
  const pollDuration = getPollTimer(q.subject || session.subject, q.difficulty || 'Medium');
  const sh = shuffleQuestionOptions({
    option_a: q.option_a.substring(0, 95), option_b: q.option_b.substring(0, 95),
    option_c: q.option_c.substring(0, 95), option_d: q.option_d.substring(0, 95),
    correct_option: q.correct_option
  });
  const badge = session.mode === 'MISTAKES' ? `📓 Mistake #${q.id}` : `⚡ Q.${session.index + 1}/${session.questions.length} #${q.id} (${pollDuration}s)`;
  const metaLine = `${q.difficulty || 'Medium'} | ${(q.topic || q.subject || session.subject).substring(0, 22)}${q.status === 'verified' ? ' ✓' : ''}`;
  const sent = await sendQuizSafe(session.chatId, buildTelegramPollText(badge, metaLine, q.question_text), sh.opts, sh.correctIndex, ('💡 ' + (q.explanation || 'व्याख्या उपलब्ध नहीं।')).substring(0, 195), pollDuration);
  session.index++;

  if (sent?.poll?.id) {
    session.currentPollId = sent.poll.id;
    pollCache.set(sent.poll.id, { chat_id: session.chatId, question_id: q.id, correct_index: sh.correctIndex, neg_marking: 0.25, ts: Date.now() });
    pool.query('INSERT INTO poll_tracking(poll_id, chat_id, question_id, correct_index) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [sent.poll.id, session.chatId, q.id, sh.correctIndex]).catch(() => {});
  }
  if (session.nextTimer) clearTimeout(session.nextTimer);
  session.nextTimer = setTimeout(() => {
    const s = soloSessions.get(uid);
    if (s && s.active && s.currentPollId === sent?.poll?.id) {
      s.skipped++;
      s.currentPollId = undefined;
      sendNextSoloQuestion(uid);
    }
  }, (pollDuration + 3) * 1000);
};

const launchSoloSession = async (ctx: any, subject: string, questions: any[], mode: 'SOLO' | 'MISTAKES') => {
  const uid = ctx.from.id;
  const old = soloSessions.get(uid);
  if (old?.nextTimer) clearTimeout(old.nextTimer);
  soloSessions.set(uid, { chatId: ctx.chat.id, subject, mode, questions, index: 0, right: 0, wrong: 0, skipped: 0, active: true });
  await safeSend(
    ctx.chat.id,
    mode === 'MISTAKES'
      ? `📓 <b>MISTAKE REVISION (${questions.length} Qs)</b>\nसही उत्तर पर सवाल <b>1d → 3d → 7d</b> spaced-repetition से आगे बढ़ेगा!`
      : `⚡ <b>SOLO TEST: ${escHtml(subject)} (${questions.length} Qs)</b>\nउत्तर देते ही 2 सेकंड में अगला सवाल आएगा!`,
    Markup.inlineKeyboard([[Markup.button.callback('🛑 End & See Scorecard', 'stop_solo')]])
  );
  await sleep(500);
  sendNextSoloQuestion(uid);
};

bot.action('stop_solo', async (ctx) => { await ctx.answerCbQuery('Test Ended!'); return finishSoloSession(ctx.from.id, true); });

// =========================================================
// POLL ANSWER TRACKER (SPACED REPETITION + REFERRAL GATE)
// =========================================================
bot.on('poll_answer', async (ctx) => {
  try {
    const ans = ctx.pollAnswer;
    if (!ans.option_ids || ans.option_ids.length === 0) return;
    const uid = ans.user.id;
    const uname = escPlain(ans.user.first_name || ans.user.username || 'Student').substring(0, 18);
    const chosen = ans.option_ids[0];

    let pollMeta = pollCache.get(ans.poll_id);
    if (!pollMeta) {
      const pRes = await pool.query('SELECT chat_id, question_id, correct_index FROM poll_tracking WHERE poll_id=$1', [ans.poll_id]);
      if (pRes.rows.length === 0) return;
      pollMeta = {
        chat_id: Number(pRes.rows[0].chat_id),
        question_id: Number(pRes.rows[0].question_id),
        correct_index: Number(pRes.rows[0].correct_index),
        neg_marking: 0.25,
        ts: Date.now()
      };
      pollCache.set(ans.poll_id, pollMeta);
    }

    const { chat_id, question_id, correct_index, neg_marking } = pollMeta;
    const isRight = chosen === correct_index;
    const rInc = isRight ? 1 : 0;
    const wInc = isRight ? 0 : 1;
    const markDelta = isRight ? 1.0 : -neg_marking;
    const dayKey = getTodayKey();
    const monthKey = getMonthKey();

    const solo = soloSessions.get(uid);
    if (solo && solo.active && solo.currentPollId === ans.poll_id) {
      if (isRight) solo.right++; else solo.wrong++;
      solo.currentPollId = undefined;
      if (solo.nextTimer) clearTimeout(solo.nextTimer);
      solo.nextTimer = setTimeout(() => sendNextSoloQuestion(uid), 2000);
    }

    const writes: Promise<any>[] = [
      pool.query(
        'INSERT INTO test_scores (chat_id, user_id, username, right_count, wrong_count, net_marks) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (chat_id, user_id) DO UPDATE SET username=$3, right_count=test_scores.right_count+$4, wrong_count=test_scores.wrong_count+$5, net_marks=test_scores.net_marks+$6',
        [chat_id, uid, uname, rInc, wInc, markDelta]
      ),
      pool.query(
        'INSERT INTO daily_scores (day_key, chat_id, user_id, username, right_count, wrong_count, net_marks) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (day_key, chat_id, user_id) DO UPDATE SET username=$4, right_count=daily_scores.right_count+$5, wrong_count=daily_scores.wrong_count+$6, net_marks=daily_scores.net_marks+$7',
        [dayKey, chat_id, uid, uname, rInc, wInc, markDelta]
      ),
      pool.query(
        'INSERT INTO monthly_scores (month_key, user_id, username, right_count, wrong_count, net_marks) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (month_key, user_id) DO UPDATE SET username=$3, right_count=monthly_scores.right_count+$4, wrong_count=monthly_scores.wrong_count+$5, net_marks=monthly_scores.net_marks+$6',
        [monthKey, uid, uname, rInc, wInc, markDelta]
      ),
      pool.query(
        'UPDATE users SET quiz_answers_count = COALESCE(quiz_answers_count, 0) + 1 WHERE telegram_id = $1',
        [uid]
      )
    ];

    if (question_id > 0) {
      if (isRight) {
        // Spaced repetition: stage 0->1 (1d), 1->2 (3d), 2->3 (7d), >=3 delete (mastered!)
        writes.push(
          pool.query(
            `WITH upd AS (
               UPDATE user_mistakes
               SET review_stage = review_stage + 1,
                   next_review_at = NOW() + CASE review_stage WHEN 0 THEN INTERVAL '1 day' WHEN 1 THEN INTERVAL '3 days' ELSE INTERVAL '7 days' END
               WHERE user_id = $1 AND question_id = $2 AND review_stage < 2
               RETURNING 1
             )
             DELETE FROM user_mistakes WHERE user_id = $1 AND question_id = $2 AND review_stage >= 2`,
            [uid, question_id]
          )
        );
      } else {
        writes.push(
          pool.query(
            "INSERT INTO user_mistakes(user_id, question_id, wrong_at, review_stage, next_review_at) VALUES($1,$2,NOW(),0,NOW() + INTERVAL '1 day') ON CONFLICT (user_id, question_id) DO UPDATE SET wrong_at=NOW(), review_stage=0, next_review_at=NOW() + INTERVAL '1 day'",
            [uid, question_id]
          )
        );
      }
    }

    await Promise.allSettled(writes);
    await creditReferralIfEligible(uid);
  } catch (err) {
    logErr('poll_answer', err);
  }
});

// =========================================================
// LOBBY, REMINDERS (GROUP-SCOPED!) & CRON SCHEDULER
// =========================================================
bot.action(/^ready_quiz_(-?\d+)$/, async (ctx) => {
  const cid = Number(ctx.match[1]);
  if (activeTests.has(cid)) return ctx.answerCbQuery('क्विज़ पहले से चल रहा है!', { show_alert: true });
  const sub = getSubjectForHour(getISTDate().getUTCHours());
  if (isMaster(ctx.from.id)) {
    await ctx.answerCbQuery(`Admin Start: ${sub}`);
    await ctx.deleteMessage().catch(() => {});
    return startHourlySubjectTest(cid, sub, 0, true);
  }
  const lobby = (await getLobby(cid)) || { chatId: cid, subject: sub, readyUsers: {} };
  lobby.readyUsers[String(ctx.from.id)] = escPlain(ctx.from.first_name || 'Student').substring(0, 16);
  const readyCount = Object.keys(lobby.readyUsers).length;
  if (readyCount >= 3) {
    await deleteLobby(cid);
    await ctx.answerCbQuery('3 छात्र तैयार! क्विज़ शुरू हो रहा है!');
    await ctx.deleteMessage().catch(() => {});
    return startHourlySubjectTest(cid, lobby.subject, 0, true);
  }
  await saveLobby(lobby);
  await ctx.answerCbQuery(`आप जुड़ गए! (${readyCount}/3)`);
  return safeEdit(
    ctx,
    `🔔 <b>LIVE QUIZ LOBBY: ${escHtml(lobby.subject)}</b>\n• 👥 <b>Status:</b> ${readyCount}/3 तैयार (${escHtml(Object.values(lobby.readyUsers).join(', '))})`,
    Markup.inlineKeyboard([
      [Markup.button.callback(`🙋‍♂️ I'm Ready! (${readyCount}/3)`, `ready_quiz_${cid}`)],
      [Markup.button.callback('👑 Admin Start', `gstart_${cid}`)]
    ])
  );
});

const sendPreTestReminders = async (minsLeft: number) => {
  const nextSub = getNextISTHourSubject();
  const [meta, chs] = await Promise.all([
    getTopicSummaryMeta(nextSub),
    pool.query("SELECT * FROM channels WHERE is_active=TRUE AND approval_status='APPROVED'").catch(() => ({ rows: [] }))
  ]);

  for (const ch of chs.rows) {
    if (!isGroupAllowedToPost(ch).ok) continue;
    const cid = Number(ch.chat_id);
    // Group-scoped reminders: only mention users who actually played in THIS group!
    const grpUsers = await pool.query(
      'SELECT DISTINCT ds.user_id, ds.username FROM daily_scores ds INNER JOIN users u ON u.telegram_id = ds.user_id WHERE ds.chat_id = $1 AND u.alerts_enabled = TRUE AND u.is_banned = FALSE LIMIT 15',
      [cid]
    ).catch(() => ({ rows: [] }));
    const mentions = grpUsers.rows.map((u) => `<a href="tg://user?id=${u.user_id}">${escHtml(u.username || 'Student')}</a>`).join(', ');
    if (minsLeft === 1) {
      await clearTempGroupMessages(cid);
      const sent = await safeSend(
        cid,
        `🚨 <b>1 MIN LEFT — LIVE TEST</b>\n• 📘 <b>${escHtml(nextSub)}</b> (50 Qs)\n• 📌 ${escHtml(meta.currentTopic)}\n${mentions ? `• 🔔 ${mentions}` : ''}`,
        Markup.inlineKeyboard([[Markup.button.callback("🙋‍♂️ I'm Ready (0/3)", `ready_quiz_${cid}`), Markup.button.callback('👑 Admin Start', `gstart_${cid}`)]])
      );
      if (sent && 'message_id' in sent) {
        trackTempMessage(cid, sent.message_id);
        await bot.telegram.pinChatMessage(cid, sent.message_id, { disable_notification: false }).catch(() => {});
      }
    } else {
      const sent = await safeSend(cid, `⏰ <b>${minsLeft}m Left:</b> ${escHtml(nextSub)} — ${escHtml(meta.currentTopic)}${mentions ? `\n🔔 ${mentions}` : ''}`);
      if (sent && 'message_id' in sent) trackTempMessage(cid, sent.message_id);
    }
    await sleep(300);
  }
};

const announceDailyClosingReport = async () => {
  const dayKey = getTodayKey();
  const [giftTag, chs] = await Promise.all([
    getCfg('gift_tagline'),
    pool.query("SELECT chat_id FROM channels WHERE is_active=TRUE AND approval_status='APPROVED'").catch(() => ({ rows: [] }))
  ]);
  for (const c of chs.rows) {
    const cid = Number(c.chat_id);
    await clearTempGroupMessages(cid);
    const top = await pool.query('SELECT user_id, username, right_count, wrong_count, net_marks FROM daily_scores WHERE day_key=$1 AND chat_id=$2 ORDER BY net_marks DESC LIMIT 10', [dayKey, cid]).catch(() => ({ rows: [] }));
    let msg = `🌙 <b>DAILY CLOSING REPORT (${dayKey})</b> 🌙\n━━━━━━━━━━━━━━━━━━━━━\n`;
    if (top.rows.length === 0) msg += 'आज के सत्र समाप्त हुए। कल सुबह 8:00 AM से फिर लाइव टेस्ट!\n\n';
    else top.rows.forEach((r, i) => { msg += `${i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `🎖${i + 1}.`} <a href="tg://user?id=${r.user_id}">${escHtml(r.username)}</a> ➔ <b>${Number(r.net_marks).toFixed(2)} Pts</b>\n`; });
    msg += `\n${escHtml((giftTag || DEFAULT_GIFT_TAGLINE).replace(/\*/g, ''))}`;
    const sent = await safeSend(cid, msg);
    if (sent && 'message_id' in sent) await bot.telegram.pinChatMessage(cid, sent.message_id, { disable_notification: false }).catch(() => {});
    await sleep(300);
  }
};

cronTasks.push(
  cron.schedule('50 7-21 * * *', () => sendPreTestReminders(10), { timezone: 'Asia/Kolkata' }),
  cron.schedule('55 7-21 * * *', () => sendPreTestReminders(5), { timezone: 'Asia/Kolkata' }),
  cron.schedule('59 7-21 * * *', () => sendPreTestReminders(1), { timezone: 'Asia/Kolkata' }),
  cron.schedule('0 8-22 * * *', async () => {
    const sub = getSubjectForHour(getISTDate().getUTCHours());
    const chs = await pool.query("SELECT chat_id FROM channels WHERE is_active=TRUE AND approval_status='APPROVED'").catch(() => ({ rows: [] }));
    for (const c of chs.rows) { startHourlySubjectTest(Number(c.chat_id), sub, 0, false); await sleep(350); }
  }, { timezone: 'Asia/Kolkata' }),
  cron.schedule('0 23 * * *', () => announceDailyClosingReport(), { timezone: 'Asia/Kolkata' })
);

// =========================================================
// USER MENUS, SETTINGS, MISTAKES, PDF (STARS ONLY), REFER
// =========================================================
const renderMainMenu = async (ctx: any) => {
  const botUser = ctx.botInfo?.username || '';
  const giftTag = await getCfg('gift_tagline');
  const perms = 'post_messages+edit_messages+delete_messages+pin_messages+invite_users';
  const html =
    '🎓 <b>प्रोफेसर स्मार्ट लाइव टेस्ट सीरीज़ (V11 Pro)</b>\n' +
    '• ⏰ <b>Live:</b> 8:00 AM – 11:00 PM (14 Subjects + Full Mock)\n' +
    '• ⚡ <b>Smart Quiz:</b> Solo + Spaced-Repetition Mistakes + AI Doubt Helper\n' +
    '• ⭐ <b>Payments:</b> 1st A4 Paper FREE, Pro via <b>Telegram Stars</b>\n' +
    `• 💰 <b>Refer &amp; Earn:</b> ₹${REFERRAL_REWARD_INR}/Refer (after ${REFERRAL_MIN_ANSWERS} quiz Qs)\n\n${escHtml((giftTag || DEFAULT_GIFT_TAGLINE).replace(/\*/g, ''))}`;
  const kb: any[][] = [
    [Markup.button.callback('⚡ Solo Practice', 'u_practice'), Markup.button.callback('📓 My Mistakes', 'u_mistakes')],
    [Markup.button.callback('📊 Report Card', 'u_report'), Markup.button.callback('📄 A4 Paper (1st Free)', 'u_pdf_menu')],
    [Markup.button.callback('🎯 Exam & Alerts', 'u_prefs'), Markup.button.callback('📅 Schedule', 'u_sched')],
    [Markup.button.callback('🏆 Monthly Top 10', 'u_monthly'), Markup.button.callback(`💰 Refer (₹${REFERRAL_REWARD_INR})`, 'u_refer')],
    [Markup.button.callback('⚙️ My Groups (30d Free)', 'u_groups')],
    [
      Markup.button.url('➕ Add to Group', `https://t.me/${botUser}?startgroup=true&admin=${perms}`),
      Markup.button.url('📢 Add to Channel', `https://t.me/${botUser}?startchannel=true&admin=${perms}`)
    ]
  ];
  if (isMaster(ctx.from?.id)) kb.push([Markup.button.callback('👑 MASTER ADMIN PANEL', 'adm_home')]);
  return ctx.callbackQuery ? safeEdit(ctx, html, Markup.inlineKeyboard(kb)) : safeSend(ctx.chat.id, html, Markup.inlineKeyboard(kb));
};

const renderStudentReport = async (ctx: any) => {
  const uid = ctx.from.id;
  const [uRes, mRes, mistRes] = await Promise.all([
    pool.query('SELECT wallet_balance, referral_count, free_pdf_used, target_exam, quiz_answers_count FROM users WHERE telegram_id=$1', [uid]).catch(() => ({ rows: [] })),
    pool.query('SELECT right_count, wrong_count, net_marks FROM monthly_scores WHERE month_key=$1 AND user_id=$2', [getMonthKey(), uid]).catch(() => ({ rows: [] })),
    pool.query('SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE next_review_at <= NOW())::int AS due FROM user_mistakes WHERE user_id=$1', [uid]).catch(() => ({ rows: [{ total: 0, due: 0 }] }))
  ]);
  const u = uRes.rows[0] || { wallet_balance: 0, referral_count: 0, free_pdf_used: false, target_exam: 'UPSC / UPPSC', quiz_answers_count: 0 };
  const m = mRes.rows[0] || { right_count: 0, wrong_count: 0, net_marks: 0 };
  const tot = Number(m.right_count) + Number(m.wrong_count);
  const acc = tot > 0 ? ((Number(m.right_count) / tot) * 100).toFixed(1) : '0.0';
  const html =
    `📊 <b>STUDENT REPORT CARD</b>\n━━━━━━━━━━━━━━━━━━━━━\n` +
    `👤 ${escHtml(ctx.from.first_name || 'Student')} | 🎯 ${escHtml(u.target_exam)}\n` +
    `✅ सही: ${m.right_count} | ❌ गलत: ${m.wrong_count} | Accuracy: <b>${acc}%</b>\n` +
    `🏆 Monthly Net Marks: <b>${Number(m.net_marks || 0).toFixed(2)}</b>\n` +
    `📓 Mistakes: <b>${mistRes.rows[0]?.due || 0}</b> due / ${mistRes.rows[0]?.total || 0} total\n` +
    `📄 1st Free Paper: ${u.free_pdf_used ? 'Used (10⭐)' : 'Available 🟢'}\n` +
    `💰 Wallet: ₹${u.wallet_balance || 0} (${u.referral_count || 0} refers) | Total Qs: ${u.quiz_answers_count || 0}`;
  const kb = Markup.inlineKeyboard([
    [Markup.button.callback('📓 Revise Due Mistakes', 'u_mistakes'), Markup.button.callback('⚡ Solo Practice', 'u_practice')],
    [Markup.button.callback('📄 A4 Paper', 'u_pdf_menu'), Markup.button.callback('🔙 Menu', 'u_home')]
  ]);
  return ctx.callbackQuery ? safeEdit(ctx, html, kb) : safeSend(ctx.chat.id, html, kb);
};

const triggerMistakeRevision = async (ctx: any) => {
  const uid = ctx.from.id;
  const qRes = await pool.query(
    'SELECT q.* FROM questions q INNER JOIN user_mistakes um ON q.id = um.question_id WHERE um.user_id = $1 ORDER BY (um.next_review_at <= NOW()) DESC, um.next_review_at ASC LIMIT 10',
    [uid]
  ).catch(() => ({ rows: [] }));
  if (qRes.rows.length === 0) {
    const empty = '🎉 <b>आपकी Mistake Notebook खाली है!</b>';
    return ctx.callbackQuery ? safeEdit(ctx, empty, Markup.inlineKeyboard([[Markup.button.callback('⚡ Solo Practice', 'u_practice')], [Markup.button.callback('🔙 Menu', 'u_home')]])) : safeSend(ctx.chat.id, empty);
  }
  if (ctx.callbackQuery) await ctx.answerCbQuery('Starting Mistake Revision...');
  return launchSoloSession(ctx, 'MISTAKES', qRes.rows, 'MISTAKES');
};

const renderSoloPracticeMenu = async (ctx: any) => {
  const kb: any[][] = [];
  for (let i = 0; i < CORE_SUBJECTS.length; i += 2) {
    const row = [Markup.button.callback(`⚡ ${CORE_SUBJECTS[i]}`, `solo_${CORE_SUBJECTS[i]}`)];
    if (CORE_SUBJECTS[i + 1]) row.push(Markup.button.callback(`⚡ ${CORE_SUBJECTS[i + 1]}`, `solo_${CORE_SUBJECTS[i + 1]}`));
    kb.push(row);
  }
  kb.push([Markup.button.callback('🔥 MIXED FULL TEST (10 Qs)', 'solo_MIXED FULL TEST')]);
  kb.push([Markup.button.callback('🔙 Menu', 'u_home')]);
  const html = '⚡ <b>SOLO PRACTICE (Verified-First)</b>\nविषय चुनें — 10 सवाल + अंत में AI Explain &amp; Report बटन:';
  return ctx.callbackQuery ? safeEdit(ctx, html, Markup.inlineKeyboard(kb)) : safeSend(ctx.chat.id, html, Markup.inlineKeyboard(kb));
};

const renderPdfMenu = async (ctx: any) => {
  const uid = ctx.from.id;
  const uRes = await pool.query('SELECT free_pdf_used FROM users WHERE telegram_id=$1', [uid]).catch(() => ({ rows: [] }));
  const freeAvail = isMaster(uid) || !Boolean(uRes.rows[0]?.free_pdf_used);
  const kb: any[][] = [];
  for (let i = 0; i < SCHEDULE_15H.length; i += 2) {
    const tag = freeAvail ? '🆓 ' : '⭐ ';
    const row = [Markup.button.callback(tag + SCHEDULE_15H[i], `buy_pdf_${SCHEDULE_15H[i]}`)];
    if (SCHEDULE_15H[i + 1]) row.push(Markup.button.callback(tag + SCHEDULE_15H[i + 1], `buy_pdf_${SCHEDULE_15H[i + 1]}`));
    kb.push(row);
  }
  kb.push([Markup.button.callback('🔙 Menu', 'u_home')]);
  const html = `📄 <b>A4 WATERMARKED TEST PAPER</b>\n• 50 Qs (Verified-First) + OMR + Answer Key\n• Status: <b>${freeAvail ? '1st Download FREE 🟢' : '10 Telegram Stars ⭐'}</b>`;
  return ctx.callbackQuery ? safeEdit(ctx, html, Markup.inlineKeyboard(kb)) : safeSend(ctx.chat.id, html, Markup.inlineKeyboard(kb));
};

bot.start(async (ctx) => {
  const uid = ctx.from.id;
  const payload = ctx.startPayload || '';
  const refBy = payload.startsWith('ref_') && !isNaN(Number(payload.slice(4))) && Number(payload.slice(4)) !== uid ? Number(payload.slice(4)) : null;
  await pool.query(
    'INSERT INTO users(telegram_id, username, first_name, referred_by, ref_credited) VALUES($1,$2,$3,$4,FALSE) ON CONFLICT(telegram_id) DO UPDATE SET username=$2, first_name=$3',
    [uid, ctx.from.username || 'student', ctx.from.first_name || 'Student', refBy]
  ).catch(() => {});
  const fsub = await checkTwoFSub(uid);
  if (!fsub.ok) {
    const btns: any[][] = fsub.missing.map((m) => [Markup.button.url(m.title, m.link)]);
    btns.push([Markup.button.callback('✅ Verify & Start', 'verify_fsub')]);
    return safeSend(ctx.chat.id, '🔒 कृपया नीचे दिए गए आधिकारिक चैनल/ग्रुप जॉइन करें:', Markup.inlineKeyboard(btns));
  }
  return renderMainMenu(ctx);
});

bot.action('verify_fsub', async (ctx) => {
  const fsub = await checkTwoFSub(ctx.from.id);
  if (!fsub.ok) return ctx.answerCbQuery('कृपया पहले दोनों चैनल जॉइन करें!', { show_alert: true });
  await ctx.answerCbQuery('सत्यापन सफल!', { show_alert: true });
  return renderMainMenu(ctx);
});

bot.action('u_home', renderMainMenu);
bot.command('myreport', renderStudentReport);
bot.action('u_report', renderStudentReport);
bot.command('mistakes', triggerMistakeRevision);
bot.action('u_mistakes', triggerMistakeRevision);
bot.command('practice', renderSoloPracticeMenu);
bot.action('u_practice', renderSoloPracticeMenu);
bot.command('pdf', renderPdfMenu);
bot.action('u_pdf_menu', renderPdfMenu);

bot.command('startquiz', async (ctx) => {
  if (ctx.chat.type === 'private') return ctx.reply('यह कमांड ग्रुप में चलाएँ, या DM में /practice करें।');
  const sub = getSubjectForHour(getISTDate().getUTCHours());
  if (await isGroupAdminOrMaster(ctx, ctx.chat.id, ctx.from.id)) return startHourlySubjectTest(ctx.chat.id, sub, 0, true);
  return openThreePlayerLobby(ctx.chat.id, sub);
});

bot.command('stopquiz', async (ctx) => {
  if (ctx.chat.type === 'private') return finishSoloSession(ctx.from.id, true);
  if (!(await isGroupAdminOrMaster(ctx, ctx.chat.id, ctx.from.id))) return ctx.reply('केवल ग्रुप एडमिन ही टेस्ट रोक सकते हैं।');
  await stopTestInGroup(ctx.chat.id, true);
});

bot.action(/^solo_(.+)$/, async (ctx) => {
  const sub = normalizeSubject(ctx.match[1]);
  const chatId = ctx.chat?.id || ctx.from.id;
  await ctx.answerCbQuery(`Preparing ${sub}...`);
  const rows = await fetchQuestionsFast(chatId, sub, 10);
  if (rows.length === 0) return safeSend(chatId, `⚠️ अभी <b>${escHtml(sub)}</b> के प्रश्न उपलब्ध नहीं हैं।`);
  const vals = rows.map((_, i) => `($1, $${i + 2}, NOW())`).join(',');
  pool.query(`INSERT INTO asked_history(chat_id, question_id, asked_at) VALUES ${vals} ON CONFLICT DO NOTHING`, [chatId, ...rows.map((q) => q.id)]).catch(() => {});
  return launchSoloSession(ctx, sub, rows, 'SOLO');
});

bot.action(/^buy_pdf_(.+)$/, async (ctx) => {
  const sub = ctx.match[1];
  const uid = ctx.from.id;
  const destChat = ctx.chat?.id || uid;
  const buyer = { name: ctx.from.first_name || 'Student', userId: uid };
  if (isMaster(uid)) {
    await ctx.answerCbQuery('Admin Free Access...');
    return deliverOfflineTestPaper(bot, destChat, sub, buyer, false, false);
  }
  await pool.query('INSERT INTO users(telegram_id, username, first_name) VALUES($1,$2,$3) ON CONFLICT(telegram_id) DO NOTHING', [uid, ctx.from.username || 'student', ctx.from.first_name || 'Student']).catch(() => {});
  const claim = await pool.query('UPDATE users SET free_pdf_used = TRUE WHERE telegram_id = $1 AND COALESCE(free_pdf_used, FALSE) = FALSE RETURNING telegram_id', [uid]).catch(() => ({ rows: [] }));
  if (claim.rows.length > 0) {
    await ctx.answerCbQuery('Unlocking 1st FREE Paper!');
    return deliverOfflineTestPaper(bot, destChat, sub, buyer, false, true);
  }
  await ctx.answerCbQuery('Sending 10 Stars Invoice...');
  return sendPdfStarsInvoice(destChat, sub);
});

bot.action(/^pdf_txt_(.+)$/, async (ctx) => {
  await ctx.answerCbQuery('Sending .txt...');
  return deliverOfflineTestPaper(bot, ctx.chat?.id || ctx.from.id, ctx.match[1], { name: ctx.from.first_name || 'Student', userId: ctx.from.id }, true, false);
});

bot.action(/^pdf_comp_(.+)$/, async (ctx) => {
  await setUserState(ctx.from.id, { action: 'PDF_COMPLAINT', meta: ctx.match[1] });
  await ctx.answerCbQuery();
  return safeSend(ctx.chat?.id || ctx.from.id, '⚠️ अपनी समस्या लिखकर भेजें (/cancel रद्द करने के लिए):');
});

const renderRefer = async (ctx: any) => {
  const uid = ctx.from.id;
  const r = await pool.query('SELECT wallet_balance, referral_count, last_cleared_at FROM users WHERE telegram_id=$1', [uid]).catch(() => ({ rows: [] }));
  const u = r.rows[0] || { wallet_balance: 0, referral_count: 0, last_cleared_at: null };
  const refLink = `https://t.me/${ctx.botInfo?.username || ''}?start=ref_${uid}`;
  const html =
    `💰 <b>REFER &amp; EARN</b>\n• Reward: <b>₹${REFERRAL_REWARD_INR}/Refer</b> (दोस्त के ${REFERRAL_MIN_ANSWERS} quiz answers के बाद)\n` +
    `• Min Withdraw: ₹${MIN_WITHDRAW_INR} | Balance: <b>₹${u.wallet_balance || 0}</b> (${u.referral_count || 0} refers)\n` +
    `• Link: <code>${escHtml(refLink)}</code>`;
  const kb = Markup.inlineKeyboard([
    [Markup.button.url('📲 Share Link', `https://t.me/share/url?url=${encodeURIComponent(refLink)}&text=${encodeURIComponent('रोज़ लाइव क्विज़ और A4 Test Paper!')}`)],
    [Markup.button.callback(`💸 Withdraw ₹${MIN_WITHDRAW_INR}+`, 'u_withdraw')],
    [Markup.button.callback('🔙 Menu', 'u_home')]
  ]);
  return ctx.callbackQuery ? safeEdit(ctx, html, kb) : safeSend(ctx.chat.id, html, kb);
};
bot.command('refer', renderRefer);
bot.action('u_refer', renderRefer);

bot.action('u_withdraw', async (ctx) => {
  const r = await pool.query('SELECT wallet_balance FROM users WHERE telegram_id=$1', [ctx.from.id]).catch(() => ({ rows: [] }));
  const bal = Number(r.rows[0]?.wallet_balance || 0);
  if (bal < MIN_WITHDRAW_INR) return ctx.answerCbQuery(`न्यूनतम निकासी ₹${MIN_WITHDRAW_INR} है! (अभी ₹${bal})`, { show_alert: true });
  await setUserState(ctx.from.id, { action: 'SUBMIT_UPI' });
  await ctx.answerCbQuery();
  return safeSend(ctx.chat?.id || ctx.from.id, `🏦 <b>Withdrawal (₹${bal}):</b> अपनी सही UPI ID और नाम लिखकर भेजें (/cancel रद्द करने के लिए):`);
});

const renderSchedule = async (ctx: any) => {
  const hr = getISTDate().getUTCHours();
  let html = `📅 <b>15-HOUR SCHEDULE (8 AM – 11 PM IST)</b>\n🟢 Live: <b>${hr >= 8 && hr <= 22 ? escHtml(getSubjectForHour(hr)) : 'Closed'}</b>\n━━━━━━━━━━━━━━━━━━━━━\n`;
  SCHEDULE_15H.forEach((s, idx) => {
    const h = 8 + idx;
    const lbl = `${h > 12 ? h - 12 : h}:00 ${h >= 12 ? 'PM' : 'AM'} ➔ ${escHtml(s)}`;
    html += h === hr ? `👉 <b>${lbl} (LIVE)</b>\n` : `• ${lbl}\n`;
  });
  const kb = Markup.inlineKeyboard([[Markup.button.callback('🔙 Menu', 'u_home')]]);
  return ctx.callbackQuery ? safeEdit(ctx, html, kb) : safeSend(ctx.chat.id, html, kb);
};
bot.action('u_sched', renderSchedule);
bot.command('schedule', renderSchedule);

const renderMonthlyTop = async (ctx: any) => {
  const mk = getMonthKey();
  const top = await pool.query('SELECT user_id, username, right_count, wrong_count, net_marks FROM monthly_scores WHERE month_key=$1 ORDER BY net_marks DESC LIMIT 10', [mk]).catch(() => ({ rows: [] }));
  let html = `🏆 <b>MONTHLY TOP 10 (${mk})</b>\n━━━━━━━━━━━━━━━━━━━━━\n`;
  if (top.rows.length === 0) html += 'अभी स्कोरबोर्ड खाली है।\n';
  else top.rows.forEach((r, i) => { html += `${i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `🎖${i + 1}.`} <a href="tg://user?id=${r.user_id}">${escHtml(r.username)}</a> ➔ <b>${Number(r.net_marks).toFixed(2)} Pts</b>\n`; });
  const kb = Markup.inlineKeyboard([[Markup.button.callback('🔙 Menu', 'u_home')]]);
  return ctx.callbackQuery ? safeEdit(ctx, html, kb) : safeSend(ctx.chat.id, html, kb);
};
bot.action('u_monthly', renderMonthlyTop);
bot.command('monthlytop', renderMonthlyTop);

const renderPrefs = async (ctx: any) => {
  const r = await pool.query('SELECT target_exam, preferred_subjects, alerts_enabled FROM users WHERE telegram_id=$1', [ctx.from.id]).catch(() => ({ rows: [] }));
  const u = r.rows[0] || { target_exam: EXAMS[0], preferred_subjects: [], alerts_enabled: true };
  const subs: string[] = u.preferred_subjects || [];
  const kb: any[][] = [
    EXAMS.slice(0, 2).map((e) => Markup.button.callback((u.target_exam === e ? '✅ ' : '') + e, `setex_${e}`)),
    EXAMS.slice(2, 4).map((e) => Markup.button.callback((u.target_exam === e ? '✅ ' : '') + e, `setex_${e}`))
  ];
  for (let i = 0; i < CORE_SUBJECTS.length; i += 2) {
    const row = [Markup.button.callback((subs.includes(CORE_SUBJECTS[i]) ? '✅ ' : '⬜ ') + CORE_SUBJECTS[i], `setsub_${CORE_SUBJECTS[i]}`)];
    if (CORE_SUBJECTS[i + 1]) row.push(Markup.button.callback((subs.includes(CORE_SUBJECTS[i + 1]) ? '✅ ' : '⬜ ') + CORE_SUBJECTS[i + 1], `setsub_${CORE_SUBJECTS[i + 1]}`));
    kb.push(row);
  }
  kb.push([Markup.button.callback(`🔔 Alerts: ${u.alerts_enabled ? 'ON' : 'OFF'}`, 'tog_alert')]);
  kb.push([Markup.button.callback('💾 Save & Back', 'u_home')]);
  return safeEdit(ctx, '🎯 <b>अपनी परीक्षा और पसंदीदा विषय चुनें:</b>', Markup.inlineKeyboard(kb));
};
bot.action('u_prefs', renderPrefs);
bot.action(/^setex_(.+)$/, async (ctx) => { await pool.query('UPDATE users SET target_exam=$1 WHERE telegram_id=$2', [ctx.match[1], ctx.from.id]); return renderPrefs(ctx); });
bot.action(/^setsub_(.+)$/, async (ctx) => {
  const s = ctx.match[1];
  const r = await pool.query('SELECT preferred_subjects FROM users WHERE telegram_id=$1', [ctx.from.id]);
  let arr: string[] = r.rows[0]?.preferred_subjects || [];
  arr = arr.includes(s) ? arr.filter((x) => x !== s) : [...arr, s];
  await pool.query('UPDATE users SET preferred_subjects=$1 WHERE telegram_id=$2', [arr, ctx.from.id]);
  return renderPrefs(ctx);
});
bot.action('tog_alert', async (ctx) => { await pool.query('UPDATE users SET alerts_enabled = NOT alerts_enabled WHERE telegram_id=$1', [ctx.from.id]); return renderPrefs(ctx); });

// =========================================================
// GROUP MANAGEMENT & PER-GROUP CUSTOM SETTINGS
// =========================================================
const renderGroupPanel = async (ctx: any, chatId: number) => {
  const r = await pool.query('SELECT * FROM channels WHERE chat_id=$1', [chatId]).catch(() => ({ rows: [] }));
  if (r.rows.length === 0) return;
  const g = r.rows[0];
  const perm = isGroupAllowedToPost(g);
  const lang = g.language_pref || 'ALL';
  const timer = Number(g.timer_sec || 0);
  const neg = Number(g.neg_marking ?? 0.25);

  const html =
    `⚙️ <b>Group Panel: ${escHtml(g.title)}</b>\n` +
    `• ID: <code>${g.chat_id}</code> | Live: ${activeTests.has(chatId) ? 'RUNNING 🟢' : 'IDLE ⚪'}\n` +
    `• Schedule: ${g.is_active ? 'ON 🟢' : 'OFF 🔴'} | Plan: ${perm.ok ? `${perm.reason} (${perm.daysLeft}d)` : 'EXPIRED ❌'}\n` +
    `• Lang: <b>${escHtml(lang)}</b> | Timer: <b>${timer > 0 ? `${timer}s` : 'Auto'}</b> | Neg: <b>-${neg.toFixed(2)}</b>\n` +
    `• Header: ${escHtml(g.custom_caption || 'Default')}`;

  const kb: any[][] = [
    [Markup.button.callback('▶️ Start Now', `gstart_${chatId}`), Markup.button.callback('🛑 Stop', `pause_test_${chatId}`)],
    [Markup.button.callback(g.is_active ? '🔕 Schedule OFF' : '🔔 Schedule ON', `gtog_${chatId}`), Markup.button.callback('✍️ Header', `gcap_${chatId}`)],
    [Markup.button.callback(`🌐 Lang: ${lang}`, `glang_${chatId}`), Markup.button.callback(`⏱ Timer: ${timer > 0 ? `${timer}s` : 'Auto'}`, `gtmr_${chatId}`), Markup.button.callback(`⚖️ Neg: -${neg.toFixed(2)}`, `gneg_${chatId}`)],
    [Markup.button.callback('⭐ Upgrade 1 Year Pro (100 Stars)', `gpay_${chatId}`)]
  ];
  if (isMaster(ctx.from.id)) kb.push([Markup.button.callback('✅ +30d', `adm_app_${chatId}`), Markup.button.callback('⭐ +1Yr', `adm_yr_${chatId}`), Markup.button.callback('🚫 Block', `adm_rej_${chatId}`)]);
  kb.push([Markup.button.callback('🔙 Groups', 'u_groups')]);
  return safeEdit(ctx, html, Markup.inlineKeyboard(kb));
};

bot.action('u_groups', async (ctx) => {
  const r = isMaster(ctx.from.id)
    ? await pool.query('SELECT * FROM channels ORDER BY title LIMIT 30').catch(() => ({ rows: [] }))
    : await pool.query('SELECT * FROM channels WHERE owner_id=$1', [ctx.from.id]).catch(() => ({ rows: [] }));
  if (r.rows.length === 0) return safeEdit(ctx, '📢 कोई ग्रुप अभी लिंक नहीं है। बॉट को अपने ग्रुप में Admin बनाएँ (30 दिन फ्री ट्रायल)।', Markup.inlineKeyboard([[Markup.button.callback('🔙 Menu', 'u_home')]]));
  const kb = r.rows.map((g) => [Markup.button.callback(`${g.is_active ? '🟢 ' : '🔴 '}${g.title} (${isGroupAllowedToPost(g).daysLeft}d)`, `gpanel_${g.chat_id}`)]);
  kb.push([Markup.button.callback('🔙 Menu', 'u_home')]);
  return safeEdit(ctx, '⚙️ <b>ग्रुप / चैनल चुनें:</b>', Markup.inlineKeyboard(kb));
});

bot.action(/^gpanel_(-?\d+)$/, async (ctx) => {
  const cid = Number(ctx.match[1]);
  if (!(await canManageChannel(ctx, cid, ctx.from.id))) return ctx.answerCbQuery('अनुमति नहीं है।', { show_alert: true });
  return renderGroupPanel(ctx, cid);
});
bot.action(/^gtog_(-?\d+)$/, async (ctx) => {
  const cid = Number(ctx.match[1]);
  if (!(await canManageChannel(ctx, cid, ctx.from.id))) return ctx.answerCbQuery('अनुमति नहीं है।', { show_alert: true });
  await pool.query('UPDATE channels SET is_active = NOT is_active WHERE chat_id=$1', [cid]);
  return renderGroupPanel(ctx, cid);
});
bot.action(/^glang_(-?\d+)$/, async (ctx) => {
  const cid = Number(ctx.match[1]);
  if (!(await canManageChannel(ctx, cid, ctx.from.id))) return ctx.answerCbQuery('अनुमति नहीं है।', { show_alert: true });
  const r = await pool.query('SELECT language_pref FROM channels WHERE chat_id=$1', [cid]);
  const order = ['ALL', 'Hindi', 'English', 'bilingual'];
  const next = order[(order.indexOf(r.rows[0]?.language_pref || 'ALL') + 1) % order.length];
  await pool.query('UPDATE channels SET language_pref=$1 WHERE chat_id=$2', [next, cid]);
  return renderGroupPanel(ctx, cid);
});
bot.action(/^gtmr_(-?\d+)$/, async (ctx) => {
  const cid = Number(ctx.match[1]);
  if (!(await canManageChannel(ctx, cid, ctx.from.id))) return ctx.answerCbQuery('अनुमति नहीं है।', { show_alert: true });
  const r = await pool.query('SELECT timer_sec FROM channels WHERE chat_id=$1', [cid]);
  const order = [0, 15, 25, 35, 45];
  const next = order[(order.indexOf(Number(r.rows[0]?.timer_sec || 0)) + 1) % order.length];
  await pool.query('UPDATE channels SET timer_sec=$1 WHERE chat_id=$2', [next, cid]);
  return renderGroupPanel(ctx, cid);
});
bot.action(/^gneg_(-?\d+)$/, async (ctx) => {
  const cid = Number(ctx.match[1]);
  if (!(await canManageChannel(ctx, cid, ctx.from.id))) return ctx.answerCbQuery('अनुमति नहीं है।', { show_alert: true });
  const r = await pool.query('SELECT neg_marking FROM channels WHERE chat_id=$1', [cid]);
  const curr = Number(r.rows[0]?.neg_marking ?? 0.25);
  const next = curr === 0 ? 0.25 : curr === 0.25 ? 0.33 : 0;
  await pool.query('UPDATE channels SET neg_marking=$1 WHERE chat_id=$2', [next, cid]);
  return renderGroupPanel(ctx, cid);
});
bot.action(/^gcap_(-?\d+)$/, async (ctx) => {
  const cid = Number(ctx.match[1]);
  if (!(await canManageChannel(ctx, cid, ctx.from.id))) return ctx.answerCbQuery('अनुमति नहीं है।', { show_alert: true });
  await setUserState(ctx.from.id, { action: 'SET_GRP_CAP', targetId: cid });
  await ctx.answerCbQuery();
  return safeSend(ctx.chat?.id || ctx.from.id, '✍️ कस्टम लाइन लिखें (/cancel रद्द करने के लिए):');
});
bot.action(/^gpay_(-?\d+)$/, async (ctx) => { await ctx.answerCbQuery('Sending 100 Stars Invoice...'); return sendGroupStarsInvoice(ctx.chat?.id || ctx.from.id, Number(ctx.match[1])); });
bot.action(/^gstart_(-?\d+)$/, async (ctx) => {
  const cid = Number(ctx.match[1]);
  const sub = getSubjectForHour(getISTDate().getUTCHours());
  if (await isGroupAdminOrMaster(ctx, cid, ctx.from.id)) { await ctx.answerCbQuery(`Starting ${sub}...`); return startHourlySubjectTest(cid, sub, 0, true); }
  await ctx.answerCbQuery('Opening Lobby...');
  return openThreePlayerLobby(cid, sub);
});
bot.action(/^pause_test_(-?\d+)$/, async (ctx) => {
  const cid = Number(ctx.match[1]);
  if (!(await isGroupAdminOrMaster(ctx, cid, ctx.from.id))) return ctx.answerCbQuery('केवल ग्रुप एडमिन!', { show_alert: true });
  await stopTestInGroup(cid, true);
  return ctx.answerCbQuery('Test paused!');
});

bot.on('my_chat_member', async (ctx) => {
  try {
    const st = ctx.myChatMember.new_chat_member.status;
    const chat: any = ctx.myChatMember.chat;
    if (['group', 'supergroup', 'channel'].includes(chat.type) && ['administrator', 'member'].includes(st)) {
      await pool.query(
        "INSERT INTO channels(chat_id, title, chat_type, owner_id, is_active, approval_status, trial_ends_at) VALUES($1,$2,$3,$4,TRUE,'APPROVED', NOW() + INTERVAL '30 days') ON CONFLICT(chat_id) DO UPDATE SET title=$2, chat_type=$3, is_active=TRUE",
        [chat.id, chat.title || 'Quiz Group', chat.type, ctx.myChatMember.from.id]
      );
      await safeSend(chat.id, `🎓 <b>Professor Quiz Bot "${escHtml(chat.title)}" से जुड़ गया!</b>\n30-Day Free Trial Active (बाद में 100 ⭐/Year)!`);
    }
  } catch (err) { logErr('my_chat_member', err); }
});

// =========================================================
// ADMIN PANEL: REVIEW QUEUE, PAYOUT LEDGER & ANALYTICS KPIs
// =========================================================
const renderAdmin = async (ctx: any) => {
  if (!isMaster(ctx.from?.id)) return ctx.reply('केवल मास्टर एडमिन के लिए।');
  const [uRes, gRes, qStats, revRes, payRes, facOn, verOn, webOn, fsubOn, minCfg] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS c FROM users').catch(() => ({ rows: [{ c: 0 }] })),
    pool.query('SELECT COUNT(*)::int AS c FROM channels WHERE is_active=TRUE').catch(() => ({ rows: [{ c: 0 }] })),
    getSubjectStats(),
    pool.query("SELECT COUNT(*) FILTER (WHERE status IN ('needs_review','pending_review'))::int AS q_rev FROM questions").catch(() => ({ rows: [{ q_rev: 0 }] })),
    pool.query("SELECT COUNT(*)::int AS p_cnt FROM payout_requests WHERE status='pending'").catch(() => ({ rows: [{ p_cnt: 0 }] })),
    getCfg('factory_on'),
    getCfg('verifier_on'),
    getCfg('verifier_web_search'),
    getCfg('fsub_enabled'),
    getCfg('min_participants_enabled')
  ]);
  const vStat = getVerifierTelemetry();

  const html =
    `👑 <b>MASTER ADMIN (V12 Self-Healing AI)</b>\n` +
    `• DB: ${escHtml(dbStatusText)} | Groq Keys: <b>${vStat.groq.keysConfigured}</b> (cooling: ${vStat.groq.coolingPairs})\n` +
    `• Users: <b>${uRes.rows[0].c}</b> | Groups: <b>${gRes.rows[0].c}</b> | Live: <b>${activeTests.size}</b>\n` +
    `• Active Bank: <b>${qStats.total}</b> (✓ <b>${qStats.verifiedTotal}</b> Verified)\n` +
    `• Review Queue: <b>${revRes.rows[0].q_rev}</b> (Ready Repair: <b>${vStat.readyToRepair}</b>) | Payouts: <b>${payRes.rows[0].p_cnt}</b>\n` +
    `• <b>AI Verifier:</b> ${verOn !== 'false' ? '🟢 ON' : '⏸ PAUSED'} | Web Search: ${webOn !== 'false' ? 'ON' : 'OFF'}\n` +
    `• <b>Today:</b> ✓${vStat.todayVerified} Verified | 🔧${vStat.todayHealed} Healed | ⚠️${vStat.todayFlagged} Flagged | 🗄${vStat.todayArchived} Archived\n` +
    `• <i>${escHtml(vStat.lastAction)}</i>\n` +
    `• Seeder: <b>${facOn === 'true' ? 'AUTO' : 'PAUSED'}</b> | ${escHtml(lastSeedReport)}`;

  const kb: any[][] = [
    [Markup.button.callback(`🔧 Repair 1 Now`, 'adm_rep1'), Markup.button.callback(`🔎 Audit 5 Now`, 'adm_aud5')],
    [Markup.button.callback(verOn !== 'false' ? '⏸ Pause Verifier' : '▶️ Resume Verifier', 'adm_tog_ver'), Markup.button.callback(webOn !== 'false' ? '🌐 Web Search ON' : '🌐 Web Search OFF', 'adm_tog_web')],
    [Markup.button.callback(`📋 Review Queue (${revRes.rows[0].q_rev})`, 'adm_review'), Markup.button.callback('📈 Analytics KPIs', 'adm_kpis')],
    [Markup.button.callback(`💸 Payouts (${payRes.rows[0].p_cnt})`, 'adm_payouts'), Markup.button.callback(`⚡ Seed +${SEED_BATCH_SIZE} Qs`, 'adm_gen10')],
    [Markup.button.callback(facOn === 'true' ? '⏸ Pause Seeder' : '▶️ Resume Seeder', 'adm_tog_fac'), Markup.button.callback(minCfg !== 'false' ? '🔴 3-User Lobby OFF' : '🟢 3-User Lobby ON', 'adm_tog_min')],
    [Markup.button.callback(fsubOn === 'true' ? '🔴 FSub OFF' : '🟢 FSub ON', 'adm_tog_fsub'), Markup.button.callback('🔄 Sync DB & Reset', 'adm_chk_db')],
    [Markup.button.callback('🚀 Start All Groups', 'adm_start_all'), Markup.button.callback('🛑 Stop All', 'adm_stop_all')],
    [Markup.button.callback('🎁 Edit Reward Tag', 'adm_gift'), Markup.button.callback('📢 Broadcast', 'adm_bc')],
    [Markup.button.callback('⚙️ Groups', 'u_groups'), Markup.button.callback('🔙 Menu', 'u_home')]
  ];
  return ctx.callbackQuery ? safeEdit(ctx, html, Markup.inlineKeyboard(kb)) : safeSend(ctx.chat.id, html, Markup.inlineKeyboard(kb));
};

const renderReviewNext = async (ctx: any) => {
  if (!isMaster(ctx.from.id)) return;
  const r = await pool.query(
    "SELECT id, subject, topic, status, question_text, option_a, option_b, option_c, option_d, correct_option, explanation, review_note FROM questions WHERE status IN ('needs_review','pending_review') ORDER BY (status='pending_review') DESC, id DESC LIMIT 1"
  ).catch(() => ({ rows: [] }));
  if (r.rows.length === 0) return safeEdit(ctx, '🎉 Review Queue खाली है!', Markup.inlineKeyboard([[Markup.button.callback('🔙 Admin', 'adm_home')]]));
  const q = r.rows[0];
  const html =
    `🔎 <b>REVIEW #${q.id}</b> [${escHtml(q.status)}] | ${escHtml(q.subject)}\n` +
    (q.review_note ? `⚠️ <i>${escHtml(q.review_note)}</i>\n` : '') +
    `\n<b>Q:</b> ${escHtml(q.question_text)}\nA) ${escHtml(q.option_a)}\nB) ${escHtml(q.option_b)}\nC) ${escHtml(q.option_c)}\nD) ${escHtml(q.option_d)}\n` +
    `✅ Ans: <b>${escHtml(q.correct_option)}</b>\n💡 ${escHtml(q.explanation || '')}`;
  return safeEdit(ctx, html, Markup.inlineKeyboard([
    [Markup.button.callback('✅ Verify', `rev_ok_${q.id}`), Markup.button.callback('🗄 Archive', `rev_arc_${q.id}`)],
    [Markup.button.callback('⏭ Next', 'adm_review'), Markup.button.callback('🔙 Admin', 'adm_home')]
  ]));
};

bot.command('admin', renderAdmin);
bot.command('stats', renderAdmin);
bot.command('audit', renderAdmin);
bot.command('verifier', renderAdmin);
bot.action('adm_home', renderAdmin);
bot.action('adm_review', renderReviewNext);
bot.action('adm_tog_ver', async (ctx) => { if (!isMaster(ctx.from.id)) return; await setCfg('verifier_on', (await getCfg('verifier_on')) === 'false' ? 'true' : 'false'); return renderAdmin(ctx); });
bot.action('adm_tog_web', async (ctx) => { if (!isMaster(ctx.from.id)) return; await setCfg('verifier_web_search', (await getCfg('verifier_web_search')) === 'false' ? 'true' : 'false'); return renderAdmin(ctx); });
bot.action('adm_rep1', async (ctx) => {
  if (!isMaster(ctx.from.id)) return;
  await ctx.answerCbQuery('Web-verifying & repairing 1 flagged Q...');
  const r = await repairAndReverifyOne();
  await safeSend(ctx.chat?.id || ctx.from.id, `🔧 ${escHtml(r.summary)}`);
  return renderAdmin(ctx);
});
bot.action('adm_aud5', async (ctx) => {
  if (!isMaster(ctx.from.id)) return;
  await ctx.answerCbQuery('Auditing 5 queued Qs...');
  const r = await runAuditBatch(5);
  await safeSend(ctx.chat?.id || ctx.from.id, `🔎 ${escHtml(r.summary)}`);
  return renderAdmin(ctx);
});
bot.action(/^rev_ok_(\d+)$/, async (ctx) => {
  if (!isMaster(ctx.from.id)) return;
  await pool.query("UPDATE questions SET status='verified', verified_by='admin-manual', verified_at=NOW(), review_note=NULL WHERE id=$1", [Number(ctx.match[1])]);
  await ctx.answerCbQuery('Marked Verified!');
  return renderReviewNext(ctx);
});
bot.action(/^rev_arc_(\d+)$/, async (ctx) => {
  if (!isMaster(ctx.from.id)) return;
  await pool.query("UPDATE questions SET status='archived', verified_by='admin-manual', verified_at=NOW() WHERE id=$1", [Number(ctx.match[1])]);
  await ctx.answerCbQuery('Archived (not deleted)!');
  return renderReviewNext(ctx);
});

bot.action('adm_kpis', async (ctx) => {
  if (!isMaster(ctx.from.id)) return;
  const [stRes, evRes, starsRes] = await Promise.all([
    pool.query('SELECT status, COUNT(*)::int AS c FROM questions GROUP BY 1 ORDER BY c DESC').catch(() => ({ rows: [] })),
    pool.query("SELECT event_type, COUNT(*)::int AS c FROM analytics_events WHERE created_at > NOW() - INTERVAL '7 days' GROUP BY 1 ORDER BY c DESC").catch(() => ({ rows: [] })),
    pool.query("SELECT COALESCE(SUM((meta->>'stars')::int), 0)::int AS s FROM analytics_events WHERE event_type LIKE 'stars_payment_%'").catch(() => ({ rows: [{ s: 0 }] }))
  ]);
  const stLines = stRes.rows.map((r) => `• ${r.status}: <b>${r.c}</b>`).join('\n');
  const evLines = evRes.rows.map((r) => `• ${r.event_type}: <b>${r.c}</b>`).join('\n') || '• No events yet';
  const html = `📈 <b>ANALYTICS KPIs</b>\n\n<b>Questions Status:</b>\n${stLines}\n\n<b>Last 7 Days Events:</b>\n${evLines}\n\n⭐ <b>Total Stars Revenue:</b> ${starsRes.rows[0]?.s || 0} ⭐`;
  return safeEdit(ctx, html, Markup.inlineKeyboard([[Markup.button.callback('🔙 Admin', 'adm_home')]]));
});

bot.action('adm_payouts', async (ctx) => {
  if (!isMaster(ctx.from.id)) return;
  const r = await pool.query("SELECT id, user_id, first_name, amount, upi_details FROM payout_requests WHERE status='pending' ORDER BY requested_at ASC LIMIT 5").catch(() => ({ rows: [] }));
  if (r.rows.length === 0) return safeEdit(ctx, '✅ कोई pending payout request नहीं है।', Markup.inlineKeyboard([[Markup.button.callback('🔙 Admin', 'adm_home')]]));
  const p = r.rows[0];
  return safeEdit(
    ctx,
    `💸 <b>PAYOUT #${p.id}</b>\n👤 ${escHtml(p.first_name || 'User')} (<code>${p.user_id}</code>)\n💰 Amount: <b>₹${p.amount}</b>\n🏦 UPI: <code>${escHtml(p.upi_details)}</code>`,
    Markup.inlineKeyboard([
      [Markup.button.callback('✅ Mark Paid', `pay_paid_${p.id}`), Markup.button.callback('❌ Reject & Refund', `pay_rej_${p.id}`)],
      [Markup.button.callback('🔙 Admin', 'adm_home')]
    ])
  );
});

bot.action(/^pay_paid_(\d+)$/, async (ctx) => {
  if (!isMaster(ctx.from.id)) return;
  const pid = Number(ctx.match[1]);
  const r = await pool.query("UPDATE payout_requests SET status='paid', resolved_at=NOW() WHERE id=$1 AND status='pending' RETURNING user_id, amount", [pid]);
  if (r.rows.length > 0) await safeSend(Number(r.rows[0].user_id), `✅ <b>भुगतान सफल (₹${r.rows[0].amount})!</b>`);
  await ctx.answerCbQuery('Marked Paid!');
  return renderAdmin(ctx);
});

bot.action(/^pay_rej_(\d+)$/, async (ctx) => {
  if (!isMaster(ctx.from.id)) return;
  const pid = Number(ctx.match[1]);
  const r = await pool.query("UPDATE payout_requests SET status='rejected', resolved_at=NOW() WHERE id=$1 AND status='pending' RETURNING user_id, amount", [pid]);
  if (r.rows.length > 0) {
    await pool.query('UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + $2 WHERE telegram_id=$1', [r.rows[0].user_id, r.rows[0].amount]);
    await safeSend(Number(r.rows[0].user_id), `ℹ️ आपकी ₹${r.rows[0].amount} payout रिक्वेस्ट reject हो गई और राशि वापस वॉलेट में जोड़ दी गई है।`);
  }
  await ctx.answerCbQuery('Rejected & Refunded!');
  return renderAdmin(ctx);
});

bot.action('adm_tog_fac', async (ctx) => { if (!isMaster(ctx.from.id)) return; await setCfg('factory_on', (await getCfg('factory_on')) === 'true' ? 'false' : 'true'); return renderAdmin(ctx); });
bot.action('adm_tog_fsub', async (ctx) => { if (!isMaster(ctx.from.id)) return; await setCfg('fsub_enabled', (await getCfg('fsub_enabled')) === 'true' ? 'false' : 'true'); return renderAdmin(ctx); });
bot.action('adm_tog_min', async (ctx) => { if (!isMaster(ctx.from.id)) return; await setCfg('min_participants_enabled', (await getCfg('min_participants_enabled')) !== 'false' ? 'false' : 'true'); return renderAdmin(ctx); });
bot.action('adm_chk_db', async (ctx) => { if (!isMaster(ctx.from.id)) return; await ctx.answerCbQuery('Syncing...'); await initDB(); await runDatabaseAutoCleaner(); resetSeederCooldowns(); return renderAdmin(ctx); });
bot.action('adm_gen10', async (ctx) => {
  if (!isMaster(ctx.from.id)) return;
  await ctx.answerCbQuery(`Seeding +${SEED_BATCH_SIZE}...`);
  const r = await generateQuestionsBatch(undefined, true);
  await safeSend(ctx.chat?.id || ctx.from.id, r.ok ? `✅ +${r.count} Qs [${escHtml(r.sub)}]` : `ℹ️ ${escHtml(r.error || 'No new Qs')}`);
  return renderAdmin(ctx);
});
bot.action('adm_start_all', async (ctx) => {
  if (!isMaster(ctx.from.id)) return;
  const sub = getSubjectForHour(getISTDate().getUTCHours());
  const chs = await pool.query("SELECT chat_id FROM channels WHERE is_active=TRUE AND approval_status='APPROVED'").catch(() => ({ rows: [] }));
  await ctx.answerCbQuery(`Starting ${sub} in ${chs.rows.length} groups`);
  for (const c of chs.rows) { startHourlySubjectTest(Number(c.chat_id), sub, 0, true); await sleep(300); }
});
bot.action('adm_stop_all', async (ctx) => { if (!isMaster(ctx.from.id)) return; await Promise.allSettled(Array.from(activeTests.keys()).map((cid) => stopTestInGroup(cid, true))); await ctx.answerCbQuery('Stopped all!'); });
bot.action(/^adm_app_(-?\d+)$/, async (ctx) => { if (!isMaster(ctx.from.id)) return; await pool.query("UPDATE channels SET approval_status='APPROVED', trial_ends_at=NOW()+INTERVAL '30 days', is_active=TRUE WHERE chat_id=$1", [Number(ctx.match[1])]); await ctx.answerCbQuery('Approved +30d'); });
bot.action(/^adm_yr_(-?\d+)$/, async (ctx) => { if (!isMaster(ctx.from.id)) return; await pool.query("UPDATE channels SET approval_status='APPROVED', sub_ends_at=NOW()+INTERVAL '365 days', is_active=TRUE WHERE chat_id=$1", [Number(ctx.match[1])]); await ctx.answerCbQuery('Granted +1Yr'); });
bot.action(/^adm_rej_(-?\d+)$/, async (ctx) => { if (!isMaster(ctx.from.id)) return; const cid = Number(ctx.match[1]); await stopTestInGroup(cid, false); await pool.query("UPDATE channels SET approval_status='REJECTED', is_active=FALSE WHERE chat_id=$1", [cid]); await ctx.answerCbQuery('Blocked'); });
bot.action('adm_gift', async (ctx) => { if (!isMaster(ctx.from.id)) return; await setUserState(ctx.from.id, { action: 'SET_GIFT' }); return safeSend(ctx.chat?.id || ctx.from.id, '🎁 नया Reward tagline लिखें (/cancel):'); });
bot.action('adm_bc', async (ctx) => { if (!isMaster(ctx.from.id)) return; await setUserState(ctx.from.id, { action: 'BC_NORM' }); return safeSend(ctx.chat?.id || ctx.from.id, '📢 Broadcast मैसेज भेजें (/cancel):'); });
bot.command('cancel', async (ctx) => { await clearUserState(ctx.from.id); ctx.reply('रद्द किया गया।'); });

bot.on('message', async (ctx) => {
  const st = await getUserState(ctx.from.id);
  if (!st) return;

  if (st.action === 'PDF_COMPLAINT' && 'text' in ctx.message) {
    await clearUserState(ctx.from.id);
    if (ADMIN_ID) await safeSend(ADMIN_ID, `⚠️ <b>PDF COMPLAINT</b>\nUser: ${ctx.from.id} | Subject: ${escHtml(st.meta)}\n${escHtml(ctx.message.text)}`);
    return safeSend(ctx.chat.id, '✅ आपकी शिकायत एडमिन को भेज दी गई।');
  }

  if (st.action === 'SUBMIT_UPI' && 'text' in ctx.message) {
    await clearUserState(ctx.from.id);
    const upi = ctx.message.text.trim().substring(0, 120);
    const uid = ctx.from.id;
    const clearDate = getISTDate().toLocaleDateString('hi-IN');
    // Atomic debit + payout_requests ledger entry (preserves referred_by history!)
    const debit = await pool.query(
      `WITH prev AS (
         SELECT telegram_id, wallet_balance, first_name FROM users
         WHERE telegram_id=$1 AND COALESCE(wallet_balance, 0) >= $2 FOR UPDATE
       ),
       upd AS (
         UPDATE users u SET wallet_balance=0, last_cleared_at=$3 FROM prev WHERE u.telegram_id=prev.telegram_id
         RETURNING prev.telegram_id, prev.wallet_balance AS old_bal, prev.first_name
       )
       INSERT INTO payout_requests(user_id, first_name, amount, upi_details, status)
       SELECT telegram_id, first_name, old_bal, $4, 'pending' FROM upd
       RETURNING id, amount, first_name`,
      [uid, MIN_WITHDRAW_INR, clearDate, upi]
    ).catch((err) => { logErr('submitUpi', err); return { rows: [] }; });

    if (debit.rows.length === 0) return safeSend(ctx.chat.id, `❌ बैलेंस ₹${MIN_WITHDRAW_INR} से कम है या रिक्वेस्ट पहले ही दर्ज है।`);
    const p = debit.rows[0];
    if (ADMIN_ID) {
      await safeSend(ADMIN_ID, `💸 <b>PAYOUT #${p.id} (₹${p.amount})</b>\n${escHtml(p.first_name)} (${uid})\nUPI: <code>${escHtml(upi)}</code>`, Markup.inlineKeyboard([[Markup.button.callback('✅ Paid', `pay_paid_${p.id}`), Markup.button.callback('❌ Reject', `pay_rej_${p.id}`)]]));
    }
    return safeSend(ctx.chat.id, `✅ Payout Request <b>#${p.id}</b> (₹${p.amount}) दर्ज हो गई!`);
  }

  if (st.action === 'SET_GRP_CAP' && st.targetId && 'text' in ctx.message) {
    await clearUserState(ctx.from.id);
    if (!(await canManageChannel(ctx, st.targetId, ctx.from.id))) return safeSend(ctx.chat.id, 'अनुमति नहीं है।');
    await pool.query('UPDATE channels SET custom_caption=$1 WHERE chat_id=$2', [ctx.message.text.trim().substring(0, 120), st.targetId]);
    await safeSend(ctx.chat.id, '✅ कैप्शन सेव हो गया!');
    return renderGroupPanel(ctx, st.targetId);
  }

  if (!isMaster(ctx.from.id)) return;
  await clearUserState(ctx.from.id);
  if (st.action === 'SET_GIFT' && 'text' in ctx.message) { await setCfg('gift_tagline', ctx.message.text.trim()); return safeSend(ctx.chat.id, '✅ Tagline updated!'); }
  if (st.action === 'BC_NORM') {
    const [us, gs] = await Promise.all([
      pool.query('SELECT telegram_id FROM users').catch(() => ({ rows: [] })),
      pool.query('SELECT chat_id FROM channels WHERE is_active=TRUE').catch(() => ({ rows: [] }))
    ]);
    for (const u of us.rows) { await ctx.telegram.copyMessage(u.telegram_id, ctx.chat.id, ctx.message.message_id).catch(() => {}); await sleep(80); }
    for (const g of gs.rows) { await ctx.telegram.copyMessage(g.chat_id, ctx.chat.id, ctx.message.message_id).catch(() => {}); await sleep(120); }
    return safeSend(ctx.chat.id, '✅ Broadcast Complete!');
  }
});

const scheduleNextAutoSeed = async (delayMs?: number) => {
  if (isShuttingDown) return;
  if (autoSeedTimer) clearTimeout(autoSeedTimer);
  const keyCount = Math.max(1, collectGroqKeys().length);
  const nextMs = delayMs || Math.max(18000, Math.round(54000 / keyCount));
  autoSeedTimer = setTimeout(async () => {
    if (isShuttingDown) return;
    try {
      const vt = await runAutonomousVerificationTick();
      if (vt.rateLimited) {
        return scheduleNextAutoSeed(180000);
      }
      // Once backlog drains below threshold, automatically seed fresh web-grounded double-verified questions!
      if (vt.backlogRemaining <= BACKLOG_PRIORITY_THRESHOLD) {
        const sr = await generateQuestionsBatch().catch(() => ({ allRateLimited: false } as any));
        if (sr?.allRateLimited) return scheduleNextAutoSeed(180000);
      }
      if (vt.didWork) return scheduleNextAutoSeed(nextMs);
      return scheduleNextAutoSeed(60000);
    } catch (err) {
      logErr('autonomousWorker', err);
      return scheduleNextAutoSeed(60000);
    }
  }, nextMs);
};

intervalHandles.push(
  setInterval(async () => {
    try { await pool.query('SELECT 1'); setDbStatusText('PostgreSQL Connected & Active'); }
    catch { setDbStatusText('DB Disconnected'); }
  }, 240000),
  setInterval(runDatabaseAutoCleaner, 7200000),
  setInterval(() => { pruneMemoryCaches(); pruneEvidenceCache(); }, 600000)
);

const launchBot = async () => {
  if (isLaunching || isShuttingDown) return;
  isLaunching = true;
  try {
    await initDB();
    setTimeout(() => {
      if (isShuttingDown) return;
      runDatabaseAutoCleaner();
      scheduleNextAutoSeed(6000);
    }, 2500);

    if (WEBHOOK_URL) {
      await bot.telegram.setWebhook(`${WEBHOOK_URL}${WEBHOOK_PATH}`, {
        secret_token: WEBHOOK_SECRET || undefined,
        drop_pending_updates: true
      });
      console.log(`[BOT] Running in WEBHOOK mode at ${WEBHOOK_URL}${WEBHOOK_PATH}`);
    } else {
      await bot.telegram.deleteWebhook({ drop_pending_updates: true });
      launchRetryDelay = 5000;
      await bot.launch({ dropPendingUpdates: true });
      console.log('[BOT] Running in POLLING mode (V12 Self-Healing AI)');
    }
  } catch (err) {
    logErr('launchBot', err);
    isLaunching = false;
    if (!isShuttingDown) {
      const w = launchRetryDelay;
      launchRetryDelay = Math.min(launchRetryDelay * 2, 30000);
      setTimeout(launchBot, w);
    }
  }
};

launchBot();

const gracefulShutdown = async (signal: string) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[SHUTDOWN] ${signal}`);
  if (autoSeedTimer) clearTimeout(autoSeedTimer);
  for (const h of intervalHandles) clearInterval(h);
  for (const t of cronTasks) { try { t.stop(); } catch {} }
  const saves: Promise<any>[] = [];
  for (const [cid, r] of activeTests.entries()) {
    r.stopped = true;
    if (r.nextTimer) clearTimeout(r.nextTimer);
    if (r.currentQ < 50) {
      saves.push(pool.query("UPDATE channels SET checkpoints = jsonb_set(COALESCE(checkpoints, '{}'::jsonb), ARRAY[$1], to_jsonb($2::int)) WHERE chat_id=$3", [r.subject, r.currentQ, cid]).catch(() => {}));
    }
  }
  activeTests.clear();
  for (const s of soloSessions.values()) if (s.nextTimer) clearTimeout(s.nextTimer);
  soloSessions.clear();
  await Promise.allSettled(saves);
  try { bot.stop(signal); } catch {}
  try { server.close(); } catch {}
  try { await pool.end(); } catch {}
  process.exit(0);
};

process.once('SIGINT', () => { gracefulShutdown('SIGINT'); });
process.once('SIGTERM', () => { gracefulShutdown('SIGTERM'); });
