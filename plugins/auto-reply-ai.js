// plugins/auto-reply-ai.js
// 🤖 نظام "الرد التلقائي" بالذكاء الاصطناعي في الخاص (اشتراك مدفوع بكود مربوط ببوت واحد فقط)
// • الحج شادو (البوت الأساسي / المالك المطلق): متاح مجاناً دائماً بدون كود.
// • البوتات الفرعية: تتطلب كود اشتراك من لوحة تحكم الحج شادو (صالح لبوت واحد فقط، ويمكن إعادة استخدامه على نفس الرقم بعد إعادة التنصيب).
// • الأسعار: شهر = 150ج | شهرين = 280ج | 3 شهور = 350ج

import axios from 'axios';
import { loadLocalDB, saveLocalDB } from '../core/database.js';
import { cleanPhoneNumber, loadSubBotsRegistry, saveSubBotsRegistry } from '../core/subbot.js';
import { askTextAI, formatAiResponseForWhatsApp, getShadowBotKnowledgeBlock } from './ai.js';

const RTDB_URL = (process.env.FIREBASE_RTDB_URL || 'https://shadow-bott-default-rtdb.firebaseio.com').replace(/\/+$/, '');
const HAJJ_TELEGRAM = 'https://t.me/Shadwwmy';
const HAJJ_TELEGRAM_HANDLE = '@Shadwwmy';
const PRICING_TEXT =
    `💰 *أسعار اشتراك أمر الرد التلقائي (AI):*\n` +
    `• شهر واحد ➔ *150 جنيه*\n` +
    `• شهرين ➔ *280 جنيه*\n` +
    `• 3 شهور ➔ *350 جنيه*`;

// حالات إعداد تفاعلية مؤقتة (حسب البوت + المرسل)
const pendingSetupSessions = new Map(); // sessionKey -> { step: 'awaiting_code'|'awaiting_reason'|'awaiting_note', reason, startedAt }
const SETUP_TTL_MS = 10 * 60 * 1000;

// كاش فحص صلاحية الكود من Firebase (5 دقائق) لمنع الضغط على الشبكة
const codeValidationCache = new Map(); // code -> { checkedAt, data }
const CODE_CACHE_TTL_MS = 5 * 60 * 1000;

// ذاكرة محادثة خفيفة لكل شخص بيكلم البوت في الخاص (مع حد صارم لحماية الرام)
const dmAiHistoryMap = new Map(); // convKey -> { messages: [], updatedAt }
const dmCooldownMap = new Map();  // convKey -> lastReplyTs
const MAX_DM_HISTORY_CHATS = 100;
const MAX_DM_TURNS = 6; // 3 رسائل + 3 ردود
const DM_HISTORY_TTL_MS = 30 * 60 * 1000;
const DM_COOLDOWN_MS = 6000;

function normalizeAr(text) {
    if (!text) return '';
    return String(text).trim().toLowerCase()
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/\s+/g, ' ');
}

function getCleanDigits(val) {
    return String(val || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function resolveBotPhone(currentConn, subBotConfig = null) {
    if (subBotConfig?.phone) return cleanPhoneNumber(subBotConfig.phone) || getCleanDigits(subBotConfig.phone);
    if (currentConn?.subBotPhone) return cleanPhoneNumber(currentConn.subBotPhone) || getCleanDigits(currentConn.subBotPhone);
    const idDigits = getCleanDigits(currentConn?.user?.id);
    return cleanPhoneNumber(idDigits) || idDigits;
}

function resolveBotIdKey(currentConn, subBotConfig = null) {
    if (currentConn?.isSubBot || subBotConfig) {
        return resolveBotPhone(currentConn, subBotConfig) || 'sub';
    }
    return 'main_bot';
}

function isMainBotSocket(currentConn, subBotConfig = null) {
    return !currentConn?.isSubBot && !subBotConfig;
}

function formatCairoDateTime(ms) {
    if (!ms || isNaN(ms)) return 'غير محدد';
    try {
        return new Intl.DateTimeFormat('ar-EG', {
            timeZone: 'Africa/Cairo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: true
        }).format(new Date(Number(ms)));
    } catch (_) {
        return new Date(Number(ms)).toLocaleString('ar-EG');
    }
}

function formatRemainingDuration(ms) {
    if (!ms || ms <= 0) return 'منتهي';
    const totalSec = Math.floor(ms / 1000);
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const parts = [];
    if (days > 0) parts.push(`${days} يوم`);
    if (hours > 0) parts.push(`${hours} ساعة`);
    if (days === 0 && mins > 0) parts.push(`${mins} دقيقة`);
    if (!parts.length) parts.push('أقل من دقيقة');
    return parts.join(' و ');
}

function cleanCodeInput(raw) {
    return String(raw || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9\-]/g, '');
}

// ═══════════════════════════════════════════════════
// إدارة حفظ إعدادات "الرد التلقائي" محلياً + في SubBot config
// ═══════════════════════════════════════════════════
function getBotAutoReplyState(localDB, botIdKey, subBotConfig = null) {
    const dbState = localDB?.aiDmAutoReply?.[botIdKey];
    if (dbState && typeof dbState === 'object') return dbState;
    if (subBotConfig?.aiDmAutoReply && typeof subBotConfig.aiDmAutoReply === 'object') {
        return subBotConfig.aiDmAutoReply;
    }
    return null;
}

function saveBotAutoReplyState(localDB, botIdKey, state, subBotConfig = null, currentConn = null) {
    if (!localDB.aiDmAutoReply) localDB.aiDmAutoReply = {};
    if (state === null) {
        delete localDB.aiDmAutoReply[botIdKey];
    } else {
        localDB.aiDmAutoReply[botIdKey] = state;
    }
    saveLocalDB(localDB);

    if (currentConn?.isSubBot || subBotConfig) {
        const subPhone = resolveBotPhone(currentConn, subBotConfig);
        if (subBotConfig) {
            if (state === null) delete subBotConfig.aiDmAutoReply;
            else subBotConfig.aiDmAutoReply = state;
        }
        if (subPhone) {
            try {
                const reg = loadSubBotsRegistry();
                if (reg[subPhone]) {
                    if (state === null) delete reg[subPhone].aiDmAutoReply;
                    else reg[subPhone].aiDmAutoReply = state;
                    saveSubBotsRegistry(reg);
                }
            } catch (_) {}
            if (typeof global.onSubBotConfigUpdatedForBridge === 'function') {
                try { global.onSubBotConfigUpdatedForBridge(subPhone, subBotConfig); } catch (_) {}
            }
        }
    }
}

// ═══════════════════════════════════════════════════
// Firebase RTDB: التحقق من الكود وربطه ببوت واحد فقط
// ═══════════════════════════════════════════════════
async function fetchCodeFromFirebase(code, { bypassCache = false } = {}) {
    const cleanCode = cleanCodeInput(code);
    if (!cleanCode || cleanCode.length < 6) return null;

    if (!bypassCache) {
        const hit = codeValidationCache.get(cleanCode);
        if (hit && Date.now() - hit.checkedAt < CODE_CACHE_TTL_MS) {
            return hit.data;
        }
    }

    try {
        const res = await axios.get(`${RTDB_URL}/auto_reply_codes/${encodeURIComponent(cleanCode)}.json`, {
            timeout: 8000
        });
        const data = (res.status === 200 && res.data && typeof res.data === 'object') ? res.data : null;
        codeValidationCache.set(cleanCode, { checkedAt: Date.now(), data });
        if (codeValidationCache.size > 200) {
            codeValidationCache.delete(codeValidationCache.keys().next().value);
        }
        return data;
    } catch (err) {
        // إذا تعذّر الاتصال المؤقت، نستخدم الكاش القديم إن وجد
        const hit = codeValidationCache.get(cleanCode);
        if (hit?.data) return hit.data;
        return undefined; // خطأ شبكة صريح
    }
}

async function bindCodeToBotPhone(cleanCode, botPhone, ownerName = '') {
    const now = Date.now();
    const patch = {
        boundPhone: botPhone,
        boundAt: now,
        lastUsedAt: now,
        ...(ownerName ? { boundOwnerName: String(ownerName).slice(0, 60) } : {})
    };
    await axios.patch(`${RTDB_URL}/auto_reply_codes/${encodeURIComponent(cleanCode)}.json`, patch, {
        timeout: 8000,
        headers: { 'Content-Type': 'application/json' }
    });
    const old = codeValidationCache.get(cleanCode)?.data || {};
    codeValidationCache.set(cleanCode, { checkedAt: now, data: { ...old, ...patch } });
}

/**
 * فحص هل البوت يملك اشتراكاً فعالاً حالياً لأمر "الرد التلقائي"
 */
export async function checkBotAutoReplySubscription(currentConn, localDB, botIdKey, subBotConfig = null, { bypassCache = false } = {}) {
    // 👑 البوت الأساسي للحج شادو متاح دائماً مجاناً بدون اشتراك
    if (isMainBotSocket(currentConn, subBotConfig)) {
        return { active: true, isMasterFree: true, startAt: 0, endAt: 0, code: 'MASTER' };
    }

    const state = getBotAutoReplyState(localDB, botIdKey, subBotConfig);
    const savedSub = state?.subscription;
    if (!savedSub?.code) {
        return { active: false, reason: 'no_subscription' };
    }

    const botPhone = resolveBotPhone(currentConn, subBotConfig);
    const now = Date.now();
    const remote = await fetchCodeFromFirebase(savedSub.code, { bypassCache });

    // إذا كان هناك رد صريح من Firebase نتحقق منه بشكل كامل
    if (remote !== undefined) {
        if (!remote) {
            return { active: false, reason: 'revoked' };
        }
        if (remote.paused === true || remote.active === false) {
            return { active: false, reason: 'paused', code: savedSub.code, startAt: remote.startAt, endAt: remote.endAt };
        }
        if (remote.boundPhone && botPhone && cleanPhoneNumber(remote.boundPhone) !== botPhone) {
            return { active: false, reason: 'bound_other', code: savedSub.code };
        }
        const startAt = Number(remote.startAt || savedSub.startAt || 0);
        const endAt = Number(remote.endAt || savedSub.endAt || 0);
        if (endAt > 0 && now > endAt) {
            return { active: false, reason: 'expired', code: savedSub.code, startAt, endAt };
        }
        if (startAt > 0 && now < startAt) {
            return { active: false, reason: 'not_started', code: savedSub.code, startAt, endAt };
        }
        // تحديث القيم المحلية إن تغيرت من لوحة الحج شادو
        if (state && (savedSub.startAt !== startAt || savedSub.endAt !== endAt)) {
            state.subscription = { ...savedSub, startAt, endAt };
            saveBotAutoReplyState(localDB, botIdKey, state, subBotConfig, currentConn);
        }
        return { active: true, isMasterFree: false, code: savedSub.code, startAt, endAt, planLabel: remote.planLabel || savedSub.planLabel || '' };
    }

    // في حالة انقطاع Firebase مؤقتاً: نعتمد على المدة المحفوظة محلياً
    const startAt = Number(savedSub.startAt || 0);
    const endAt = Number(savedSub.endAt || 0);
    if (endAt > 0 && now > endAt) return { active: false, reason: 'expired', code: savedSub.code, startAt, endAt };
    if (startAt > 0 && now < startAt) return { active: false, reason: 'not_started', code: savedSub.code, startAt, endAt };
    return { active: true, isMasterFree: false, code: savedSub.code, startAt, endAt, planLabel: savedSub.planLabel || '' };
}

function buildUnsubscribedMessage(botName, extraNote = '') {
    return (
        `🔒 *أمر «الرد التلقائي (AI)» ميزة مدفوعة في ${botName}!*\n` +
        `─── 𖤐 ──── 𖤐 ───\n` +
        (extraNote ? `${extraNote}\n\n` : '') +
        `✨ *مميزات الأمر:*\n` +
        `• عند تفعيله، بيرد الذكاء الاصطناعي تلقائياً على أي شخص يدخلك خاص بالنيابة عنك!\n` +
        `• بيسألك ليه هتفعل الأمر وتحب يقول إيه للناس، وبيحفظ كل التفاصيل (مثل: مشغول، هترجع إمتى، رسالة معينة...).\n` +
        `• الكود صالح لبوت واحد فقط، ولو البوت وقع ونصبت تاني تقدر تحط نفس الكود وتكمل المدة المتبقية!\n\n` +
        `${PRICING_TEXT}\n\n` +
        `📩 *للاشتراك أو التجديد كلم الحج شادو على تليجرام:*\n` +
        `${HAJJ_TELEGRAM} (${HAJJ_TELEGRAM_HANDLE})\n\n` +
        `🔑 *لو معاك كود بالفعل اكتب:*\n*اشتراك الرد التلقائي*`
    );
}

function getSetupSessionKey(botIdKey, fromOrSender) {
    return `${botIdKey}_${getCleanDigits(fromOrSender) || fromOrSender}`;
}

function isBotOwnAutoReplyText(text = '') {
    const t = String(text || '');
    return t.includes('ممكن تحط كود الاشتراك') ||
        t.includes('انت هتفعل الأمر ده ليه') ||
        t.includes('طب تحب أقول حاجة معينة') ||
        t.includes('تم تفعيل أمر «الرد التلقائي') ||
        t.includes('تم تفعيل اشتراك «الرد التلقائي') ||
        t.includes('تم استرجاع اشتراكك بنجاح') ||
        t.includes('تم إلغاء خطوات إعداد الرد التلقائي');
}

function getDmHistory(convKey) {
    const rec = dmAiHistoryMap.get(convKey);
    if (!rec) return [];
    if (Date.now() - rec.updatedAt > DM_HISTORY_TTL_MS) {
        dmAiHistoryMap.delete(convKey);
        return [];
    }
    return rec.messages || [];
}

function appendDmHistory(convKey, userText, botReply) {
    if (!userText || !botReply) return;
    if (dmAiHistoryMap.has(convKey)) dmAiHistoryMap.delete(convKey);
    const updated = [
        ...getDmHistory(convKey),
        { role: 'user', content: String(userText).slice(0, 600) },
        { role: 'assistant', content: String(botReply).slice(0, 900) }
    ].slice(-MAX_DM_TURNS);
    dmAiHistoryMap.set(convKey, { messages: updated, updatedAt: Date.now() });
    while (dmAiHistoryMap.size > MAX_DM_HISTORY_CHATS) {
        dmAiHistoryMap.delete(dmAiHistoryMap.keys().next().value);
    }
}

async function redeemCodeForBot({ codeInput, mek, currentConn, from, sender, localDB, botIdKey, subBotConfig, botName, respondWithStrictTiming }) {
    const cleanCode = cleanCodeInput(codeInput);
    const botPhone = resolveBotPhone(currentConn, subBotConfig);

    if (!cleanCode || cleanCode.length < 6) {
        await respondWithStrictTiming('❌', async () => {
            await currentConn.sendMessage(from, {
                text: `❌ الكود غير صحيح! اتأكد إنك نسخت الكود كامل وبعته صح.\n💡 مثال: \`SHD-AR-AB12-CD34\``
            }, { quoted: mek });
        });
        return;
    }

    if (isMainBotSocket(currentConn, subBotConfig)) {
        await respondWithStrictTiming('👑', async () => {
            await currentConn.sendMessage(from, {
                text: `👑 أنت على البوت الأساسي للحج شادو — أمر *الرد التلقائي* متاح لك دائماً مجاناً بدون كود!\nاكتب *الرد التلقائي* للتشغيل مباشرة.`
            }, { quoted: mek });
        });
        return;
    }

    if (!botPhone) {
        await respondWithStrictTiming('⚠️', async () => {
            await currentConn.sendMessage(from, {
                text: `⚠️ تعذر تحديد رقم هذا البوت حالياً، جرب بعد لحظات.`
            }, { quoted: mek });
        });
        return;
    }

    const remote = await fetchCodeFromFirebase(cleanCode, { bypassCache: true });
    if (remote === undefined) {
        await respondWithStrictTiming('⚠️', async () => {
            await currentConn.sendMessage(from, {
                text: `⚠️ تعذر الاتصال بسيرفر التحقق حالياً، جرب تاني بعد ثوانٍ.`
            }, { quoted: mek });
        });
        return;
    }

    if (!remote) {
        await respondWithStrictTiming('❌', async () => {
            await currentConn.sendMessage(from, {
                text: buildUnsubscribedMessage(botName, `❌ الكود *${cleanCode}* غير موجود أو تم حذفه!`)
            }, { quoted: mek });
        });
        return;
    }

    if (remote.paused === true || remote.active === false) {
        await respondWithStrictTiming('⛔', async () => {
            await currentConn.sendMessage(from, {
                text: `⛔ تم إيقاف الكود *${cleanCode}* مؤقتاً من قِبل الإدارة.\n📩 للاستفسار كلم الحج شادو: ${HAJJ_TELEGRAM} (${HAJJ_TELEGRAM_HANDLE})`
            }, { quoted: mek });
        });
        return;
    }

    const boundClean = remote.boundPhone ? cleanPhoneNumber(remote.boundPhone) : '';
    if (boundClean && boundClean !== botPhone) {
        await respondWithStrictTiming('🚫', async () => {
            await currentConn.sendMessage(from, {
                text:
                    `🚫 *عذراً! الكود ده مستخدم بالفعل على بوت تاني.*\n` +
                    `⚠️ الشرط الأساسي للاشتراك: *الكود صالح لبوت واحد فقط (رقم واحد فقط)* ولا يمكن تشغيله على أكثر من بوت.\n\n` +
                    `📩 لو عايز كود جديد أو نقل اشتراكك، كلم الحج شادو:\n${HAJJ_TELEGRAM} (${HAJJ_TELEGRAM_HANDLE})`
            }, { quoted: mek });
        });
        return;
    }

    const now = Date.now();
    const startAt = Number(remote.startAt || 0);
    const endAt = Number(remote.endAt || 0);
    if (endAt > 0 && now > endAt) {
        await respondWithStrictTiming('⏰', async () => {
            await currentConn.sendMessage(from, {
                text: buildUnsubscribedMessage(botName, `⏰ *انتهت مدة الكود (${cleanCode})* بتاريخ: ${formatCairoDateTime(endAt)}`)
            }, { quoted: mek });
        });
        return;
    }

    const isRestore = Boolean(boundClean && boundClean === botPhone);
    try {
        await bindCodeToBotPhone(cleanCode, botPhone, mek.pushName || '');
    } catch (err) {
        await respondWithStrictTiming('❌', async () => {
            await currentConn.sendMessage(from, {
                text: `❌ حصل خطأ أثناء تفعيل الكود على السيرفر، جرب بعد لحظات.`
            }, { quoted: mek });
        });
        return;
    }

    const existingState = getBotAutoReplyState(localDB, botIdKey, subBotConfig) || {};
    const newState = {
        ...existingState,
        enabled: existingState.enabled === true,
        reason: existingState.reason || 'مشغول حالياً',
        note: existingState.note || '',
        ownerName: existingState.ownerName || mek.pushName || '',
        subscription: {
            code: cleanCode,
            startAt,
            endAt,
            planLabel: remote.planLabel || '',
            boundPhone: botPhone,
            activatedAt: existingState.subscription?.activatedAt || now
        }
    };
    saveBotAutoReplyState(localDB, botIdKey, newState, subBotConfig, currentConn);

    const remainingMs = endAt > 0 ? endAt - now : 0;
    const isScheduledFuture = startAt > 0 && now < startAt;
    await respondWithStrictTiming('✅', async () => {
        await currentConn.sendMessage(from, {
            text:
                `${isRestore ? '🔄 *تم استرجاع اشتراكك بنجاح!*' : '🎉 *تم تفعيل اشتراك «الرد التلقائي (AI)» بنجاح!*'} 🤖✨\n` +
                `─── 𖤐 ──── 𖤐 ───\n` +
                `🔑 *الكود:* \`${cleanCode}\`\n` +
                `📱 *مربوط بالرقم:* +${botPhone}\n` +
                (remote.planLabel ? `📦 *الباقة:* ${remote.planLabel}\n` : '') +
                `📅 *بداية الاشتراك:* ${formatCairoDateTime(startAt)}\n` +
                `📅 *نهاية الاشتراك:* ${formatCairoDateTime(endAt)}\n` +
                `⏳ *${isScheduledFuture ? 'يبدأ بعد' : 'المدة المتبقية'}:* *${formatRemainingDuration(isScheduledFuture ? startAt - now : remainingMs)}*\n` +
                `─── 𖤐 ──── 𖤐 ───\n\n` +
                `🎮 *أوامر التحكم:*\n` +
                `• للتشغيل وضبط الرسالة: *الرد التلقائي*\n` +
                `• للإيقاف المؤقت: *ايقاف الرد التلقائي*\n` +
                `• لمعرفة الحالة والوقت المتبقي: *حالة الرد التلقائي*\n\n` +
                `💡 _ملحوظة مهمة:_ لو البوت وقع منك في أي وقت ونصّبته تاني على نفس الرقم (+${botPhone})، ابعت *اشتراك الرد التلقائي* وحط نفس الكود وهيرجعلك الاشتراك بالمدة المتبقية تلقائياً! 🔒\n` +
                `⚠️ _الكود صالح لهذا البوت فقط ولا يعمل على أي رقم آخر._`
        }, { quoted: mek });
    });
}

// ═══════════════════════════════════════════════════
// A) معالجة أوامر التحكم والإعداد التفاعلي (لصاحب البوت فقط)
// ═══════════════════════════════════════════════════
export async function handleAiAutoReplyCommands({
    mek,
    currentConn,
    from,
    sender,
    rawBody,
    normalizedBody,
    isRealGroup,
    isAbsoluteOwner,
    isSubBotMainOwner,
    localDB,
    subBotConfig,
    botName = 'شادو بوت',
    respondWithStrictTiming
}) {
    const botIdKey = resolveBotIdKey(currentConn, subBotConfig);
    const sessionKey = getSetupSessionKey(botIdKey, from || sender);
    const fallbackSenderKey = getSetupSessionKey(botIdKey, sender);
    const norm = normalizeAr(normalizedBody || rawBody);
    const rawTrimmed = String(rawBody || '').trim();
    const canManage = isMainBotSocket(currentConn, subBotConfig)
        ? isAbsoluteOwner
        : (isAbsoluteOwner || isSubBotMainOwner);

    // تجاهل أي رسالة صادرة من البوت نفسه (رسائل الإعداد التلقائية) حتى لا تستهلك الجلسة
    if (isBotOwnAutoReplyText(rawTrimmed)) return false;

    // 1. فحص جلسة إعداد تفاعلية جارية لنفس المالك (يدعم fromMe=true عند مراسلة صاحب البوت لنفسه ويدعم LID/PN)
    const activeKey = pendingSetupSessions.has(sessionKey)
        ? sessionKey
        : (pendingSetupSessions.has(fallbackSenderKey) ? fallbackSenderKey : null);
    const session = activeKey ? pendingSetupSessions.get(activeKey) : null;
    if (session && activeKey) {
        if (Date.now() - session.startedAt > SETUP_TTL_MS) {
            pendingSetupSessions.delete(activeKey);
        } else if (canManage) {
            if (/^(?:الغاء|إلغاء|كنسل|cancel|خروج|تراجع|وقف)$/i.test(norm)) {
                pendingSetupSessions.delete(activeKey);
                await respondWithStrictTiming('🛑', async () => {
                    await currentConn.sendMessage(from, { text: '🛑 تم إلغاء خطوات إعداد الرد التلقائي.' }, { quoted: mek });
                });
                return true;
            }

            // خطوة انتظار الكود بعد كتابة "اشتراك الرد التلقائي"
            if (session.step === 'awaiting_code') {
                pendingSetupSessions.delete(activeKey);
                await redeemCodeForBot({
                    codeInput: rawTrimmed,
                    mek, currentConn, from, sender, localDB, botIdKey, subBotConfig, botName, respondWithStrictTiming
                });
                return true;
            }

            // خطوة 1: سبب تفعيل الأمر
            if (session.step === 'awaiting_reason') {
                const reasonClean = /^(?:لا|مفيش|تخطي|عادي|مش\s*محدد)$/i.test(norm)
                    ? 'مشغول دلوقتي'
                    : rawTrimmed.slice(0, 300);
                pendingSetupSessions.set(activeKey, {
                    step: 'awaiting_note',
                    reason: reasonClean,
                    startedAt: Date.now()
                });
                await respondWithStrictTiming('✍️', async () => {
                    await currentConn.sendMessage(from, {
                        text:
                            `تمام، حفظت السبب: *${reasonClean}* 👍\n\n` +
                            `💬 *طب تحب أقول حاجة معينة للناس اللي هتدخل تسأل عليك؟*\n` +
                            `_(مثال: هيرجع الساعة 10 بليل، أو لو أمر ضروري يكلمني على رقم كذا، أو قولهم مشغول بس...)_\n\n` +
                            `📌 ولو مفيش رسالة زيادة اكتب: *لا*`
                    }, { quoted: mek });
                });
                return true;
            }

            // خطوة 2: الرسالة الإضافية أو وقت الرجوع + التفعيل الفعلي
            if (session.step === 'awaiting_note') {
                const noteClean = /^(?:لا|مفيش|تخطي|عادي|لا\s*شكرا|لأ)$/i.test(norm)
                    ? ''
                    : rawTrimmed.slice(0, 800);
                pendingSetupSessions.delete(activeKey);

                const subCheck = await checkBotAutoReplySubscription(currentConn, localDB, botIdKey, subBotConfig);
                if (!subCheck.active) {
                    await respondWithStrictTiming('🔒', async () => {
                        await currentConn.sendMessage(from, { text: buildUnsubscribedMessage(botName) }, { quoted: mek });
                    });
                    return true;
                }

                const existing = getBotAutoReplyState(localDB, botIdKey, subBotConfig) || {};
                const updatedState = {
                    ...existing,
                    enabled: true,
                    reason: session.reason || 'مشغول دلوقتي',
                    note: noteClean,
                    ownerName: mek.pushName || existing.ownerName || '',
                    enabledAt: Date.now(),
                    ...(subCheck.isMasterFree ? {} : {
                        subscription: {
                            code: subCheck.code,
                            startAt: subCheck.startAt,
                            endAt: subCheck.endAt,
                            planLabel: subCheck.planLabel || '',
                            boundPhone: resolveBotPhone(currentConn, subBotConfig)
                        }
                    })
                };
                saveBotAutoReplyState(localDB, botIdKey, updatedState, subBotConfig, currentConn);

                await respondWithStrictTiming('✅', async () => {
                    await currentConn.sendMessage(from, {
                        text:
                            `✅ *تم تفعيل أمر «الرد التلقائي (AI)» بنجاح!* 🤖✨\n` +
                            `─── 𖤐 ──── 𖤐 ───\n` +
                            `📌 *النطاق:* رسائل الخاص فقط (لا يعمل في الجروبات)\n` +
                            `📝 *السبب:* ${updatedState.reason}\n` +
                            `💬 *معلومات إضافية للناس:* ${updatedState.note || 'هقولهم إنك مشغول وهترد أول ما تفضى'}\n` +
                            (subCheck.isMasterFree
                                ? `👑 *الاشتراك:* دائم (الحج شادو)\n`
                                : `⏳ *المدة المتبقية في اشتراكك:* ${formatRemainingDuration(subCheck.endAt - Date.now())}\n`) +
                            `─── 𖤐 ──── 𖤐 ───\n` +
                            `• للإيقاف: *ايقاف الرد التلقائي*\n` +
                            `• لتعديل السبب/الرسالة: *الرد التلقائي*\n` +
                            `• لعرض الحالة: *حالة الرد التلقائي*`
                    }, { quoted: mek });
                });
                return true;
            }
        }
    }

    // 2. أمر: اشتراك الرد التلقائي [كود اختياري]
    const subMatch = rawTrimmed.match(/^(?:\.|\/|!)?(?:اشتراك\s*(?:ال)?رد\s*(?:ال)?تلقا[يئى][يئى]|تفعيل\s*كود\s*(?:ال)?رد\s*(?:ال)?تلقا[يئى][يئى])(?:\s+([A-Za-z0-9\-]+))?$/i);
    if (subMatch) {
        if (!canManage) {
            await respondWithStrictTiming('🔒', async () => {
                await currentConn.sendMessage(from, { text: buildUnsubscribedMessage(botName, `❌ أمر تفعيل كود الاشتراك مخصص لصاحب البوت فقط!`) }, { quoted: mek });
            });
            return true;
        }
        const inlineCode = (subMatch[1] || '').trim();
        if (inlineCode) {
            await redeemCodeForBot({
                codeInput: inlineCode,
                mek, currentConn, from, sender, localDB, botIdKey, subBotConfig, botName, respondWithStrictTiming
            });
            return true;
        }
        pendingSetupSessions.set(sessionKey, { step: 'awaiting_code', startedAt: Date.now() });
        await respondWithStrictTiming('🔑', async () => {
            await currentConn.sendMessage(from, {
                text: `🔑 *تمام! ممكن تحط كود الاشتراك؟*\n_(أرسل الكود في الرسالة الجاية، أو اكتب *الغاء* للتراجع)_\n\n📩 لو لسه معكش كود كلم الحج شادو:\n${HAJJ_TELEGRAM} (${HAJJ_TELEGRAM_HANDLE})`
            }, { quoted: mek });
        });
        return true;
    }

    // 3. أمر: ايقاف الرد التلقائي
    if (/^(?:\.|\/|!)?(?:ايقاف|إيقاف|وقف|الغاء|إلغاء|قفل|تعطيل)\s*(?:ال)?رد\s*(?:ال)?تلقا[يئى][يئى]$/i.test(norm)) {
        if (!canManage) {
            if (isRealGroup) return false;
            await respondWithStrictTiming('❌', async () => {
                await currentConn.sendMessage(from, { text: `❌ هذا الأمر مخصص لصاحب البوت فقط!` }, { quoted: mek });
            });
            return true;
        }
        pendingSetupSessions.delete(sessionKey);
        const existing = getBotAutoReplyState(localDB, botIdKey, subBotConfig) || {};
        saveBotAutoReplyState(localDB, botIdKey, { ...existing, enabled: false }, subBotConfig, currentConn);
        await respondWithStrictTiming('🛑', async () => {
            await currentConn.sendMessage(from, {
                text: `🛑 *تم إيقاف أمر «الرد التلقائي (AI)» في الخاص بنجاح!*\n💡 لإعادة تشغيله في أي وقت اكتب: *الرد التلقائي*`
            }, { quoted: mek });
        });
        return true;
    }

    // 4. أمر: حالة الرد التلقائي
    if (/^(?:\.|\/|!)?(?:حاله|حالة|معلومات)\s*(?:ال)?رد\s*(?:ال)?تلقا[يئى][يئى]$/i.test(norm)) {
        if (!canManage) {
            await respondWithStrictTiming('🔒', async () => {
                await currentConn.sendMessage(from, { text: buildUnsubscribedMessage(botName) }, { quoted: mek });
            });
            return true;
        }
        const subCheck = await checkBotAutoReplySubscription(currentConn, localDB, botIdKey, subBotConfig);
        const state = getBotAutoReplyState(localDB, botIdKey, subBotConfig) || {};
        const subLine = subCheck.isMasterFree
            ? `👑 *الاشتراك:* دائم ومجاني (الحج شادو)`
            : subCheck.active
                ? `✅ *الاشتراك:* ساري حتى ${formatCairoDateTime(subCheck.endAt)}\n⏳ *المتبقي:* ${formatRemainingDuration(subCheck.endAt - Date.now())}`
                : `❌ *الاشتراك:* غير فعّال (${subCheck.reason === 'expired' ? 'منتهي' : subCheck.reason === 'paused' ? 'موقوف مؤقتاً' : 'غير مشترك'})`;

        await respondWithStrictTiming('📊', async () => {
            await currentConn.sendMessage(from, {
                text:
                    `📊 *حالة أمر «الرد التلقائي (AI)» — ${botName}*\n` +
                    `─── 𖤐 ──── 𖤐 ───\n` +
                    `🔌 *التشغيل:* ${state.enabled && subCheck.active ? '🟢 شغال في الخاص' : '🔴 متوقف'}\n` +
                    `${subLine}\n` +
                    `📝 *السبب المحفوظ:* ${state.reason || 'غير محدد'}\n` +
                    `💬 *رسالة إضافية:* ${state.note || 'لا يوجد'}\n` +
                    `─── 𖤐 ──── 𖤐 ───\n` +
                    `• للتشغيل/التعديل: *الرد التلقائي*\n` +
                    `• للإيقاف: *ايقاف الرد التلقائي*`
            }, { quoted: mek });
        });
        return true;
    }

    // 5. أمر: الرد التلقائي (أو تفعيل الرد التلقائي / رد تلقائي)
    if (/^(?:\.|\/|!)?(?:تفعيل\s+|تشغيل\s+|تحديث\s+|تعديل\s+)?(?:ال)?رد\s*(?:ال)?تلقا[يئى][يئى](?:\s+ai)?$/i.test(norm)) {
        if (!canManage) {
            await respondWithStrictTiming('🔒', async () => {
                await currentConn.sendMessage(from, { text: buildUnsubscribedMessage(botName) }, { quoted: mek });
            });
            return true;
        }

        const subCheck = await checkBotAutoReplySubscription(currentConn, localDB, botIdKey, subBotConfig);
        if (!subCheck.active) {
            let reasonMsg = '';
            if (subCheck.reason === 'expired') reasonMsg = `⏰ *انتهت مدة اشتراكك بتاريخ:* ${formatCairoDateTime(subCheck.endAt)}`;
            else if (subCheck.reason === 'paused') reasonMsg = `⛔ *اشتراكك موقوف مؤقتاً من قِبل الحج شادو.*`;
            else if (subCheck.reason === 'not_started') reasonMsg = `🕒 *اشتراكك لم يبدأ بعد! يبدأ في:* ${formatCairoDateTime(subCheck.startAt)}`;
            else if (subCheck.reason === 'bound_other') reasonMsg = `🚫 *الكود المسجل مربوط ببوت آخر!*`;
            await respondWithStrictTiming('🔒', async () => {
                await currentConn.sendMessage(from, { text: buildUnsubscribedMessage(botName, reasonMsg) }, { quoted: mek });
            });
            return true;
        }

        pendingSetupSessions.set(sessionKey, {
            step: 'awaiting_reason',
            startedAt: Date.now()
        });
        await respondWithStrictTiming('🤖', async () => {
            await currentConn.sendMessage(from, {
                text:
                    `🤖 *إعداد أمر «الرد التلقائي (AI)» في الخاص*\n` +
                    `─── 𖤐 ──── 𖤐 ───\n` +
                    `انت هتفعل الأمر ده ليه؟ ✍️\n` +
                    `_(مثال: مشغول دلوقتي، نايم، في الشغل، بذاكر، مسافر...)_\n\n` +
                    `🛑 للإلغاء اكتب: *الغاء*`
            }, { quoted: mek });
        });
        return true;
    }

    return false;
}

// ═══════════════════════════════════════════════════
// B) الرد التلقائي بالذكاء الاصطناعي على أي رسالة خاصة واردة
// ═══════════════════════════════════════════════════
export async function maybeHandlePrivateAiAutoReply({
    mek,
    currentConn,
    from,
    sender,
    rawBody,
    localDB,
    subBotConfig,
    botName = 'شادو بوت',
    isBotOwner = false,
    isAbsoluteOwner = false,
    isSleepingOrMuted = false
}) {
    // شروط صارمة: خاص فقط، ليس من البوت نفسه، ليس من المالك، ليس مكتوم/نايم
    if (!from || from.endsWith('@g.us') || from === 'status@broadcast' || from.endsWith('@newsletter')) return false;
    if (!from.endsWith('@s.whatsapp.net') && !from.endsWith('@lid')) return false;
    if (mek.key?.fromMe) return false;
    if (isBotOwner || isAbsoluteOwner) return false;
    if (isSleepingOrMuted) return false;
    if (!mek.message) return false;

    const msgKeys = Object.keys(mek.message);
    const ignoredTypes = new Set(['protocolMessage', 'senderKeyDistributionMessage', 'reactionMessage', 'messageContextInfo']);
    if (!msgKeys.length || msgKeys.every(k => ignoredTypes.has(k))) return false;

    const botIdKey = resolveBotIdKey(currentConn, subBotConfig);
    const state = getBotAutoReplyState(localDB, botIdKey, subBotConfig);
    if (!state || state.enabled !== true) return false;

    // فحص الاشتراك (مع كاش 5 دقايق)
    const subCheck = await checkBotAutoReplySubscription(currentConn, localDB, botIdKey, subBotConfig);
    if (!subCheck.active) {
        // إيقاف تلقائي عند انتهاء الاشتراك
        if (subCheck.reason === 'expired' || subCheck.reason === 'revoked') {
            saveBotAutoReplyState(localDB, botIdKey, { ...state, enabled: false }, subBotConfig, currentConn);
        }
        return false;
    }

    const senderDigits = getCleanDigits(mek.key?.remoteJidAlt || sender || from);
    const convKey = `${botIdKey}_${senderDigits}`;
    const now = Date.now();
    const lastTs = dmCooldownMap.get(convKey) || 0;
    if (now - lastTs < DM_COOLDOWN_MS) {
        return true; // نتجاهل السبام السريع ونمنع تكرار الرد الثابت
    }
    dmCooldownMap.set(convKey, now);
    if (dmCooldownMap.size > 300) dmCooldownMap.delete(dmCooldownMap.keys().next().value);

    const ownerName = state.ownerName || 'صاحب الرقم';
    const reason = state.reason || 'مشغول حالياً';
    const extraNote = state.note || '';

    const incomingText = String(rawBody || '').trim();
    const userPrompt = incomingText || '[أرسل المستخدم رسالة غير نصية مثل استيكر أو صورة أو فويس أو نقطة]';
    const history = getDmHistory(convKey);

    const isMain = isMainBotSocket(currentConn, subBotConfig);
    const knowledgeBlock = getShadowBotKnowledgeBlock({ isMainBot: isMain });

    const systemPrompt =
        `أنت شات ذكاء اصطناعي (AI) واسمك "${botName}"، وتقوم حالياً بالرد على الرسائل الخاصة بالنيابة عن صاحب الرقم (${ownerName}) في غيابه.\n` +
        `المعلومات التي تركها لك صاحب الرقم قبل غيابه (التزم بها بدقة ولا تخترع أي مواعيد أو حقائق من عندك):\n` +
        `- سبب غياب/انشغال صاحب الرقم: "${reason}"\n` +
        (extraNote ? `- ملاحظات ورسالة إضافية تركها صاحب الرقم للناس (أخبرهم بها بوضوح إذا سألوا أو كانت مناسبة): "${extraNote}"\n` : `- لم يترك صاحب الرقم موعد رجوع محدد أو رسالة إضافية، فأخبر السائل بلطف إنه مشغول وهيرد أول ما يفضى.\n`) +
        `\nقواعد الرد:\n` +
        `1. في أول رسالة لك مع هذا الشخص وضّح بلطف إنك شات AI بترد بالنيابة عن صاحب الرقم وإن صاحب الرقم مشغول دلوقتي واذكر السبب (وأي ملاحظة تركها إذا كانت مهمة).\n` +
        `2. إذا سألك الشخص أي سؤال عن صاحب الرقم (مثل: هيرجع إمتى؟ فين هو؟ سايبلي رسالة؟) جاوبه بدقة مما تركه لك صاحب الرقم فقط. ولو المعلومة مش موجودة قله بصراحة إنه مقالكش وهيرد عليه أول ما يفضى.\n` +
        `3. لو الشخص سأل عن *التنصيب* أو *مكان البوت* أو *أي أمر من أوامر البوت*: جاوبه بدقة من المعلومات بالأسفل وابعتله الرابط https://shadow-bott.web.app/ مباشرة!\n` +
        (isMain
            ? `4. أنت *البوت الأساسي* للحج شادو — لو الشخص عنده *أي مشكلة* في البوت أو التنصيب أو الربط أو الأوامر، ساعده فوراً خطوة بخطوة بوضوح عشان تحل مشكلته، ولو محتاجة تدخل المالك وجّهه لتليجرام الحج شادو: ${HAJJ_TELEGRAM} (${HAJJ_TELEGRAM_HANDLE}).\n`
            : `4. أنت *بوت فرعي* — تعرف على البوت ومكان التنصيب والأوامر فقط؛ ولو حد طلب دعم فني أو حل مشكلة معقدة وجّهه للبوت الأساسي أو الحج شادو: ${HAJJ_TELEGRAM} (${HAJJ_TELEGRAM_HANDLE}).\n`) +
        `5. لو الشخص بيكمل دردشة أو يسألك حاجة عادية أو يسلّم، رد عليه بودّ وبأسلوب مصري طبيعي ومختصر (1 إلى 5 سطور بالكتير بدون إطالة غير لازمة).\n` +
        `6. لو سألك الشخص إزاي يفعّل ميزة "الرد التلقائي" دي لنفسه أو بكام، قوله إنها ميزة مدفوعة (شهر 150ج / شهرين 280ج / 3 شهور 350ج) ويبعت للحج شادو على تليجرام: ${HAJJ_TELEGRAM} (${HAJJ_TELEGRAM_HANDLE}).\n` +
        knowledgeBlock;

    try {
        const aiReply = await askTextAI(userPrompt, {
            history,
            botName,
            customSystemPrompt: systemPrompt
        });
        const formatted = formatAiResponseForWhatsApp(aiReply || '');
        const finalText = formatted ||
            `أهلاً بيك 👋\nأنا شات AI (${botName}) برد بالنيابة عن صاحب الرقم حالياً.\nصاحب الرقم مشغول دلوقتي (${reason})${extraNote ? `\n💬 رسالة منه: ${extraNote}` : ''}، وهيرد عليك أول ما يفضى!`;

        appendDmHistory(convKey, userPrompt, finalText);
        await currentConn.sendMessage(from, { text: finalText }, { quoted: mek });
        return true;
    } catch (err) {
        console.error('[AI DM Auto-Reply Error]:', err?.message || err);
        return false;
    }
}
