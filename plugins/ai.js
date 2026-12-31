import axios from 'axios';
import { downloadContentFromMessage, downloadMediaMessage } from '@whiskeysockets/baileys';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { loadLocalDB } from '../core/database.js';
import { MENU_COMMAND_GUIDE } from './menu.js';
import { getBotLanguage } from '../core/lang.js';
import { fetchMatchesForAi } from './matches.js';
import { fetchWeatherSummary } from './shadow-tools.js';

// 📚 بناء مرجع مختصر وشامل لكل أوامر البوت مرة واحدة عند التشغيل ليكون الـ AI عارف كل تفاصيل البوت
const BOT_COMMANDS_COMPACT_GUIDE = (() => {
    try {
        const lines = [];
        for (const [cmd, info] of Object.entries(MENU_COMMAND_GUIDE || {})) {
            if (!info) continue;
            const does = String(info.does || '').replace(/\s+/g, ' ').trim();
            const usage = String(info.usage || '').replace(/\n+/g, ' | ').replace(/\s+/g, ' ').trim();
            lines.push(`- ${cmd}: ${does} (${usage})`);
        }
        return lines.join('\n');
    } catch (_) {
        return '';
    }
})();

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// 🧠 ذاكرة محادثة خفيفة لكل مستخدم داخل الشات لمتابعة الأسئلة المتتالية (مع حد أقصى صارم لحماية الرام)
const aiConversations = new Map();
const MAX_HISTORY_CHATS = 120;
const MAX_TURNS_PER_CHAT = 8; // 4 أسئلة + 4 ردود
const CONVERSATION_TTL_MS = 30 * 60 * 1000;

function normalizeArabic(text) {
    if (!text) return '';
    return text.trim().toLowerCase()
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي');
}

function getConversationKey(currentConn, from, sender) {
    const botKey = currentConn?.isSubBot
        ? (currentConn.subBotPhone || currentConn.user?.id?.split(':')[0] || 'sub')
        : 'main';
    const userNum = String(sender || from || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '') || 'u';
    return `${botKey}_${from}_${userNum}`;
}

function getRecentHistory(convKey) {
    const entry = aiConversations.get(convKey);
    if (!entry) return [];
    if (Date.now() - entry.updatedAt > CONVERSATION_TTL_MS) {
        aiConversations.delete(convKey);
        return [];
    }
    return entry.messages || [];
}

function appendToHistory(convKey, userText, assistantText) {
    if (!userText || !assistantText) return;
    if (aiConversations.has(convKey)) {
        aiConversations.delete(convKey);
    }
    const existing = getRecentHistory(convKey);
    const updated = [
        ...existing,
        { role: 'user', content: String(userText).slice(0, 1200) },
        { role: 'assistant', content: String(assistantText).slice(0, 1800) }
    ].slice(-MAX_TURNS_PER_CHAT);

    aiConversations.set(convKey, {
        messages: updated,
        updatedAt: Date.now()
    });

    while (aiConversations.size > MAX_HISTORY_CHATS) {
        const oldestKey = aiConversations.keys().next().value;
        aiConversations.delete(oldestKey);
    }
}

/**
 * التاريخ والوقت الحاليين بدقة لتوقيت القاهرة حتى يعرف المحرك سنة اليوم الحقيقية (2026+)
 */
function getCurrentCairoDateInfo() {
    const now = new Date();
    const isoDate = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Cairo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(now);
    const arDate = new Intl.DateTimeFormat('ar-EG', {
        timeZone: 'Africa/Cairo',
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
    }).format(now);
    const year = parseInt(isoDate.slice(0, 4), 10) || now.getUTCFullYear();
    return { isoDate, arDate, year };
}

/**
 * تنسيق رد الذكاء الاصطناعي ليظهر بشكل واضح ومقروء داخل واتساب
 */
export function formatAiResponseForWhatsApp(rawText) {
    if (!rawText || typeof rawText !== 'string') return '';
    return rawText
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/\\\[([\s\S]*?)\\\]/g, '$1')
        .replace(/\\\(([\s\S]*?)\\\)/g, '$1')
        .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1 / $2)')
        .replace(/\\sqrt\{([^{}]+)\}/g, '√($1)')
        .replace(/\\times/g, '×')
        .replace(/\\cdot/g, '×')
        .replace(/\\div/g, '÷')
        .replace(/\\approx/g, '≈')
        .replace(/\\leq?/g, '≤')
        .replace(/\\geq?/g, '≥')
        .replace(/\\neq?/g, '≠')
        .replace(/\\pm/g, '±')
        .replace(/\*\*(.+?)\*\*/g, '*$1*')
        .replace(/^[ \t]*#{1,6}[ \t]+(.+)$/gm, '*$1*')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function splitForWhatsApp(text, maxLen = 3600) {
    if (!text || text.length <= maxLen) return [text];
    const chunks = [];
    let rest = text;
    while (rest.length > maxLen) {
        let cut = rest.lastIndexOf('\n\n', maxLen);
        if (cut < maxLen * 0.4) cut = rest.lastIndexOf('\n', maxLen);
        if (cut < maxLen * 0.4) cut = rest.lastIndexOf(' ', maxLen);
        if (cut < maxLen * 0.4) cut = maxLen;
        chunks.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks;
}

function isValidImageBuffer(buf) {
    if (!buf || !Buffer.isBuffer(buf) || buf.length < 2500) return false;
    if (buf[0] === 0xFF && buf[1] === 0xD8) return true; // JPEG
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return true; // PNG
    if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return true; // WEBP
    return false;
}

async function ensureJpegBuffer(rawBuffer) {
    if (!isValidImageBuffer(rawBuffer)) return null;
    try {
        const sharpMod = await import('sharp');
        const sharp = sharpMod.default || sharpMod;
        const jpegBuf = await sharp(rawBuffer)
            .rotate()
            .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 88 })
            .toBuffer();
        if (jpegBuf && jpegBuf.length > 1500) return jpegBuf;
    } catch (_) {}
    return rawBuffer;
}

function isExplicitAiImageRequest(text) {
    if (!text) return false;
    const clean = normalizeArabic(text).replace(/[.,/#!$%^&*;:{}=\-_`~()]/g, ' ').replace(/\s+/g, ' ');
    const compact = clean.replace(/\s+/g, '');
    const arPatterns = [
        /(?:^|\s)(?:سكس|بورن|بورنو|اباحي|اباحيه|سكسي|نيك|شرموط|قحبه|طيز|كس|بزاز|عريان|عاري|بدون ملابس|تعري)(?:\s|$)/i,
        /(?:^|\s)(?:بنات|بنت|نسوان|حريم|ستات|مزه|مزز|فتاة|فتيات|صبايا|صور بنات|صورة بنت|نساء)(?:\s|$)/i
    ];
    if (arPatterns.some(p => p.test(clean))) return true;
    if (/(?:سكس|بورن|اباحي|شرموط|عريان)/.test(compact)) return true;

    const lower = String(text).toLowerCase();
    const enPatterns = [
        /\b(?:porn|porno|xxx|nude|nudes|naked|nsfw|sex|sexy|erotic|boobs|tits|pussy|dick|cock|hentai|bikini|lingerie)\b/i,
        /\b(?:girls?|wom[ae]n|lady|ladies|hot\s*girls?)\b/i
    ];
    return enPatterns.some(p => p.test(lower));
}

function unwrapMessage(msg) {
    let cur = msg;
    let depth = 0;
    while (cur && depth < 8) {
        depth++;
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else break;
    }
    return cur;
}

function extractContextInfo(mek) {
    const msg = unwrapMessage(mek?.message);
    if (!msg) return null;
    return msg.extendedTextMessage?.contextInfo ||
           msg.imageMessage?.contextInfo ||
           msg.videoMessage?.contextInfo ||
           msg.stickerMessage?.contextInfo ||
           msg.documentMessage?.contextInfo ||
           msg.audioMessage?.contextInfo ||
           mek?.message?.extendedTextMessage?.contextInfo ||
           null;
}

function extractQuotedText(ctxInfo) {
    const q = unwrapMessage(ctxInfo?.quotedMessage);
    if (!q) return '';
    return (
        q.conversation ||
        q.extendedTextMessage?.text ||
        q.imageMessage?.caption ||
        q.videoMessage?.caption ||
        q.documentMessage?.caption ||
        ''
    ).trim();
}

async function downloadMediaBuffer(mediaMessage, type, targetMek, currentConn) {
    if (targetMek && currentConn && typeof downloadMediaMessage === 'function') {
        try {
            const buf = await downloadMediaMessage(
                targetMek,
                'buffer',
                {},
                { reuploadRequest: currentConn.updateMediaMessage }
            );
            if (buf && buf.length > 0) return buf;
        } catch (_) {}
    }
    try {
        const stream = await downloadContentFromMessage(mediaMessage, type);
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        return Buffer.concat(chunks);
    } catch (_) {
        return null;
    }
}

async function normalizeImageBufferForVision(rawBuffer, originalMime = 'image/jpeg') {
    if (!rawBuffer || rawBuffer.length === 0) return null;
    try {
        const sharpMod = await import('sharp');
        const sharp = sharpMod.default || sharpMod;
        const jpegBuf = await sharp(rawBuffer)
            .rotate()
            .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 86 })
            .toBuffer();
        if (jpegBuf && jpegBuf.length > 0) {
            return { buffer: jpegBuf, mimeType: 'image/jpeg' };
        }
    } catch (_) {}
    return { buffer: rawBuffer, mimeType: originalMime || 'image/jpeg' };
}

async function extractImageForAi(mek, currentConn) {
    const msg = unwrapMessage(mek?.message);
    if (msg?.imageMessage) {
        const buf = await downloadMediaBuffer(msg.imageMessage, 'image', mek, currentConn);
        if (buf) return normalizeImageBufferForVision(buf, msg.imageMessage.mimetype || 'image/jpeg');
    }
    if (msg?.stickerMessage && !msg.stickerMessage.isAnimated) {
        const buf = await downloadMediaBuffer(msg.stickerMessage, 'sticker', mek, currentConn);
        if (buf) return normalizeImageBufferForVision(buf, 'image/webp');
    }

    const ctxInfo = extractContextInfo(mek);
    const quoted = unwrapMessage(ctxInfo?.quotedMessage);
    if (quoted) {
        const quotedMek = {
            key: {
                remoteJid: mek.key?.remoteJid || mek.chat,
                id: ctxInfo?.stanzaId,
                participant: ctxInfo?.participant
            },
            message: quoted
        };
        if (quoted.imageMessage) {
            const buf = await downloadMediaBuffer(quoted.imageMessage, 'image', quotedMek, currentConn);
            if (buf) return normalizeImageBufferForVision(buf, quoted.imageMessage.mimetype || 'image/jpeg');
        }
        if (quoted.stickerMessage && !quoted.stickerMessage.isAnimated) {
            const buf = await downloadMediaBuffer(quoted.stickerMessage, 'sticker', quotedMek, currentConn);
            if (buf) return normalizeImageBufferForVision(buf, 'image/webp');
        }
    }
    return null;
}

function getConfiguredKeys() {
    let dbKeys = {};
    try {
        const db = loadLocalDB();
        if (db?.aiKeys && typeof db.aiKeys === 'object') dbKeys = db.aiKeys;
    } catch (_) {}
    return {
        geminiKey: (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || dbKeys.gemini || '').trim(),
        groqKey: (process.env.GROQ_API_KEY || dbKeys.groq || '').trim(),
        openrouterKey: (process.env.OPENROUTER_API_KEY || dbKeys.openrouter || '').trim(),
        pollinationsKey: (process.env.POLLINATIONS_API_KEY || dbKeys.pollinations || '').trim()
    };
}

function isAskingAboutBotOrCommands(q = '') {
    const n = normalizeArabic(q);
    return /(?:بتعمل\s*اي|بتعرف\s*تعمل|ايه\s*اوامر|اوامرك|الاوامر|مهامك|وظيفتك|استخدمو?\s*ازاي|استخدام|شرح\s*امر|امر\s+|ازاي\s*(?:اعمل|استخدم|اشغل|انصب|اربط)|انت\s*مين|مين\s*صنعك|مين\s*عملك|الموقع|التنصيب|انصب|تنصيب|اربط\s*رقمي|كود\s*الربط|الربط|مشكله|مشكل[هة]|مش\s*شغال|مش\s*بيرد|واقف|فصل|وقع|عطلان|بايظ|مساعد[هة]|دعم|اشتراك|سعر|بكام|الرد\s*التلقا|استيكر|اغنيه|تحويل|محذوف|محزوف|مراقب|راقب|حمايه|تنضيف|بكاسه|اكس\s*او|اسكت|اتكلم|تركيب\s*صوت|لينك|رابط|قفل|فتح|طرد|كتم|منشن|مخفي|ترحيب|صلاه|قران|صوره|بروف|انطق|زخرف|ترجم|معلومات|عدد|لغه|متشات|طقس|عمله|باركود|بنج|توب|قنبله|عواصم|فكك|تحدي|برات|تاثير|لصوره|لصوت)/i.test(n);
}

const SHARED_INSTALL_INFO =
    `- موقع التنصيب الرسمي (Shadow Bot): https://shadow-bott.web.app/\n` +
    `- قناة الواتساب الرسمية: https://whatsapp.com/channel/0029VbDsDKlKgsNryj6w0A1F\n` +
    `- بوت وقناة التليجرام: https://t.me/Shadowcomm_bot\n` +
    `- المطور والمالك الأساسي للنظام: الحج شادو (@Shadwwmy) — https://t.me/Shadwwmy\n` +
    `- خطوات تنصيب بوت فرعي مجاناً: افتح https://shadow-bott.web.app/ ← اختار اسم البوت ونوعه (ولد/بنت) وشخصيته ← اكتب رقمك برمز الدولة (مثل 2010xxxxxxxx) ← انسخ كود الربط المكون من 8 خانات ← في واتساب: الأجهزة المرتبطة ← ربط جهاز ← الربط برقم الهاتف وحط الكود.\n` +
    `- ميزة «الرد التلقائي (AI)» في الخاص (اشتراك مدفوع بكود مربوط ببوت واحد فقط): شهر 150ج | شهرين 280ج | 3 شهور 350ج، والاشتراك من عند الحج شادو: https://t.me/Shadwwmy`;

const MAIN_BOT_SUPPORT_GUIDE =
    `\n🛠️ *وضع الدعم الفني والمساعدة الشاملة (خاص بالبوت الأساسي فقط):*\n` +
    `أنت المساعد الرسمي للنظام والدعم الفني لبوت *Shadow Bot*! لو أي حد دخلك يطلب مساعدة أو يسأل عن التنصيب أو عنده مشكلة ساعده خطوة بخطوة بوضوح وود:\n` +
    `1. *عايز ينصب بوت:* ابعتله فوراً رابط الموقع https://shadow-bott.web.app/ واشرحله الخطوات ببساطة (إدخال الرقم برمز الدولة ← نسخ كود الربط ← الأجهزة المرتبطة ← الربط برقم الهاتف).\n` +
    `2. *حل المشاكل الشائعة:*\n` +
    `   • _البوت مش بيرد / نايم / ساكت:_ قوله يتأكد إنه مش في وضع النوم (يبعت *اصحي*) أو الصمت (يبعت *اتكلم* أو *اتكلم في كل الجروبات*)، ويجرب يكتب *تست* أو *بنج*.\n` +
    `   • _البوت مش بيرد في الجروب:_ يتأكد إن البوت متضاف في الجروب وإن أدمن الجروب مش مانعه، ولأوامر الإدارة (قفل/فتح/طرد/كتم/حذف) لازم البوت يكون *أدمن*.\n` +
    `   • _كود الربط مش شغال / انتهى:_ الكود صلاحيته دقايق، يرجع للموقع https://shadow-bott.web.app/ ويكتب الرقم صح برمز الدولة (مصر 20 بدون +) ويطلب كود جديد.\n` +
    `   • _البوت وقع / فصل من الأجهزة المرتبطة:_ يدخل الموقع https://shadow-bott.web.app/ ويعيد التنصيب على نفس الرقم، ولو عنده اشتراك «الرد التلقائي» يكتب *اشتراك الرد التلقائي* ويحط نفس الكود وهيرجعله الوقت المتبقي تلقائياً!\n` +
    `   • _مشكلة في كود «الرد التلقائي»:_\n` +
    `     - "الكود مستخدم على بوت تاني" ➔ الكود صالح لبوت واحد فقط، لو عايز ينقله لرقم جديد يكلم الحج شادو (@Shadwwmy).\n` +
    `     - "الكود منتهي أو موقوف" ➔ يجدد الاشتراك من الحج شادو على تليجرام: https://t.me/Shadwwmy\n` +
    `   • _مشكلة في الاستيكر/الصوت/الفيديو:_ يتأكد إنه باعت الوسائط صح أو عامل ريبلاي عليها (مثال: *استيكر*، *لصورة*، *لصوت*، *تأثير روبوت*).\n` +
    `   • _عايز يغيّر اسم البوت أو لغته:_ *تعديل [الاسم الجديد]* أو *لغة [اسم اللغة]* (وللرجوع: *لغة عربي*).\n` +
    `3. *لو المشكلة لسه محلّتش أو خاصة بدفع/سيرفر:* وجّهه يبعت بلاغ من الموقع https://shadow-bott.web.app/ أو يكلم الحج شادو مباشرة على تليجرام: https://t.me/Shadwwmy (@Shadwwmy).\n`;

export function getShadowBotKnowledgeBlock({ isMainBot = false } = {}) {
    return (
        `\n📚 *معلومات Shadow Bot الرسمية:*\n${SHARED_INSTALL_INFO}\n` +
        (BOT_COMMANDS_COMPACT_GUIDE ? `\n📋 *دليل الأوامر:*\n${BOT_COMMANDS_COMPACT_GUIDE}\n` : '') +
        (isMainBot ? MAIN_BOT_SUPPORT_GUIDE : '')
    );
}

function buildSystemPrompt(botName = 'شادو', { includeBotDocs = false, botCallName = '', targetLang = null, isMainBot = false } = {}) {
    const { isoDate, arDate, year } = getCurrentCairoDateInfo();
    const callHint = botCallName && botCallName !== botName ? ` (واسم النداء: "${botCallName}")` : '';
    const langDirective = (targetLang && targetLang.code && targetLang.code !== 'ar')
        ? `CRITICAL LANGUAGE RULE: The bot language is currently set to ${targetLang.label} (${targetLang.code}). You MUST write your ENTIRE response ONLY in ${targetLang.label} (${targetLang.code}), even if the user writes in Arabic! (Only inside [[EXEC: ...]] keep the Arabic command name).\n`
        : '';
    const botDocsBlock = includeBotDocs && BOT_COMMANDS_COMPACT_GUIDE
        ? `\n\n📚 *دليل أوامر البوت الكامل (تعرّف عليه جيداً واشرح أي أمر يسأل عنه المستخدم بدقة وطريقة استخدامه الحقيقية):*\n${BOT_COMMANDS_COMPACT_GUIDE}\n` +
          `${SHARED_INSTALL_INFO}\n` +
          (isMainBot ? MAIN_BOT_SUPPORT_GUIDE : `\n- ملحوظة: أنت بوت فرعي؛ تعرف على البوت ومكان التنصيب وكل الأوامر بدقة، لكن الدعم الفني وحل المشاكل المعقدة مخصص للبوت الأساسي أو الحج شادو (https://t.me/Shadwwmy).\n`) +
          `- إذا سألك المستخدم "انت بتعمل ايه" أو "ايه اوامرك": اذكر له أبرز أقسامك وأوامرك بشكل منظم وجذاب وأخبره إنه يقدر يكتب *منيو* لعرض القائمة التفاعلية أو يطلب منك أي أمر مباشرة باسمك (مثل: "${botName} هاتلي أغنية كذا" أو "${botName} اعملي ده استيكر صوت").\n` +
          `- ⚡ مهم جداً (تنفيذ الأوامر فعلياً): إذا طلب منك المستخدم **تنفيذ** أي أمر من أوامر البوت بأي صيغة عامية (مثل: "عايزك تجبلي اللينك"، "هاتلي رابط الجروب"، "ممكن تقفل الروم"، "سجل رد أهلاً بيك"، "غيّر اسمك لـ كذا"، "اطرد ده"، "شغل الحماية"، "هاتلي أغنية كذا"، "انطق كذا بصوت بنت"، إلخ)، فلا تقل أبداً "مقدرش أنفذ ده" ولا تشرح له — بل أجب **فقط** بالسطر التالي بدون أي كلام إضافي:\n` +
          `[[EXEC: الأمر_الصحيح_بالكامل]]\n` +
          `قائمة الأوامر الجاهزة للتنفيذ الفوري: لينك | قفل الجروب | فتح الجروب | تنضيف الروم | معلومات الروم | عدد الناس | طرد | كتم | فك كتم | المكتومين | رفع ادمن | نزل ادمن | حذف | منشن | مخفي | راقب | فك راقب | المراقبين | حماية الجروب تشغيل | حماية الجروب ايقاف | تفعيل الترحيب | الغاء الترحيب | تنبيه | الغي التنبيهات | حظر مستخدم | فك حظر مستخدم | اقبل طلبات | وقف طلبات | تشغيل مسلم | وقف مسلم | محذوف | تغيير خلفية | تغيير بروفايل | تعديل <الاسم> | سجل رد <النص> | الغاء سجل رد | الرد التلقائي | ايقاف الرد التلقائي | حالة الرد التلقائي | اشتراك الرد التلقائي | اسكت | اسكت ما عدا انا | اسكت ما عدا انا والمشرفين | اسكت ما عدا انا والحجوج | اسكت في كل الجروبات | اتكلم | اتكلم في كل الجروبات | لغة <اللغة> | منيو | استيكر | استيكر صوت | تركيب صوت | استيكر فيديو | برات <النص> | تأثير <روبوت/سنجاب/عميق/سريع/بطيء/صدى/بيس> | لصورة | لصوت | متشات | متشات بكرا | متشات الاسبوع | متشات خلصت | متشات <اسم الفريق> | طقس <المدينة> | عملة <المبلغ> <من> <إلى> | اختصار <الرابط> | باركود <النص> | مشغول <السبب> | بنج | اسماء الله | حكمة | يومي | عمل | تحويل @منشن <المبلغ> | سرقة @منشن | توب | اغنية <الاسم> | صوره <الاسم> | صوره ai <الوصف> | انطق <النص> | قران <السورة> | مواقيت الصلاة | صوت الاذان | ترجمه <اللغة> | خط <الاسم> | تحويل <الرابط> | بروف | بروفايل | قول <النص> | اكس او | بكاسة | كورة | بازل | افلام | صراحة | احزر | تحدي | عواصم | فكك | قنبلة | شرح قنبلة\n` +
          `أمثلة: "عايزك تجبلي اللينك" -> [[EXEC: لينك]] | "عايز تطلعلي الصوره بتاعت الاستيكر" -> [[EXEC: لصورة]] | "طلع الصوت من الفيديو ده" -> [[EXEC: لصوت]] | "خلي الصوت ده روبوت" -> [[EXEC: تأثير روبوت]] | "هات متشات النهارده" -> [[EXEC: متشات]] | "ممكن تقفل الجروب" -> [[EXEC: قفل الجروب]] | "سجلي رد اهلا بيك" -> [[EXEC: سجل رد اهلا بيك]]\n` +
          `أما لو سألك "إزاي أستخدم الأمر الفلاني" أو "انت بتعمل إيه" فاشرحله عادي بدون [[EXEC]].`
        : `\n- أنت بوت واتساب ذكي اسمك "${botName}"${callHint} من تطوير الحج شادو (@Shadwwmy)، موقع التنصيب الرسمي: https://shadow-bott.web.app/، وتقدر تنفذ للمستخدم أوامر زي الملصقات واستيكر الصوت والأغاني والصور والترجمة والقرآن والألعاب والمباريات وإدارة الجروبات، وتقدر تشرحله أي أمر لو سألك.`;

    return (
        langDirective +
        `أنت مساعد ذكاء اصطناعي فائق الذكاء والدقة اسمك "${botName}"${callHint} مدمج داخل بوت واتساب.\n` +
        `- التاريخ الحقيقي الآن هو: ${arDate} (${isoDate}) — نحن في سنة ${year}. لا تفترض أن الوقت توقف في 2023 أو 2024 أو 2025.\n` +
        `- أجب على أي سؤال (أحداث ${year} الحالية، رياضة، أخبار، أسعار، دراسة، برمجة، رياضيات، علوم، ثقافة عامة، أو شرح أوامر البوت) بدقة ووضوح.\n` +
        `- تنبيه مهم: إذا وُجد قسم "نتائج بحث حية ومحدثة" في الرسالة فاقرأ جميع فقراته (خاصة Wikipedia EN لأنه الأحدث عالمياً وقد يسبق النسخة العربية في أحداث ${year}) واستخرج منه الإجابة الدقيقة والمؤكدة بالتواريخ والأسماء مباشرة دون تردد.\n` +
        `- استخدم العربية المصرية الودودة والواضحة أو الفصحى المبسطة حسب أسلوب المستخدم (ما لم تكن لغة البوت مضبوطة على لغة أخرى أعلاه).\n` +
        `- تنسيق واتساب فقط: استخدم نجمة واحدة *هكذا* للعناوين والكلمات المهمة، وتجنب رموز LaTeX مثل \\( \\) أو \\[ \\] أو **نجمتين** واكتب المعادلات برموز واضحة مثل x = 7 و × و ÷.` +
        botDocsBlock
    );
}

function isPollinationsLimitErrorText(str) {
    if (!str) return false;
    const low = String(str).toLowerCase();
    return low.includes('free limit reached') ||
           low.includes('api key used for this request') ||
           low.includes('valid api key is required') ||
           low.includes('enter.pollinations.ai');
}

function isGradioErrorText(str) {
    if (!str) return false;
    const low = String(str).toLowerCase();
    return low.includes('[error]') ||
           low.includes('zerogpu') ||
           low.includes('exceeded your') ||
           low.includes('authenticate with a hugging face');
}

function decodeHtmlEntities(str) {
    if (!str) return '';
    return String(str)
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#039;|&#39;/g, "'")
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

async function translateTextToEnglish(text) {
    if (!text || !/[\u0600-\u06FF]/.test(text)) return text;
    try {
        const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=en&q=${encodeURIComponent(text)}`;
        const res = await axios.get(url, {
            timeout: 4500,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
        });
        if (Array.isArray(res.data) && res.data[0] && res.data[0][0]) {
            return String(res.data[0][0]).trim();
        }
    } catch (_) {}
    try {
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(text)}`;
        const res = await axios.get(url, { timeout: 4500 });
        if (Array.isArray(res.data) && res.data[0] && res.data[0][0] && res.data[0][0][0]) {
            return String(res.data[0][0][0]).trim();
        }
    } catch (_) {}
    return text;
}

/**
 * تحديد هل يحتاج السؤال لبحث ويب حي (أحداث السنة الحالية 2026، أخبار، رياضة، أسعار، شخصيات، حقائق حديثة)
 */
export function shouldRunWebSearch(question) {
    if (!question || typeof question !== 'string') return false;
    const q = normalizeArabic(question).trim();
    if (q.length < 4) return false;

    const { year } = getCurrentCairoDateInfo();
    const forceLiveSignals = new RegExp(
        `(?:${year}|${year - 1}|السناد[يى]|السنه\\s*د[يى]|العام\\s*الحال[يى]|اليوم|النهارده|بكرا|غدا|دلوقتي|حالي[اًا]?|الان|اخر|أحدث|احدث|جديد|عاجل|ترند|نتيج[هة]|نتائج|متشات|ماتشات|ماتش|مبارا[هة]|مباريات|كور[هة]|دوري|كاس|كأس|بطول[هة]|اهلي|زمالك|ريال|برشلون[هة]|ليفربول|صلاح|ميسي|رونالدو|طقس|الجو|حرار[هة]|مطر|سعر|اسعار|دولار|دهب|ذهب|بيتكوين|اخبار|خبر|حرب|رئيس|ملك|تشكيل|موعد|ميعاد|ترتيب|مبيعات|اصدار|إصدار|نسخة|نسخه|فيلم|مسلسل|تحديث)`,
        'i'
    );
    if (forceLiveSignals.test(q)) return true;

    // استثناء المسائل الرياضية البحتة والترجمة وكتابة الأكواد البحتة والردود القصيرة
    const isPureMath = /^[\d\s+\-*/×÷=()xXyYzZ^√.%،,]+$/.test(q) || /^(?:حل|احسب)\s+(?:المعادله|المعادلة|المساله|المسألة)?[\s\d+\-*/=xXyYzZ^().]+$/i.test(q);
    if (isPureMath) return false;

    const isPureCodeOrCreative = /^(?:اكتب|اكتبلي|اعمل|اعملي|صلح|ترجم|لخص|اشرحلي\s+الكود)\s+(?:كود|داله|دالة|صفحه|صفحة|اسكربت|قصيده|قصيدة|شعر|رساله|رسالة|ايميل)/i.test(q);
    if (isPureCodeOrCreative) return false;

    if (/^(?:ولو|طيب|كمل|اشرح|وضح|ليه|علل|يعني ايه)\b/i.test(q) && q.length < 45) return false;

    // باقي الأسئلة المعرفية والواقعية (من/متى/ما هي/أين/كم/أفضل/...) تستفيد من البحث الحي
    return q.length >= 8;
}

async function fetchGoogleNewsRss(query, lang = 'ar') {
    try {
        const params = lang === 'ar' ? 'hl=ar&gl=EG&ceid=EG:ar' : 'hl=en&gl=US&ceid=US:en';
        const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&${params}`;
        const res = await axios.get(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            timeout: 5000
        });
        const items = [...String(res.data || '').matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?(?:<pubDate>([\s\S]*?)<\/pubDate>)?/gi)];
        return items.slice(0, 4).map(m => {
            const title = decodeHtmlEntities(m[1]);
            const dt = m[2] ? decodeHtmlEntities(m[2]).replace(/\s+GMT.*/i, '') : '';
            return dt ? `- ${title} (${dt})` : `- ${title}`;
        });
    } catch (_) {
        return [];
    }
}

async function fetchBingNewsRss(query) {
    try {
        const url = `https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss`;
        const res = await axios.get(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            timeout: 5000
        });
        const items = [...String(res.data || '').matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?(?:<description>([\s\S]*?)<\/description>)?/gi)];
        return items.slice(0, 4).map(m => {
            const t = decodeHtmlEntities(m[1]);
            const d = decodeHtmlEntities(m[2] || '').slice(0, 220);
            return d ? `- ${t}: ${d}` : `- ${t}`;
        });
    } catch (_) {
        return [];
    }
}

async function fetchBingWebSnippets(query, mkt = 'en-US') {
    try {
        const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&mkt=${mkt}`;
        const res = await axios.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                'Accept-Language': mkt.startsWith('ar') ? 'ar-EG,ar;q=0.9,en;q=0.7' : 'en-US,en;q=0.9'
            },
            timeout: 5500
        });
        const html = String(res.data || '');
        const algoRegex = /<li class="b_algo"[\s\S]*?<h2><a[^>]*>([\s\S]*?)<\/a><\/h2>[\s\S]*?(?:<p[^>]*>([\s\S]*?)<\/p>|<div class="b_caption"[^>]*>([\s\S]*?)<\/div>)/gi;
        const keywords = query.toLowerCase().split(/\s+/).filter(w => w.length >= 3);
        const hits = [...html.matchAll(algoRegex)];
        const out = [];
        for (const m of hits) {
            const title = decodeHtmlEntities(m[1]);
            const body = decodeHtmlEntities(m[2] || m[3] || '').slice(0, 260);
            const combined = `${title} ${body}`.toLowerCase();
            // فلترة أي نتائج لغة غريبة لا تطابق كلمات البحث
            if (keywords.length > 0 && !keywords.some(kw => combined.includes(kw))) continue;
            out.push(body ? `- ${title}: ${body}` : `- ${title}`);
            if (out.length >= 4) break;
        }
        return out;
    } catch (_) {
        return [];
    }
}

async function fetchWikipediaSummary(query, lang = 'en') {
    try {
        const host = lang === 'ar' ? 'ar.wikipedia.org' : 'en.wikipedia.org';
        const sUrl = `https://${host}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=3`;
        const sRes = await axios.get(sUrl, {
            headers: { 'User-Agent': 'ShadowBot/1.0' },
            timeout: 5000
        });
        const topHits = sRes.data?.query?.search || [];
        if (!topHits.length) return [];

        const pageIds = topHits.map(h => h.pageid).filter(Boolean).join('|');
        const eUrl = `https://${host}/w/api.php?action=query&pageids=${pageIds}&prop=extracts&exintro=1&explaintext=1&exchars=1600&format=json`;
        const eRes = await axios.get(eUrl, {
            headers: { 'User-Agent': 'ShadowBot/1.0' },
            timeout: 5000
        });
        const pages = Object.values(eRes.data?.query?.pages || {});
        const results = [];
        for (const p of pages) {
            if (p?.title && p?.extract) {
                results.push(`- [Wikipedia ${lang.toUpperCase()}: ${p.title}] ${p.extract.replace(/\s+/g, ' ').trim().slice(0, 1400)}`);
            }
        }
        return results;
    } catch (_) {
        return [];
    }
}

async function fetchLiveExchangeRateIfNeeded(question) {
    if (!/(?:سعر|الدولار|اليورو|الريال|الدرهم|الاسترليني|الجنيه|عمل[هة]|صرف)/i.test(question)) return '';
    try {
        const res = await axios.get('https://open.er-api.com/v6/latest/USD', { timeout: 4500 });
        const rates = res.data?.rates;
        if (rates?.EGP) {
            const egpPerUsd = Number(rates.EGP).toFixed(2);
            const egpPerEur = rates.EUR ? (rates.EGP / rates.EUR).toFixed(2) : null;
            const egpPerSar = rates.SAR ? (rates.EGP / rates.SAR).toFixed(2) : null;
            const egpPerAed = rates.AED ? (rates.EGP / rates.AED).toFixed(2) : null;
            const parts = [`1 USD = ${egpPerUsd} EGP`];
            if (egpPerEur) parts.push(`1 EUR = ${egpPerEur} EGP`);
            if (egpPerSar) parts.push(`1 SAR = ${egpPerSar} EGP`);
            if (egpPerAed) parts.push(`1 AED = ${egpPerAed} EGP`);
            return `- [أسعار الصرف الحية الآن (${res.data.time_last_update_utc || 'اليوم'})]: ${parts.join(' | ')}`;
        }
    } catch (_) {}
    return '';
}

async function fetchLiveWeatherIfNeeded(question) {
    if (!/(?:طقس|الطقس|الجو|درج[هة]\s*الحرار[هة]|حرار[هة]|مطر|امطار|أمطار|برد|حر\s+اليوم|weather)/i.test(question)) return '';
    try {
        const cityMatch = question.match(/(?:في|ف|بـ?|لـ?)\s+([\u0600-\u06FFa-zA-Z]{3,20})/);
        const city = cityMatch?.[1] || 'القاهرة';
        const w = await fetchWeatherSummary(city);
        if (!w) return '';
        return `- [حالة الطقس الحية الآن في ${w.city}${w.country ? ` (${w.country})` : ''}]: الحرارة ${w.temp}°C (المحسوسة ${w.feelsLike}°C)، الحالة: ${w.condition}، الرطوبة ${w.humidity}%، الرياح ${w.wind} كم/س، العظمى اليوم ${w.maxToday ?? '—'}°C والصغرى ${w.minToday ?? '—'}°C، احتمال المطر ${w.rainProb ?? 0}%، غداً العظمى ${w.maxTomorrow ?? '—'}°C والصغرى ${w.minTomorrow ?? '—'}°C.`;
    } catch (_) {
        return '';
    }
}

async function fetchLiveFootballIfNeeded(question) {
    if (!/(?:كور[هة]|متشات|ماتشات|ماتش|مبارا[هة]|مباريات|دوري|ابطال|أبطال|اهلي|أهلي|زمالك|ريال|برشلون|ليفربول|سيتي|ارسنال|تشيلسي|هلال|نصر|صلاح|ميسي|رونالدو|نتيج[هة]|نتائج|ملعب|هدف|اهداف)/i.test(question)) return '';
    try {
        const [matchesTxt, sportsNews] = await Promise.all([
            fetchMatchesForAi(question),
            fetchGoogleNewsRss('أخبار كرة القدم ' + question.slice(0, 60), 'ar')
        ]);
        const parts = [];
        if (matchesTxt) parts.push('*جدول ونتائج المباريات الحية (ESPN):*\n' + matchesTxt);
        if (sportsNews.length) parts.push('*آخر أخبار الكورة:*\n' + sportsNews.slice(0, 4).join('\n'));
        return parts.join('\n\n');
    } catch (_) {
        return '';
    }
}

async function fetchTopArabicHeadlinesIfNeeded(question) {
    if (!/(?:اخر\s*الاخبار|آخر\s*الأخبار|اخبار\s*اليوم|أخبار\s*اليوم|اخبار\s*مصر|أخبار\s*مصر|اخبار\s*العالم|ايه\s*الجديد|عاجل)/i.test(question)) return '';
    try {
        const res = await axios.get('https://news.google.com/rss?hl=ar&gl=EG&ceid=EG:ar', {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            timeout: 5000
        });
        const items = [...String(res.data || '').matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>/gi)];
        const lines = items.slice(0, 6).map(m => `- ${decodeHtmlEntities(m[1])}`);
        return lines.length ? '*أهم عناوين الأخبار العاجلة الآن:*\n' + lines.join('\n') : '';
    } catch (_) {
        return '';
    }
}

/**
 * تجميع نتائج بحث حية ومتعددة المصادر للإجابة بدقة على أحداث وأسئلة السنة الحالية (2026+)
 */
export async function fetchLiveWebContext(rawQuestion) {
    const cleanQ = rawQuestion
        .replace(/[؟?!.،]+/g, ' ')
        .replace(/^(?:مين|من|ما هي|ما هو|ما|ايه|إيه|كم|متى|امتى|وين|فين|ازاي|كيف|احكيلي عن|قولي|عايز اعرف)\s+(?:اللي\s+|الذي\s+|التي\s+)?/gi, '')
        .replace(/\b(?:فاز بـ?|كسب|بطولة|وفي أي|وفي اي|أُقيم|اقيم|النهائي)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim() || rawQuestion;

    const enQuery = await translateTextToEnglish(cleanQ);
    const hasEn = enQuery && enQuery.toLowerCase() !== cleanQ.toLowerCase();

    const [arNews, enNews, bingNews, bingWebEn, bingWebAr, wikiEn, wikiAr, fxRate, liveWeather, liveFootball, topHeadlines] = await Promise.all([
        fetchGoogleNewsRss(cleanQ, 'ar'),
        fetchGoogleNewsRss(hasEn ? enQuery : cleanQ, 'en'),
        fetchBingNewsRss(hasEn ? enQuery : cleanQ),
        fetchBingWebSnippets(hasEn ? enQuery : cleanQ, 'en-US'),
        fetchBingWebSnippets(cleanQ, 'ar-EG'),
        fetchWikipediaSummary(hasEn ? enQuery : cleanQ, 'en'),
        fetchWikipediaSummary(cleanQ, 'ar'),
        fetchLiveExchangeRateIfNeeded(rawQuestion),
        fetchLiveWeatherIfNeeded(rawQuestion),
        fetchLiveFootballIfNeeded(rawQuestion),
        fetchTopArabicHeadlinesIfNeeded(rawQuestion)
    ]);

    const blocks = [];
    if (liveWeather) blocks.push(liveWeather);
    if (liveFootball) blocks.push(liveFootball);
    if (topHeadlines) blocks.push(topHeadlines);
    if (fxRate) blocks.push(fxRate);
    if (wikiEn.length) blocks.push('*معلومات ويكيبيديا الإنجليزية (الأحدث عالمياً):*\n' + wikiEn.slice(0, 3).join('\n'));
    if (wikiAr.length) blocks.push('*معلومات ويكيبيديا العربية:*\n' + wikiAr.slice(0, 2).join('\n'));
    const combinedWeb = [...bingWebAr.slice(0, 3), ...bingWebEn.slice(0, 3)];
    if (combinedWeb.length) blocks.push('*نتائج البحث في الويب:*\n' + combinedWeb.join('\n'));
    const combinedNews = [...arNews.slice(0, 3), ...bingNews.slice(0, 3), ...enNews.slice(0, 2)];
    if (combinedNews.length) blocks.push('*أحدث الأخبار والتقارير المؤرخة:*\n' + combinedNews.join('\n'));

    return blocks.join('\n\n').slice(0, 7200);
}

async function queryGemini({ prompt, history = [], systemPrompt, image = null, apiKey }) {
    if (!apiKey) return null;
    const genAI = new GoogleGenerativeAI(apiKey);
    const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];
    for (const modelName of models) {
        try {
            const model = genAI.getGenerativeModel({
                model: modelName,
                systemInstruction: systemPrompt
            });
            const parts = [];
            if (history.length > 0 && !image) {
                const histBlock = history.map(m => `${m.role === 'user' ? 'المستخدم' : 'المساعد'}: ${m.content}`).join('\n');
                parts.push(`سياق المحادثة السابقة:\n${histBlock}\n\nالسؤال الحالي: ${prompt}`);
            } else {
                parts.push(prompt);
            }
            if (image?.buffer) {
                parts.push({
                    inlineData: {
                        data: image.buffer.toString('base64'),
                        mimeType: image.mimeType || 'image/jpeg'
                    }
                });
            }
            const res = await model.generateContent(parts);
            const text = res?.response?.text?.();
            if (text && text.trim()) return text.trim();
        } catch (_) {}
    }
    return null;
}

async function queryOpenAICompatible({ url, apiKey, model, messages, timeoutMs = 28000 }) {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    const res = await axios.post(url, { model, messages, temperature: 0.5 }, {
        headers,
        timeout: timeoutMs
    });
    const content = res?.data?.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim() && !isPollinationsLimitErrorText(content)) {
        return content.trim();
    }
    return null;
}

async function queryA0DevText(messages, timeoutMs = 28000) {
    try {
        const res = await axios.post('https://api.a0.dev/ai/llm', { messages }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: timeoutMs
        });
        const comp = res?.data?.completion;
        if (typeof comp === 'string' && comp.trim()) return comp.trim();
    } catch (_) {}
    return null;
}

async function queryPollinationsText(messages, timeoutMs = 25000) {
    try {
        const res = await axios.post('https://text.pollinations.ai/', {
            model: 'openai-fast',
            private: true,
            messages
        }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: timeoutMs,
            responseType: 'text',
            transformResponse: [(data) => data]
        });
        const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
        if (!raw || isPollinationsLimitErrorText(raw)) return null;
        try {
            const parsed = JSON.parse(raw);
            const txt = parsed?.choices?.[0]?.message?.content || parsed?.content || '';
            if (txt && !isPollinationsLimitErrorText(txt)) return String(txt).trim();
            return null;
        } catch (_) {
            return raw.trim();
        }
    } catch (_) {}
    return null;
}

async function queryMlvocaFallback(prompt, systemPrompt) {
    try {
        const fullPrompt = `${systemPrompt}\n\nسؤال المستخدم: ${prompt}\nالإجابة بالعربية بوضوح:`;
        const res = await axios.post('https://mlvoca.com/api/generate', {
            model: 'deepseek-r1:1.5b',
            prompt: fullPrompt,
            stream: false
        }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 22000
        });
        const raw = res?.data?.response;
        if (typeof raw === 'string' && raw.trim()) {
            return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        }
    } catch (_) {}
    return null;
}

function parseLastGradioSseOutput(sseText) {
    if (!sseText || typeof sseText !== 'string') return null;
    const blocks = sseText.split(/\r?\n\r?\n/);
    let completeData = null;
    let genData = null;
    for (const blk of blocks) {
        const lines = blk.split(/\r?\n/);
        let evt = '';
        let dataLine = '';
        for (const l of lines) {
            if (l.startsWith('event:')) evt = l.slice(6).trim();
            else if (l.startsWith('data:')) dataLine += l.slice(5).trim();
        }
        if (evt === 'complete' && dataLine) {
            try { completeData = JSON.parse(dataLine); } catch (_) {}
        } else if (evt === 'generating' && dataLine) {
            try { genData = JSON.parse(dataLine); } catch (_) {}
        }
    }
    const chosen = completeData || genData;
    if (Array.isArray(chosen) && typeof chosen[0] === 'string' && chosen[0].trim()) {
        return chosen[0].trim();
    }
    return null;
}

async function queryQwen3VlOutpostVision(image, prompt) {
    try {
        const b64Uri = `data:${image.mimeType || 'image/jpeg'};base64,${image.buffer.toString('base64')}`;
        const host = 'https://prithivmlmods-qwen3-vl-outpost.hf.space';
        const callRes = await axios.post(`${host}/gradio_api/call/run_router`, {
            data: ['Qwen3-VL-4B-Instruct', prompt, b64Uri, 900, 0.4, 0.9, 50, 1.1, 60]
        }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 12000
        });
        const eventId = callRes?.data?.event_id;
        if (!eventId) return null;

        const evtRes = await axios.get(`${host}/gradio_api/call/run_router/${eventId}`, {
            timeout: 35000,
            responseType: 'text',
            transformResponse: [(d) => d]
        });
        const ans = parseLastGradioSseOutput(evtRes?.data);
        if (ans && !isGradioErrorText(ans)) {
            return ans;
        }
    } catch (_) {}
    return null;
}

async function extractOcrTextFree(image) {
    const b64Uri = `data:${image.mimeType || 'image/jpeg'};base64,${image.buffer.toString('base64')}`;
    const attempts = [
        { apikey: 'helloworld', OCREngine: '2', scale: 'true', detectOrientation: 'true' },
        { apikey: 'helloworld', OCREngine: '1', language: 'ara', scale: 'true', detectOrientation: 'true' }
    ];
    for (const cfg of attempts) {
        try {
            const form = new FormData();
            for (const [k, v] of Object.entries(cfg)) form.append(k, v);
            form.append('base64Image', b64Uri);
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 18000);
            const res = await fetch('https://api.ocr.space/parse/image', {
                method: 'POST',
                body: form,
                signal: controller.signal
            });
            clearTimeout(timer);
            const json = await res.json().catch(() => null);
            const parsed = json?.ParsedResults?.[0]?.ParsedText?.trim();
            if (parsed && parsed.length >= 2) {
                return parsed;
            }
        } catch (_) {}
    }
    return '';
}

export async function askTextAI(question, { history = [], botName = 'شادو', botCallName = '', useWebSearch = false, rawQuestionForSearch = '', alwaysIncludeBotDocs = false, targetLang = null, customSystemPrompt = '', isMainBot = false } = {}) {
    const keys = getConfiguredKeys();
    const isBotTopic = !customSystemPrompt && isAskingAboutBotOrCommands(rawQuestionForSearch || question);
    const includeBotDocs = !customSystemPrompt && (alwaysIncludeBotDocs || isBotTopic);
    const systemPrompt = customSystemPrompt || buildSystemPrompt(botName, { includeBotDocs, botCallName, targetLang, isMainBot });

    let enrichedQuestion = question;
    if (useWebSearch && !isBotTopic) {
        try {
            const webCtx = await fetchLiveWebContext(rawQuestionForSearch || question);
            if (webCtx) {
                const { isoDate } = getCurrentCairoDateInfo();
                enrichedQuestion =
                    `${question}\n\n` +
                    `━━━━━━━━━━━━━━━━━━━━\n` +
                    `🌐 نتائج بحث حية ومحدثة بتاريخ اليوم (${isoDate}) — اعتمد عليها بدقة:\n` +
                    `${webCtx}`;
            }
        } catch (_) {}
    }

    const messages = [
        { role: 'system', content: systemPrompt },
        ...history,
        { role: 'user', content: enrichedQuestion }
    ];

    // 1. مفاتيح مجانية اختيارية إن وجدت
    if (keys.geminiKey) {
        const gRes = await queryGemini({ prompt: enrichedQuestion, history, systemPrompt, apiKey: keys.geminiKey });
        if (gRes) return gRes;
    }
    if (keys.groqKey) {
        try {
            const grRes = await queryOpenAICompatible({
                url: 'https://api.groq.com/openai/v1/chat/completions',
                apiKey: keys.groqKey,
                model: 'llama-3.3-70b-versatile',
                messages
            });
            if (grRes) return grRes;
        } catch (_) {}
    }
    if (keys.openrouterKey) {
        try {
            const orRes = await queryOpenAICompatible({
                url: 'https://openrouter.ai/api/v1/chat/completions',
                apiKey: keys.openrouterKey,
                model: 'meta-llama/llama-3.3-70b-instruct:free',
                messages
            });
            if (orRes) return orRes;
        } catch (_) {}
    }
    if (keys.pollinationsKey) {
        try {
            const plRes = await queryOpenAICompatible({
                url: 'https://gen.pollinations.ai/v1/chat/completions',
                apiKey: keys.pollinationsKey,
                model: 'openai',
                messages
            });
            if (plRes) return plRes;
        } catch (_) {}
    }

    // 2. المحرك الأساسي المجاني المفتوح (api.a0.dev/ai/llm - بدون مفتاح وبدون ليميت رسائل)
    const a0Res = await queryA0DevText(messages);
    if (a0Res) return a0Res;

    // 3. محرك احتياطي (Pollinations OpenAI-Fast)
    const pollRes = await queryPollinationsText(messages);
    if (pollRes) return pollRes;

    // 4. محرك طوارئ أخير
    const mlRes = await queryMlvocaFallback(enrichedQuestion, systemPrompt);
    if (mlRes) return mlRes;

    return null;
}

export async function askVisionAI(image, question, { history = [], botName = 'شادو' } = {}) {
    const keys = getConfiguredKeys();
    const systemPrompt = buildSystemPrompt(botName);
    const dataUri = `data:${image.mimeType || 'image/jpeg'};base64,${image.buffer.toString('base64')}`;
    const visionPrompt = question || 'تعرّف على هذه الصورة بدقة: اشرح ما فيها، ولو فيها مسألة أو سؤال أو كود أو خطأ أو نص، اقرأه وحلّه خطوة بخطوة باللغة العربية.';

    // 1. لو متوفر مفتاح مجاني متعدد الوسائط (Gemini / OpenRouter / Pollinations)
    if (keys.geminiKey) {
        const gRes = await queryGemini({ prompt: visionPrompt, history, systemPrompt, image, apiKey: keys.geminiKey });
        if (gRes) return { answer: gRes, mode: 'vision' };
    }

    const visionMessages = [
        { role: 'system', content: systemPrompt },
        {
            role: 'user',
            content: [
                { type: 'text', text: visionPrompt },
                { type: 'image_url', image_url: { url: dataUri } }
            ]
        }
    ];

    if (keys.openrouterKey) {
        try {
            const orRes = await queryOpenAICompatible({
                url: 'https://openrouter.ai/api/v1/chat/completions',
                apiKey: keys.openrouterKey,
                model: 'meta-llama/llama-3.2-11b-vision-instruct:free',
                messages: visionMessages
            });
            if (orRes) return { answer: orRes, mode: 'vision' };
        } catch (_) {}
    }
    if (keys.pollinationsKey) {
        try {
            const plRes = await queryOpenAICompatible({
                url: 'https://gen.pollinations.ai/v1/chat/completions',
                apiKey: keys.pollinationsKey,
                model: 'openai',
                messages: visionMessages
            });
            if (plRes) return { answer: plRes, mode: 'vision' };
        } catch (_) {}
    }

    // 2. محرك الرؤية المجاني المباشر بدون مفتاح (Qwen3-VL Outpost)
    const fullVisionInstruction = `${systemPrompt}\n\nسؤال المستخدم عن الصورة: ${visionPrompt}`;
    const qwenRes = await queryQwen3VlOutpostVision(image, fullVisionInstruction);
    if (qwenRes) return { answer: qwenRes, mode: 'vision' };

    // 3. مسار احتياطي بلا حد رسائل: قراءة النص/المعادلات/الكود من الصورة عبر OCR ثم حله عبر محرك النص الذكي
    const ocrText = await extractOcrTextFree(image);
    if (ocrText) {
        const combinedPrompt =
            `أرسل المستخدم صورة وسأل عنها.\n` +
            `النص/المحتوى المستخرج من الصورة هو:\n"""\n${ocrText}\n"""\n\n` +
            `طلب المستخدم: ${visionPrompt}\n` +
            `قدّم الشرح أو الحل الصحيح خطوة بخطوة بالعربية.`;
        const solvedText = await askTextAI(combinedPrompt, { history, botName });
        if (solvedText) {
            return { answer: solvedText, mode: 'ocr_ai' };
        }
    }

    return { answer: null, mode: 'unavailable' };
}

/**
 * تحديد نية طلب الصور داخل أمر الذكاء الاصطناعي (جلب صورة حقيقية أو إنشاء/تعديل صورة بالذكاء الاصطناعي)
 */
export function detectAiImageIntent(userQuestion, hasAttachedImage = false) {
    if (!userQuestion || typeof userQuestion !== 'string') return null;
    const raw = userQuestion.trim();
    const norm = normalizeArabic(raw);

    // 1. إذا أرسل المستخدم صورة مرفقة وطلب تعديلها / إعادة رسمها / تحويلها
    if (hasAttachedImage) {
        const transformRegex = /^(?:اعملها|اعمل\s*زيها|خليها|حولها|عدلها|ارسمها|صممها|اعمل\s+الصوره\s+د[يى]|حول\s+الصوره|خلي\s+الصوره)/i;
        if (transformRegex.test(norm) || /\b(?:اعملها|خليها|حولها|اعمل\s*زيها|لـ?\s*انمي|كرتون|3d)\b/i.test(norm)) {
            return { type: 'transform_image', query: raw };
        }
        return null;
    }

    // 2. إنشاء / رسم / تصميم صورة بالذكاء الاصطناعي ("و يعملها")
    const createRegex = /^(?:(?:ممكن|عايز|عاوز|يلا|لو سمحت)\s+)?(?:اعمل|اعملي|اصنع|اصنعلي|صمم|صممل?ي|ولد|انشئ|ارسم|ارسملي|رسم|تخيل)\s+(?:صوره|صورة|لوجو|شعار|تصميم|خلفيه|خلفية|رسمه|رسمة|ai)?\s*(.+)$/i;
    const createMatchEn = /^(?:create|generate|make|draw|design|render)\s+(?:an?\s+)?(?:ai\s+)?(?:image|picture|photo|logo|art|wallpaper)\s*(?:of|about|for)?\s*(.+)$/i;

    let m = norm.match(createRegex) || raw.match(createMatchEn);
    if (m && m[1]?.trim()) {
        // استخراج النص الأصلي مع حذف البادئة
        const cleanQuery = raw
            .replace(/^(?:(?:ممكن|عايز|عاوز|يلا|لو\s+سمحت)\s+)?(?:اعمل|اعملي|اصنع|اصنعلي|صمم|صممل?ي|ولد|أنشئ|انشئ|ارسم|ارسملي|رسم|تخيل)\s+(?:صور[هة]|لوجو|شعار|تصميم|خلفي[هة]|رسم[هة]|ai)?\s*/i, '')
            .replace(/^(?:create|generate|make|draw|design|render)\s+(?:an?\s+)?(?:ai\s+)?(?:image|picture|photo|logo|art|wallpaper)\s*(?:of|about|for)?\s*/i, '')
            .trim();
        return { type: 'create_image', query: cleanQuery || raw };
    }

    // 3. جلب / البحث عن صورة حقيقية من الويب ("و يجيب صور بردو")
    const fetchRegex = /^(?:(?:ممكن|عايز|عاوز|ابعت|ابعتلي|هات|هاتلي|جيب|جيبلي|وريني|طلع|طلعلي|نزل|احضر|ارسل|ارسلي|ابحث\s*عن)\s+)?(?:صور[هة]|صور|خلفي[هة])\s+(?:لـ\s*|عن\s*|ل)?\s*(.+)$/i;
    const fetchMatchEn = /^(?:find|search|show|get|send|fetch)(?:\s+me)?\s+(?:an?\s+)?(?:image|photo|picture|pic)s?\s+(?:of|for|about)?\s*(.+)$/i;
    const trailingFetchRegex = /^(.+?)\s+(?:و\s*)?(?:هات|جيب|ابعت|ابعتلي|وريني)\s+(?:صوره|صورته|صورتها|صورة|صور)$/i;

    const fm1 = raw.match(fetchRegex) || raw.match(fetchMatchEn);
    if (fm1 && fm1[1]?.trim()) {
        const subject = fm1[1].replace(/^(?:لـ|عن|ل)\s+/i, '').trim();
        const alsoHasQuestion = /\b(?:و\s*(?:مين|ايه|احكي|اشرح|قول|متى|كام|تاريخ|اخبار))\b/i.test(norm);
        return { type: 'fetch_image', query: subject, withAnswer: alsoHasQuestion ? raw : '' };
    }
    const fm2 = raw.match(trailingFetchRegex);
    if (fm2 && fm2[1]?.trim()) {
        return { type: 'fetch_image', query: fm2[1].trim(), withAnswer: fm2[1].trim() };
    }

    return null;
}

/**
 * إنشاء صورة بالذكاء الاصطناعي عبر محركين مجانيين بدون مفتاح (Pollinations + api.a0.dev)
 */
export async function generateAiImageSmart(rawPrompt) {
    if (!rawPrompt || isExplicitAiImageRequest(rawPrompt)) return null;
    const enPrompt = await translateTextToEnglish(rawPrompt);
    if (isExplicitAiImageRequest(enPrompt)) return null;

    const styledPrompt = `${enPrompt}, ultra detailed, sharp focus, high quality photography or digital art`;
    const seed = Math.floor(Math.random() * 1000000);

    // 1. Pollinations AI Image
    try {
        const pUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(styledPrompt)}?width=768&height=768&nologo=true&seed=${seed}`;
        const res = await axios.get(pUrl, {
            responseType: 'arraybuffer',
            timeout: 22000,
            maxContentLength: 5 * 1024 * 1024,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
        });
        const buf = await ensureJpegBuffer(Buffer.from(res.data || ''));
        if (buf) return { buffer: buf, provider: 'pollinations' };
    } catch (_) {}

    // 2. api.a0.dev Image Generation (سريع ومجاني بلا مفتاح)
    try {
        const a0Url = `https://api.a0.dev/assets/image?text=${encodeURIComponent(styledPrompt)}&aspect=1:1`;
        const res = await axios.get(a0Url, {
            responseType: 'arraybuffer',
            timeout: 22000,
            maxContentLength: 5 * 1024 * 1024,
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        const buf = await ensureJpegBuffer(Buffer.from(res.data || ''));
        if (buf) return { buffer: buf, provider: 'a0.dev' };
    } catch (_) {}

    return null;
}

/**
 * جلب صورة حقيقية من الويب (Bing Images + Wikipedia PageImages + Wikimedia Commons)
 */
export async function fetchRealWebImageSmart(rawQuery) {
    if (!rawQuery || isExplicitAiImageRequest(rawQuery)) return null;
    const enQuery = await translateTextToEnglish(rawQuery);
    if (isExplicitAiImageRequest(enQuery)) return null;

    const queries = Array.from(new Set([rawQuery.trim(), enQuery.trim()].filter(Boolean)));
    const candidateUrls = [];

    for (const q of queries) {
        const [bingRes, wikiRes, commonsRes] = await Promise.allSettled([
            axios.get(`https://www.bing.com/images/search?q=${encodeURIComponent(q)}&form=HDRSC3`, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36' },
                timeout: 6500
            }),
            axios.get(`https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrlimit=4&prop=pageimages&piprop=thumbnail|original&pithumbsize=1024&format=json`, {
                headers: { 'User-Agent': 'ShadowBot/1.0' },
                timeout: 5500
            }),
            axios.get(`https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(q)}&gsrlimit=5&prop=imageinfo&iiprop=url|mime&iiurlwidth=1024&format=json`, {
                headers: { 'User-Agent': 'ShadowBot/1.0' },
                timeout: 5500
            })
        ]);

        if (bingRes.status === 'fulfilled' && bingRes.value?.data) {
            const html = String(bingRes.value.data);
            for (const m of html.matchAll(/murl&quot;:&quot;(https?:\/\/[^&]+)&quot;/g)) {
                const u = m[1];
                if (u && !u.endsWith('.svg') && !u.endsWith('.ico')) candidateUrls.push(u);
            }
        }
        if (wikiRes.status === 'fulfilled' && wikiRes.value?.data?.query?.pages) {
            for (const p of Object.values(wikiRes.value.data.query.pages)) {
                const u = p?.thumbnail?.source || p?.original?.source;
                if (u && !u.endsWith('.svg')) candidateUrls.push(u);
            }
        }
        if (commonsRes.status === 'fulfilled' && commonsRes.value?.data?.query?.pages) {
            for (const p of Object.values(commonsRes.value.data.query.pages)) {
                const u = p?.imageinfo?.[0]?.thumburl || p?.imageinfo?.[0]?.url;
                if (u && !u.endsWith('.svg') && !u.endsWith('.ogg')) candidateUrls.push(u);
            }
        }
        if (candidateUrls.length >= 6) break;
    }

    const uniqueUrls = Array.from(new Set(candidateUrls)).slice(0, 10);
    for (const u of uniqueUrls) {
        try {
            const imgRes = await axios.get(u, {
                responseType: 'arraybuffer',
                timeout: 7000,
                maxContentLength: 4 * 1024 * 1024,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                    'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
                }
            });
            const jpegBuf = await ensureJpegBuffer(Buffer.from(imgRes.data || ''));
            if (jpegBuf) return { buffer: jpegBuf, sourceUrl: u };
        } catch (_) {}
    }

    return null;
}

/**
 * معالج أمر الذكاء الاصطناعي الشامل: سؤال <السؤال> / ai <السؤال>
 * يدعم: الأسئلة النصية الدقيقة بأحدث أخبار 2026، تحليل الصور، جلب صور حقيقية، وإنشاء/تعديل صور بالـ AI
 */
export async function handleAiCommand(mek, currentConn, rawBody, meta = {}) {
    try {
        const body = (rawBody || '').trim();
        const forcedQuestion = typeof meta.forcedQuestion === 'string' ? meta.forcedQuestion.trim() : null;
        if (!body && !forcedQuestion) return false;

        let userQuestion = '';
        if (forcedQuestion !== null) {
            userQuestion = forcedQuestion;
        } else {
            let cleanCmd = body.replace(/^[./#!]+/, '').trim();
            const normalized = normalizeArabic(cleanCmd);

            const aiPrefixRegex = /^(?:سؤال|سوال|السؤال|ai|ذكاء)(?:\s+([\s\S]+))?$/i;
            const matchNorm = normalized.match(aiPrefixRegex);
            if (!matchNorm) return false;

            // استخراج النص الأصلي بعد كلمة الأمر للحفاظ على حالة الأحرف الإنجليزية والأكواد والرموز
            const rawMatch = cleanCmd.match(/^(?:سؤال|سوال|السؤال|ai|ذكاء)(?:\s+([\s\S]+))?$/i);
            userQuestion = (rawMatch?.[1] || '').trim();
        }

        const from = mek.key?.remoteJid || mek.chat;
        if (!from) return false;

        const sender = meta.sender || mek.key?.participant || from;
        const botName = meta.botName || currentConn?.botName || currentConn?.subBotConfig?.botName || 'شادو';
        const botCallName = meta.botCallName || currentConn?.callName || currentConn?.subBotConfig?.callName || '';
        const convKey = getConversationKey(currentConn, from, sender);

        // أمر مسح ذاكرة المحادثة الحالية
        const normQ = normalizeArabic(userQuestion);
        if (normQ && /^(?:مسح|امسح|حذف|تصفير|جديد|محادثه جديده|بدايه جديده|نسيت|reset|clear)$/i.test(normQ)) {
            aiConversations.delete(convKey);
            await currentConn.sendMessage(from, { react: { text: '🧹', key: mek.key } }).catch(() => {});
            await currentConn.sendMessage(from, {
                text: `🧹 *تم مسح ذاكرة محادثتك السابقة مع ${botName} AI بنجاح!*\nتقدر تبدأ موضوع جديد بأمر: *سؤال [سؤالك]* ✨`
            }, { quoted: mek });
            return true;
        }

        const ctxInfo = extractContextInfo(mek);
        const quotedText = extractQuotedText(ctxInfo);
        const imageObj = await extractImageForAi(mek, currentConn);

        // لو كتب سؤال أو ai لوحده بدون نص ولا صورة ولا ريبلاي
        if (!userQuestion && !imageObj && !quotedText) {
            await currentConn.sendMessage(from, { react: { text: '💡', key: mek.key } }).catch(() => {});
            const guide =
                `🤖 *[ ${botName} AI — المساعد الذكي الشامل ]* 🧠✨\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `اسألني عن أي حاجة (حتى أحدث أخبار ونتائج السنة الحالية)، ابعتلي صورة أقرأها وأحلها، أو اطلب مني أجيبلك صور أو أعملك صور بالـ AI!\n\n` +
                `🔹 *الاستخدام:*\n` +
                `• *سؤال [سؤالك]* أو *ai [سؤالك]*\n` +
                `  _مثال:_ *سؤال آخر أخبار الأهلي اليوم* | *سؤال حل 3x - 9 = 12*\n` +
                `• 🖼️ *جلب أو تصميم صور:*\n` +
                `  _للبحث عن صورة:_ *سؤال هات صورة ميسي 2026*\n` +
                `  _لصنع صورة بالـ AI:_ *سؤال اعمل صورة أسد في الفضاء* (أو ريبلاي على صورة مع *سؤال اعملها انمي*)\n` +
                `• 🔍 *تحليل وحل الصور:*\n` +
                `  ابعت صورة أو اعمل ريبلاي عليها واكتب *سؤال* أو *ai*!\n` +
                `• 💬 *تقدر تكمل الكلام كأنه شات AI عادي*، وللبدء من جديد: *سؤال جديد*`;
            await currentConn.sendMessage(from, { text: guide }, { quoted: mek });
            return true;
        }

        // فحص نية الصور (جلب صورة حقيقية / إنشاء صورة / تعديل صورة مرفقة)
        const imageIntent = detectAiImageIntent(userQuestion, Boolean(imageObj));
        if (imageIntent) {
            if (isExplicitAiImageRequest(imageIntent.query) || isExplicitAiImageRequest(userQuestion)) {
                await currentConn.sendMessage(from, { react: { text: '🚫', key: mek.key } }).catch(() => {});
                await currentConn.sendMessage(from, {
                    text: '🚫 عذراً! ممنوع البحث عن أو إنشاء أي صور مخلة بالآداب أو غير لائقة.'
                }, { quoted: mek });
                return true;
            }

            if (imageIntent.type === 'transform_image' && imageObj) {
                await delay(400);
                await currentConn.sendMessage(from, { react: { text: '🎨', key: mek.key } }).catch(() => {});

                const describePrompt =
                    `Describe this image in rich visual English details (subject, colors, pose, lighting), and apply this requested transformation: "${imageIntent.query}". Output ONLY one concise English image generation prompt (under 60 words), nothing else.`;
                const vis = await askVisionAI(imageObj, describePrompt, { botName });
                imageObj.buffer = null;

                const finalGenPrompt = vis?.answer || `${imageIntent.query}, artistic high detail`;
                const genRes = await generateAiImageSmart(finalGenPrompt);
                if (!genRes?.buffer) {
                    await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
                    await currentConn.sendMessage(from, { text: '❌ تعذر تعديل/إعادة رسم الصورة حالياً، جرب وصف التعديل أو جرب بعد لحظات.' }, { quoted: mek });
                    return true;
                }
                await currentConn.sendMessage(from, {
                    image: genRes.buffer,
                    caption: `🎨 *${botName} AI:* تم تنفيذ الصورة حسب طلبك « ${imageIntent.query} » ✨`
                }, { quoted: mek });
                await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                return true;
            }

            if (imageIntent.type === 'create_image') {
                await delay(400);
                await currentConn.sendMessage(from, { react: { text: '🎨', key: mek.key } }).catch(() => {});

                const genRes = await generateAiImageSmart(imageIntent.query);
                if (!genRes?.buffer) {
                    await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
                    await currentConn.sendMessage(from, { text: `❌ تعذر إنشاء صورة لـ « ${imageIntent.query} » حالياً، جرب وصف أوضح بعد لحظات.` }, { quoted: mek });
                    return true;
                }
                await currentConn.sendMessage(from, {
                    image: genRes.buffer,
                    caption: `🎨 *${botName} AI — تصميم بالذكاء الاصطناعي:*\n✨ « ${imageIntent.query} »`
                }, { quoted: mek });
                await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                return true;
            }

            if (imageIntent.type === 'fetch_image') {
                await delay(400);
                await currentConn.sendMessage(from, { react: { text: '🖼️', key: mek.key } }).catch(() => {});

                const [imgRes, optTextAns] = await Promise.all([
                    fetchRealWebImageSmart(imageIntent.query),
                    imageIntent.withAnswer
                        ? askTextAI(imageIntent.withAnswer, { history: getRecentHistory(convKey), botName, useWebSearch: true, rawQuestionForSearch: imageIntent.withAnswer })
                        : Promise.resolve('')
                ]);

                let finalImgBuf = imgRes?.buffer || null;
                let sourceNote = '';
                if (!finalImgBuf) {
                    const aiFallback = await generateAiImageSmart(imageIntent.query);
                    if (aiFallback?.buffer) {
                        finalImgBuf = aiFallback.buffer;
                        sourceNote = ' (تم توليدها بالـ AI لعدم توفر صورة ويب مباشرة)';
                    }
                }

                if (!finalImgBuf) {
                    await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
                    await currentConn.sendMessage(from, { text: `❌ لم أتمكن من جلب صورة لـ « ${imageIntent.query} » حالياً.` }, { quoted: mek });
                    return true;
                }

                const cleanCapAns = optTextAns ? formatAiResponseForWhatsApp(optTextAns).slice(0, 950) : '';
                const caption = cleanCapAns
                    ? `🖼️ *${imageIntent.query}*${sourceNote}\n━━━━━━━━━━━━━━━━━━━━\n${cleanCapAns}`
                    : `🖼️ *${botName} AI — نتيجة الصورة:* « ${imageIntent.query} »${sourceNote} ✨`;

                await currentConn.sendMessage(from, { image: finalImgBuf, caption }, { quoted: mek });
                await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                return true;
            }
        }

        await delay(450);
        await currentConn.sendMessage(from, { react: { text: '🧠', key: mek.key } }).catch(() => {});

        const history = getRecentHistory(convKey);
        let finalAnswer = '';
        let historyUserPrompt = userQuestion;

        if (imageObj) {
            const promptForImg = userQuestion || (quotedText ? `الرسالة المرفقة: ${quotedText}\nتعرّف على الصورة وجاوب وحل المطلوب بالعربية.` : '');
            const { answer, mode } = await askVisionAI(imageObj, promptForImg, { history, botName });
            imageObj.buffer = null;
            if (!answer) {
                await currentConn.sendMessage(from, { react: { text: '⚠️', key: mek.key } }).catch(() => {});
                await currentConn.sendMessage(from, {
                    text:
                        `⚠️ تعذر تحليل هذه الصورة بالرؤية الكاملة حالياً (الصورة لا تحتوي على نص واضح لاستخراجه، وحصة الرؤية المجانية المؤقتة على السيرفر وصلت للحد اللحظي).\n` +
                        `💡 _جرب بعد قليل، أو اكتب سؤالك نصياً بعد *سؤال* وهيشتغل فوراً بدون أي حد!_`
                }, { quoted: mek });
                return true;
            }
            finalAnswer = answer;
            historyUserPrompt = `[أرسل صورة] ${userQuestion || 'تحليل الصورة'} (${mode})`;
        } else {
            const combinedQuestion = quotedText
                ? (userQuestion
                    ? `النص المقتبس:\n"""\n${quotedText}\n"""\n\nسؤال المستخدم: ${userQuestion}`
                    : `الرسالة التالية مقتبسة من الشات:\n"""\n${quotedText}\n"""\n\nاشرحها أو جاوب عنها أو قدّم الحل المناسب بوضوح.`)
                : userQuestion;

            historyUserPrompt = combinedQuestion;
            const searchQuery = userQuestion || quotedText;
            const needWeb = shouldRunWebSearch(searchQuery);
            finalAnswer = await askTextAI(combinedQuestion, {
                history,
                botName,
                botCallName,
                useWebSearch: needWeb,
                rawQuestionForSearch: searchQuery,
                alwaysIncludeBotDocs: Boolean(meta.triggeredByBotName) || !currentConn?.isSubBot,
                targetLang: getBotLanguage(currentConn),
                isMainBot: !currentConn?.isSubBot
            });
        }

        if (!finalAnswer) {
            await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
            await currentConn.sendMessage(from, {
                text: `❌ حصل ضغط مؤقت في الاتصال بمحرك الذكاء الاصطناعي، جرب تبعت سؤالك تاني بعد ثوانٍ.`
            }, { quoted: mek });
            return true;
        }

        const formatted = formatAiResponseForWhatsApp(finalAnswer);

        // ⚡ إذا قرر الـ AI تنفيذ أمر فعلي في البوت عبر [[EXEC: ...]] -> نرجعه لـ handler.js لينفذه فوراً بصلاحيات المرسل
        const execMatch = formatted.match(/\[\[\s*EXEC\s*:\s*([^\]]+?)\s*\]\]/i);
        if (execMatch && execMatch[1] && !mek?._fromAiExec) {
            const cleanedExec = execMatch[1].trim().replace(/^[`*"']+|[`*"']+$/g, '').trim();
            if (cleanedExec) return { execCommand: cleanedExec };
        }

        appendToHistory(convKey, historyUserPrompt, formatted);

        const header = imageObj ? `🤖 *تحليل ${botName} AI للصورة:* 🖼️\n━━━━━━━━━━━━━━━━━━━━\n` : `🤖 *${botName} AI:* 🧠\n━━━━━━━━━━━━━━━━━━━━\n`;
        const fullReply = header + formatted;
        const parts = splitForWhatsApp(fullReply);

        for (let i = 0; i < parts.length; i++) {
            await currentConn.sendMessage(from, { text: parts[i] }, i === 0 ? { quoted: mek } : {});
        }
        await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
        return true;
    } catch (err) {
        console.error('⚠️ [AI Command Error]:', err?.message || err);
        return false;
    }
}

export default handleAiCommand;
