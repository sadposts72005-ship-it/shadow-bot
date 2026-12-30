import fs from 'fs';
import path from 'path'; // 🛑 استيراد ملفات الألعاب والـ Plugins المساعدة
import { fileURLToPath } from 'url';
import { downloadContentFromMessage } from '@whiskeysockets/baileys';
import gameTicTacToe from './plugins/game-ttt.js';
import gameGuess from './plugins/game-guess.js';
import gameSaraha from './plugins/game-saraha.js';
import gameFootball from './plugins/game-football.js';
import gameBakasa from './plugins/game-bakasa.js';
import gamePuzzle from './plugins/puzzle.js';
import gameMovies from './plugins/game-movies.js';
import { handleMarriageCommand } from './plugins/game-marriage.js';
import menuHandler, { getCommandExplanation } from './plugins/menu.js';
import fontsModule, { handleFontsCommand } from './plugins/fonts.js';
import translateModule, { handleTranslateCommand, checkTranslateSession } from './plugins/translate.js';
import downloaderModule, { handleConvertCommand, checkConvertSession } from './plugins/downloader.js';
import datelsHandler, { extractMessageBody, extractTarget } from './plugins/datels.js';
import { checkPendingSoundStickerAudio } from './plugins/sticker.js';
import { recordMessageForAntiDelete, handleMediaToolsCommands } from './plugins/media-tools.js';
import { handleShadowGamesCommands } from './plugins/shadow-games.js';
import { handleShadowEconomyCommands } from './plugins/shadow-economy.js';
import { handleShadowMediaCommands } from './plugins/shadow-media.js';
import { handleShadowToolsCommands, checkAfkMentionsAndReturn } from './plugins/shadow-tools.js';
import { handleMatchesCommand } from './plugins/matches.js';
import { handleAiAutoReplyCommands, maybeHandlePrivateAiAutoReply } from './plugins/auto-reply-ai.js';
import { getBotLanguage, setBotLanguage, resolveLanguageInput, translateIncomingForeignCommand } from './core/lang.js';
import { handleAiCommand } from './plugins/ai.js';
import { decryptIncomingPollVote, getConnBotIdKey } from './core/polls.js';
import { dispatchBalancedSubBotPairing, dispatchClusterGroupBroadcast } from './core/bridge_worker.js';
import { 
    requestSubBotPairing, 
    stopSubBot, 
    startSubBotRemote, 
    deleteSubBotRemote, 
    clearAllSubBots,
    getSubBotsReport,
    cleanPhoneNumber,
    loadSubBotsRegistry,
    saveSubBotsRegistry,
    loadSavedBotProfiles,
    saveSavedBotProfile,
    removeSavedBotProfile,
    updateSubBotName,
    updateSubBotCallName,
    updateSubBotPersonality,
    updateSubBotGender,
    updateSubBotHajj,
    updateSubBotMainOwner,
    formatGenderText,
    activeSubBots,
    subBotSentMsgIds,
    broadcastUpdateToSubBots,
    getWorkingSubBotsCount
} from './core/subbot.js';
import { 
    startTelegramBot, 
    stopTelegramBot, 
    getTelegramStatus, 
    verifyTelegramToken 
} from './core/telegram.js';

// 💤 خريطة حفظ حالة وتوقيت النوم المعزولة لكل بوت (سواء الأساسي أو الفرعي)
const botSleepMap = new Map();

// 📸 تم إلغاء كاش وأمر كشف نهائياً لتقليل استهلاك الذاكرة وحماية موارد البوت ⚡

// 👥 كاش بيانات ومشاركي المجموعات (مضغوط لحماية رام 256 MB مع حتى 9 بوتات)
const groupMetaCache = new Map();
const GROUP_META_CACHE_TTL = 120000; // دقيقتين
const GROUP_META_CACHE_MAX = 20;
global.__shadowClearGroupMetaCache = () => {
    try { groupMetaCache.clear(); } catch (_) {}
};
async function getCachedGroupMetadata(conn, gid) {
    if (!conn || !gid || !gid.endsWith('@g.us')) return null;
    const now = Date.now();
    const cached = groupMetaCache.get(gid);
    if (cached && (now - cached.timestamp < GROUP_META_CACHE_TTL) && cached.data?.participants?.length > 0) {
        return cached.data;
    }
    try {
        const metaPromise = conn.groupMetadata(gid);
        const timeoutPromise = new Promise(resolve => setTimeout(() => resolve(null), 6000));
        const data = await Promise.race([metaPromise, timeoutPromise]);
        if (data && Array.isArray(data.participants) && data.participants.length > 0) {
            if (groupMetaCache.size >= GROUP_META_CACHE_MAX) {
                for (const [k, v] of groupMetaCache.entries()) {
                    if ((now - (v?.timestamp || 0)) >= GROUP_META_CACHE_TTL) groupMetaCache.delete(k);
                }
                while (groupMetaCache.size >= GROUP_META_CACHE_MAX) {
                    groupMetaCache.delete(groupMetaCache.keys().next().value);
                }
            }
            groupMetaCache.set(gid, { data, timestamp: now });
            return data;
        }
    } catch (_) {}
    return cached?.data || null;
}
const botWakeTimeMap = new Map();
// مصفوفة الشتائم المترجمة مسبقاً لمرة واحدة عند التشغيل (توفير ضخم للـ CPU على سيرفرات Wispbyte و Bot-Hosting)
const _collapseCurseText = (str) => String(str || '')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/(.)\1{2,}/g, '$1');
const _normCurse = (str) => _collapseCurseText(str).trim().toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
const PRECOMPILED_EXPLICIT_CURSES = [
    'كسمك', 'كسم', 'كس امك', 'كس اختك', 'كسختك', 'كسامك', 'كسمكم', 'كسمكوا', 'كسمينك', 'كسمين امك', 'كسمين', 'كسك', 'كس ام',
    'خول', 'خوله', 'خولات', 'معرص', 'معرصه', 'معرصين', 'عرص', 'عرصه', 'عرصات',
    'متناك', 'متناكه', 'متناكين', 'منيوك', 'منيوكه', 'منيكه', 'منيك', 'تتناك', 'يتناك',
    'شرموط', 'شرموطه', 'شرمطه', 'شراميط', 'قحبه', 'قحاب', 'لبوه', 'مومس', 'عاهره', 'داعر',
    'بضان', 'مبضون', 'بضنتني', 'مبضن',
    'زاني', 'زانيه', 'انيك', 'انيكك', 'نيكو', 'نيك', 'ناكك', 'اركبك', 'تتفشخ', 'افشخك', 'فشخك',
    'طيزك', 'طيز', 'زبك', 'زبي', 'زبرك', 'زبر', 'خرا', 'خرايا', 'خريان', 'كول خرا', 'كل خرا',
    'ابن الكلب', 'ابن الوسخه', 'ابن المتناكه', 'ابن الشرموطه', 'ابن القحبه', 'ابن الزانيه', 'ابن الخول', 'ابن العرص', 'ابن اللبوه', 'ابن الحرام', 'ابن ستين', 'ابن الجزم', 'ابن الجزمه', 'ابن العرصه', 'ولاد الوسخه', 'ولاد الكلب', 'ولاد المتناكه',
    'يلعن امك', 'يلعن ابوك', 'يلعن ميتينك', 'يلعن دينك', 'يلعن شكلك', 'يلعن سلسفيلك', 'انعل امك', 'انعل ابوك', 'لعنه الله عليك', 'ملعون',
    'وسخ', 'وسخه', 'قذر', 'قذره', 'زباله', 'حقير', 'حقيره', 'سافل', 'سافله', 'منحط', 'واطي', 'واطيه', 'خسيس', 'ندل', 'مهزء', 'مهزق', 'مخنث', 'ديوث', 'قواد', 'جحش', 'تيس', 'خروف', 'كلب', 'كلبه', 'حيوان', 'حيوانه', 'حمار', 'حماره', 'بهيمه', 'غبي', 'غبيه', 'اهبل', 'هبله', 'عبيط', 'عبيطه', 'متخلف', 'متخلفه', 'معتوه', 'تافه', 'مقرف', 'جزمه', 'نعل', 'طز فيك', 'انقلع', 'غور في داهيه', 'اخرس يلا', 'تفو عليك', 'تف عليك'
];
const PRECOMPILED_CURSE_SET = new Set();
for (const w of PRECOMPILED_EXPLICIT_CURSES) {
    const cw = _normCurse(w);
    PRECOMPILED_CURSE_SET.add(cw);
    PRECOMPILED_CURSE_SET.add(`يا ${cw}`);
    PRECOMPILED_CURSE_SET.add(`ال${cw}`);
    PRECOMPILED_CURSE_SET.add(`يا ال${cw}`);
}
const PRECOMPILED_CURSE_REGEX = new RegExp(
    `(?:^|[\\s.,!?،؛:\\-_"'()/\\\\])(?:و|ف|ب)?(?:يا\\s+)?(?:ال)?(?:${PRECOMPILED_EXPLICIT_CURSES.map(w => _normCurse(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|')})(?=$|[\\s.,!?،؛:\\-_"'()/\\\\])`,
    'i'
);

// 🤫 خريطة كتم الصوت المعزولة (اسكت / اتكلم) لكل بوت
const botMuteMap = new Map();

// 💾 ملف حفظ واسترجاع حالات التحكم (نام / اصحي / اسكت / اتكلم) عبر التحديثات والريستارت
const CONTROLS_FILE = path.join(process.cwd(), 'runtime_controls.json');
const CONTROLS_BACKUP = path.join(process.cwd(), 'session_data', 'runtime_controls_backup.json');

function loadRuntimeControls() {
    try {
        let raw = null;
        if (fs.existsSync(CONTROLS_FILE)) {
            raw = fs.readFileSync(CONTROLS_FILE, 'utf8');
        } else if (fs.existsSync(CONTROLS_BACKUP)) {
            raw = fs.readFileSync(CONTROLS_BACKUP, 'utf8');
        }
        if (raw) {
            const data = JSON.parse(raw);
            if (data.botSleep && typeof data.botSleep === 'object') {
                for (const [k, v] of Object.entries(data.botSleep)) {
                    if (v) botSleepMap.set(k, true);
                }
            }
            if (data.botMute && typeof data.botMute === 'object') {
                for (const [k, v] of Object.entries(data.botMute)) {
                    if (v) botMuteMap.set(k, typeof v === 'string' ? v : 'all');
                }
            }
            if (data.botWakeTime && typeof data.botWakeTime === 'object') {
                for (const [k, v] of Object.entries(data.botWakeTime)) {
                    if (typeof v === 'number') botWakeTimeMap.set(k, v);
                }
            }
        }
    } catch (err) {
        console.error('⚠️ خطأ في قراءة ملف runtime_controls.json:', err?.message || err);
    }
}

function saveRuntimeControls() {
    try {
        const sleepObj = {};
        for (const [k, v] of botSleepMap.entries()) {
            if (v) sleepObj[k] = true;
        }
        const muteObj = {};
        for (const [k, v] of botMuteMap.entries()) {
            if (v) muteObj[k] = typeof v === 'string' ? v : 'all';
        }
        const wakeObj = {};
        for (const [k, v] of botWakeTimeMap.entries()) {
            if (typeof v === 'number') wakeObj[k] = v;
        }

        const data = {
            botSleep: sleepObj,
            botMute: muteObj,
            botWakeTime: wakeObj,
            lastUpdated: new Date().toISOString()
        };
        const jsonStr = JSON.stringify(data, null, 2);
        fs.writeFileSync(CONTROLS_FILE, jsonStr, 'utf8');
        try {
            const dir = path.dirname(CONTROLS_BACKUP);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(CONTROLS_BACKUP, jsonStr, 'utf8');
        } catch (_) {}
    } catch (err) {
        console.error('⚠️ خطأ في حفظ ملف runtime_controls.json:', err?.message || err);
    }
}

function setRoomSleep(roomKey) {
    botSleepMap.set(roomKey, true);
    saveRuntimeControls();
}

function setRoomMute(roomKey, mode = 'all') {
    botMuteMap.set(roomKey, mode || 'all');
    botSleepMap.delete(roomKey);
    saveRuntimeControls();
}

function clearRoomState(roomKey) {
    botSleepMap.delete(roomKey);
    botMuteMap.delete(roomKey);
    botWakeTimeMap.set(roomKey, Math.floor(Date.now() / 1000));
    saveRuntimeControls();
}

// استرجاع حالات النوم والكتم فوراً عند تشغيل أو تحديث البوت
loadRuntimeControls();

function extractContextInfo(mek) {
    if (!mek?.message) return null;
    let msg = mek.message;
    let depth = 0;
    while (msg && depth < 10) {
        depth++;
        if (msg.ephemeralMessage?.message) msg = msg.ephemeralMessage.message;
        else if (msg.viewOnceMessage?.message) msg = msg.viewOnceMessage.message;
        else if (msg.viewOnceMessageV2?.message) msg = msg.viewOnceMessageV2.message;
        else if (msg.viewOnceMessageV2Extension?.message) msg = msg.viewOnceMessageV2Extension.message;
        else if (msg.documentWithCaptionMessage?.message) msg = msg.documentWithCaptionMessage.message;
        else break;
    }
    if (!msg) return null;

    return msg.extendedTextMessage?.contextInfo ||
           msg.imageMessage?.contextInfo ||
           msg.videoMessage?.contextInfo ||
           msg.stickerMessage?.contextInfo ||
           msg.documentMessage?.contextInfo ||
           msg.audioMessage?.contextInfo ||
           msg.contactMessage?.contextInfo ||
           null;
}

function getContextInfo(msg) {
    if (!msg || typeof msg !== 'object') return null;
    if (msg.contextInfo) return msg.contextInfo;
    for (const k of Object.keys(msg)) {
        if (msg[k]?.contextInfo) return msg[k].contextInfo;
    }
    return null;
}

function isStatusOrStatusMention(mek, mObj) {
    if (!mek) return false;
    let raw = mek.message || {};
    if (raw.ephemeralMessage) raw = raw.ephemeralMessage.message || raw;
    if (raw.viewOnceMessageV2) raw = raw.viewOnceMessageV2.message || raw;
    if (raw.viewOnceMessage) raw = raw.viewOnceMessage.message || raw;

    let target = mObj || raw;
    if (target?.ephemeralMessage) target = target.ephemeralMessage.message || target;
    if (target?.viewOnceMessageV2) target = target.viewOnceMessageV2.message || target;
    if (target?.viewOnceMessage) target = target.viewOnceMessage.message || target;

    const directTypes = [
        'groupStatusMentionMessage',
        'statusMentionMessage',
        'groupStatusMessage',
        'groupStatusMessageV2',
        'statusNotificationMessage',
        'statusQuotedMessage'
    ];
    for (const t of directTypes) {
        if (raw?.[t] || target?.[t]) return true;
    }

    const checkCtx = (ctx) => {
        if (!ctx) return false;
        if (ctx.remoteJid === 'status@broadcast' || ctx.participant === 'status@broadcast') return true;
        if (ctx.statusAudienceMetadata || ctx.statusMentions || ctx.statusMentionSources) return true;
        if (Array.isArray(ctx.statusMentions) && ctx.statusMentions.length > 0) return true;
        if (ctx.isForwarded && ctx.remoteJid === 'status@broadcast') return true;
        return false;
    };

    if (checkCtx(getContextInfo(raw)) || checkCtx(getContextInfo(target))) return true;

    for (const key of Object.keys(target || {})) {
        if (target[key]?.contextInfo && checkCtx(target[key].contextInfo)) return true;
    }

    if (mek.key?.remoteJid === 'status@broadcast') return true;
    if (mek.broadcast && (raw?.protocolMessage?.type === 'STATUS_MENTION' || raw?.protocolMessage?.type === 25)) return true;

    return false;
}

const ONE_HOUR_MS = 1 * 60 * 60 * 1000;

function syncSubBotDmAutoReply(currentConn, subBotConfig, myNumber, replyTextOrNull) {
    if (!currentConn?.isSubBot || !subBotConfig) return;
    if (replyTextOrNull === null) {
        delete subBotConfig.dmAutoReply;
    } else {
        subBotConfig.dmAutoReply = replyTextOrNull;
    }
    const subPhone = cleanPhoneNumber(subBotConfig.phone || currentConn.subBotPhone || myNumber);
    if (!subPhone) return;
    const sessionDir = path.join(process.cwd(), 'sessions', 'sub_bots', subPhone);
    if (fs.existsSync(sessionDir)) {
        try { fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify(subBotConfig, null, 2), 'utf8'); } catch (_) {}
    }
    const reg = loadSubBotsRegistry();
    if (reg[subPhone]) {
        if (replyTextOrNull === null) delete reg[subPhone].dmAutoReply;
        else reg[subPhone].dmAutoReply = replyTextOrNull;
        saveSubBotsRegistry(reg);
    }
    if (typeof global.onSubBotConfigUpdatedForBridge === 'function') {
        try { global.onSubBotConfigUpdatedForBridge(subPhone, subBotConfig); } catch (_) {}
    }
}

async function handleEarlyDmAutoReplyIfNeeded(mek, currentConn, from, sender, cleanSender) {
    if (!from || from.endsWith('@g.us') || mek.key?.fromMe) return;
    if (!from.endsWith('@s.whatsapp.net') && !from.endsWith('@lid')) return;
    const preLocalDB = loadLocalDB();
    if (isUserBanned(sender, preLocalDB, currentConn)) return;
    const preNum = currentConn.user?.id?.split(':')[0]?.replace(/[^0-9]/g, '') || '';
    let preSubCfg = currentConn.subBotConfig || null;
    if (!preSubCfg && (currentConn.isSubBot || currentConn.subBotPhone || preNum)) {
        const preReg = loadSubBotsRegistry();
        preSubCfg = preReg[currentConn.subBotPhone || preNum] || null;
    }
    const preBotKey = (currentConn.isSubBot || preSubCfg)
        ? (cleanPhoneNumber(preSubCfg?.phone || currentConn.subBotPhone || preNum) || 'sub')
        : 'main_bot';
    const preRoomKey = `${preBotKey}_${from}`;
    const isMutedOrSleep = Boolean(botSleepMap.get(preRoomKey) || botMuteMap.get(preRoomKey));
    const earlyAiHandled = await maybeHandlePrivateAiAutoReply({
        mek,
        currentConn,
        from,
        sender,
        rawBody: '',
        localDB: preLocalDB,
        subBotConfig: preSubCfg,
        botName: preSubCfg?.name || 'شادو بوت',
        isBotOwner: false,
        isAbsoluteOwner: false,
        isSleepingOrMuted: isMutedOrSleep
    });
    if (earlyAiHandled) return;
    await trySendDmAutoReply({
        mek,
        currentConn,
        from,
        cleanSender,
        localDB: preLocalDB,
        botIdKey: preBotKey,
        roomKey: preRoomKey,
        subBotConfig: preSubCfg
    });
}

async function trySendDmAutoReply({ mek, currentConn, from, cleanSender, localDB, botIdKey, roomKey, subBotConfig }) {
    if (!from || from.endsWith('@g.us') || from === 'status@broadcast' || from.endsWith('@newsletter')) return;
    if (!from.endsWith('@s.whatsapp.net') && !from.endsWith('@lid')) return;
    if (mek.key?.fromMe) return;
    if (!mek.message) return;

    const msgKeys = Object.keys(mek.message);
    if (msgKeys.length === 0) return;
    const ignoredTypes = new Set(['protocolMessage', 'senderKeyDistributionMessage', 'reactionMessage', 'messageContextInfo']);
    if (msgKeys.every(k => ignoredTypes.has(k))) return;

    if (botSleepMap.get(roomKey) || botMuteMap.get(roomKey)) return;

    const savedReply =
        localDB?.dmAutoReplies?.[botIdKey]?.text ||
        subBotConfig?.dmAutoReply ||
        '';
    if (!savedReply || !String(savedReply).trim()) return;

    const altPhone = mek.key?.remoteJidAlt ? cleanPhoneNumber(getCleanNumber(mek.key.remoteJidAlt)) : '';
    const mappedPhone = cleanPhoneNumber(localDB?.lidMap?.[cleanSender]) || '';
    const dmSenderKey = altPhone || mappedPhone || cleanPhoneNumber(cleanSender) || cleanSender || getCleanNumber(from);
    if (!dmSenderKey) return;

    if (!localDB.dmAutoReplySent) localDB.dmAutoReplySent = {};
    if (!localDB.dmAutoReplySent[botIdKey]) localDB.dmAutoReplySent[botIdKey] = {};

    const nowMs = Date.now();
    const lastSent = Number(localDB.dmAutoReplySent[botIdKey][dmSenderKey] || 0);
    if (lastSent > 0 && (nowMs - lastSent) < ONE_HOUR_MS) {
        return;
    }

    localDB.dmAutoReplySent[botIdKey][dmSenderKey] = nowMs;
    for (const [k, ts] of Object.entries(localDB.dmAutoReplySent[botIdKey])) {
        if (typeof ts !== 'number' || (nowMs - ts) > (24 * 60 * 60 * 1000)) {
            delete localDB.dmAutoReplySent[botIdKey][k];
        }
    }
    saveLocalDB(localDB);

    try {
        await currentConn.sendMessage(from, { text: String(savedReply) }, { quoted: mek });
    } catch (_) {
        localDB.dmAutoReplySent[botIdKey][dmSenderKey] = lastSent;
        saveLocalDB(localDB);
    }
}

function addRevealAccessAliases(set, idVal, localDB) {
    if (!idVal) return;
    const raw = getCleanNumber(idVal);
    if (!raw) return;
    set.add(raw);
    const pn = cleanPhoneNumber(raw);
    if (pn) set.add(pn);
    if (localDB?.lidMap?.[raw]) {
        const m = String(localDB.lidMap[raw]).replace(/[^0-9]/g, '');
        if (m) {
            set.add(m);
            const mpn = cleanPhoneNumber(m);
            if (mpn) set.add(mpn);
        }
    }
    if (pn && localDB?.lidMap?.[pn]) {
        const ml = String(localDB.lidMap[pn]).replace(/[^0-9]/g, '');
        if (ml) set.add(ml);
    }
}

function findRevealAccessEntry(localDB, candidateValues = []) {
    const accessMap = localDB?.revealNumberAccess;
    if (!accessMap || typeof accessMap !== 'object') return null;
    const candidates = new Set();
    for (const val of candidateValues) {
        addRevealAccessAliases(candidates, val, localDB);
    }
    for (const [k, entry] of Object.entries(accessMap)) {
        if (!entry || typeof entry !== 'object') continue;
        if (candidates.has(k)) return { key: k, entry };
        if (Array.isArray(entry.aliases) && entry.aliases.some(a => candidates.has(String(a)))) {
            return { key: k, entry };
        }
    }
    return null;
}

function recordLidPnPairInLocalDB(localDB, rawPn, rawLid, persist = true) {
    const pnClean = cleanPhoneNumber(getCleanNumber(rawPn));
    const lidClean = getCleanNumber(rawLid);
    if (!pnClean || !lidClean || pnClean === lidClean) return false;
    if (pnClean.length < 10 || pnClean.length > 13) return false;
    if (!localDB.lidMap) localDB.lidMap = {};
    if (localDB.lidMap[pnClean] !== lidClean || localDB.lidMap[lidClean] !== pnClean) {
        localDB.lidMap[pnClean] = lidClean;
        localDB.lidMap[lidClean] = pnClean;
        if (persist) saveLocalDB(localDB);
        return true;
    }
    return false;
}

function harvestParticipantsToLidMap(participants, localDB) {
    if (!Array.isArray(participants) || !localDB) return false;
    let mapUpdated = false;
    for (const p of participants) {
        if (!p || typeof p !== 'object') continue;
        const pLid = getCleanNumber(p.lid) || (String(p.id || '').endsWith('@lid') ? getCleanNumber(p.id) : '');
        const pPn = cleanPhoneNumber(getCleanNumber(p.phoneNumber)) ||
                    cleanPhoneNumber(getCleanNumber(p.jid)) ||
                    (String(p.id || '').endsWith('@s.whatsapp.net') ? cleanPhoneNumber(getCleanNumber(p.id)) : '');
        if (pPn && pLid && recordLidPnPairInLocalDB(localDB, pPn, pLid, false)) {
            mapUpdated = true;
        }
    }
    return mapUpdated;
}

function ensureLidHarvesterListeners(sock) {
    if (!sock || !sock.ev || sock._lidHarvesterAttached) return;
    sock._lidHarvesterAttached = true;

    const persistPairs = (pairs) => {
        try {
            if (!Array.isArray(pairs) || pairs.length === 0) return;
            const db = loadLocalDB();
            let changed = false;
            for (const { pn, lid } of pairs) {
                if (recordLidPnPairInLocalDB(db, pn, lid, false)) changed = true;
            }
            if (changed) saveLocalDB(db);
        } catch (_) {}
    };

    try {
        sock.ev.on('lid-mapping.update', ({ lid, pn } = {}) => {
            if (lid && pn) persistPairs([{ lid, pn }]);
        });

        const handleContacts = (contacts) => {
            if (!Array.isArray(contacts)) return;
            const pairs = [];
            for (const c of contacts) {
                if (!c || typeof c !== 'object') continue;
                const lid = c.lid || (String(c.id || '').endsWith('@lid') ? c.id : '');
                const pn = c.phoneNumber || (String(c.id || '').endsWith('@s.whatsapp.net') ? c.id : '');
                if (lid && pn) pairs.push({ lid, pn });
            }
            if (pairs.length > 0) persistPairs(pairs);
        };
        sock.ev.on('contacts.upsert', handleContacts);
        sock.ev.on('contacts.update', handleContacts);

        const handleGroups = (groups) => {
            if (!Array.isArray(groups)) return;
            const db = loadLocalDB();
            let changed = false;
            for (const g of groups) {
                if (harvestParticipantsToLidMap(g?.participants, db)) changed = true;
            }
            if (changed) saveLocalDB(db);
        };
        sock.ev.on('groups.upsert', handleGroups);
        sock.ev.on('groups.update', handleGroups);

        sock.ev.on('group-participants.update', (upd) => {
            if (!Array.isArray(upd?.participants)) return;
            const db = loadLocalDB();
            if (harvestParticipantsToLidMap(upd.participants, db)) saveLocalDB(db);
        });
    } catch (_) {}
}

async function resolveTargetPhoneDetails(targetJid, mek, currentConn, from, localDB) {
    const targetRaw = String(targetJid || '').trim();
    const targetClean = getCleanNumber(targetRaw);
    if (!targetClean && !targetRaw) return { phone: '', lid: '' };

    let resolvedPhone = '';
    let resolvedLid = targetRaw.endsWith('@lid') ? targetClean : '';

    const acceptPhoneCandidate = (val) => {
        if (!val) return '';
        const s = String(val);
        const c = cleanPhoneNumber(getCleanNumber(s));
        if (c && c.length >= 10 && c.length <= 13) return c;
        return '';
    };

    const getActiveSockets = () => {
        const sockList = [];
        const addSock = (s) => {
            if (s && !sockList.includes(s)) sockList.push(s);
        };
        addSock(currentConn);
        addSock(global.conn);
        if (activeSubBots && typeof activeSubBots.values === 'function') {
            for (const item of activeSubBots.values()) {
                addSock(item?.sock);
            }
        }
        return sockList;
    };

    const scanParticipantsForTarget = (participants) => {
        if (!Array.isArray(participants)) return;
        let mapUpdated = false;
        if (!localDB.lidMap) localDB.lidMap = {};
        for (const p of participants) {
            if (!p || typeof p !== 'object') continue;
            const idClean = getCleanNumber(p.id);
            const lidClean = getCleanNumber(p.lid) || (String(p.id || '').endsWith('@lid') ? idClean : '');
            const pnClean = acceptPhoneCandidate(p.phoneNumber) ||
                            acceptPhoneCandidate(p.jid) ||
                            (String(p.id || '').endsWith('@s.whatsapp.net') ? acceptPhoneCandidate(p.id) : '');
            if (pnClean && lidClean && recordLidPnPairInLocalDB(localDB, pnClean, lidClean, false)) {
                mapUpdated = true;
            }
            const matchesParticipant =
                (idClean && idClean === targetClean) ||
                (lidClean && lidClean === targetClean) ||
                (pnClean && pnClean === targetClean);
            if (matchesParticipant) {
                if (pnClean && !resolvedPhone) resolvedPhone = pnClean;
                if (lidClean && !resolvedLid) resolvedLid = lidClean;
            }
        }
        if (mapUpdated) saveLocalDB(localDB);
    };

    // 1. إذا كان المعرف رقم هاتف صريح (@s.whatsapp.net / @c.us / @hosted)
    if (targetRaw.endsWith('@s.whatsapp.net') || targetRaw.endsWith('@c.us') || targetRaw.endsWith('@hosted')) {
        resolvedPhone = acceptPhoneCandidate(targetRaw);
    }

    // 2. فحص الحقول البديلة في الرسالة والرد (participantAlt / remoteJidAlt / participantPn)
    if (!resolvedPhone) {
        const ctxInfo = extractContextInfo(mek);
        const altCandidates = [
            mek?.key?.participantAlt,
            (!from.endsWith('@g.us') ? mek?.key?.remoteJidAlt : null),
            ctxInfo?.participantAlt,
            ctxInfo?.participantPn,
            ctxInfo?.senderPn
        ];
        for (const alt of altCandidates) {
            if (alt && String(alt).includes('s.whatsapp.net')) {
                const quotedOrSenderClean = getCleanNumber(ctxInfo?.participant || mek?.key?.participant || from);
                if (!targetClean || !quotedOrSenderClean || targetClean === quotedOrSenderClean) {
                    const p = acceptPhoneCandidate(alt);
                    if (p) { resolvedPhone = p; break; }
                }
            }
        }
    }

    // 3. فحص الخريطة المحلية (lidMap) وكاش المجموعات (groupMetaCache) فوراً
    if (!resolvedPhone && localDB?.lidMap && targetClean) {
        const mapped = localDB.lidMap[targetClean];
        if (mapped) {
            const p = cleanPhoneNumber(String(mapped));
            if (p && p.length >= 10 && p.length <= 13 && p !== targetClean) {
                resolvedPhone = p;
            }
        }
    }
    if (!resolvedPhone && targetClean) {
        for (const cachedEntry of groupMetaCache.values()) {
            if (cachedEntry?.data?.participants) {
                scanParticipantsForTarget(cachedEntry.data.participants);
                if (resolvedPhone) break;
            }
        }
    }

    // 4. فحص مخزن Baileys Signal Repository (getPNForLID) عبر البوت الحالي وجميع البوتات النشطة
    const sockList = getActiveSockets();
    if (!resolvedPhone && targetClean) {
        const lidJidQuery = targetRaw.includes('@lid') ? targetRaw : `${targetClean}@lid`;
        for (const s of sockList) {
            try {
                const lidStore = s?.signalRepository?.lidMapping;
                if (lidStore && typeof lidStore.getPNForLID === 'function') {
                    const pn = await lidStore.getPNForLID(lidJidQuery);
                    if (pn) {
                        const p = acceptPhoneCandidate(pn);
                        if (p) {
                            resolvedPhone = p;
                            if (!resolvedLid) resolvedLid = targetClean;
                            break;
                        }
                    }
                }
            } catch (_) {}
        }
    }

    // 5. فحص ملفات lid-mapping-*.json (العكسية والأمامية) على القرص عبر جلسة البوت الأساسي والبوتات الفرعية
    if (!resolvedPhone && targetClean) {
        const reverseFileName = `lid-mapping-${targetClean}_reverse.json`;
        const dirsToCheck = [path.join(process.cwd(), 'session_data')];
        const subsRoot = path.join(process.cwd(), 'sessions', 'sub_bots');
        try {
            if (fs.existsSync(subsRoot)) {
                for (const d of fs.readdirSync(subsRoot)) {
                    dirsToCheck.push(path.join(subsRoot, d));
                }
            }
        } catch (_) {}
        for (const dir of dirsToCheck) {
            try {
                const fPath = path.join(dir, reverseFileName);
                if (fs.existsSync(fPath)) {
                    const rawVal = JSON.parse(fs.readFileSync(fPath, 'utf8'));
                    const p = cleanPhoneNumber(String(rawVal || '').replace(/[^0-9]/g, ''));
                    if (p && p.length >= 10 && p.length <= 13) {
                        resolvedPhone = p;
                        if (!resolvedLid) resolvedLid = targetClean;
                        break;
                    }
                }
            } catch (_) {}
        }
        // فحص الملفات الأمامية lid-mapping-<pn>.json في حال غياب ملف _reverse
        if (!resolvedPhone) {
            for (const dir of dirsToCheck) {
                try {
                    if (!fs.existsSync(dir)) continue;
                    const files = fs.readdirSync(dir);
                    for (const fname of files) {
                        if (!fname.startsWith('lid-mapping-') || fname.endsWith('_reverse.json') || !fname.endsWith('.json')) continue;
                        const pnPart = fname.slice('lid-mapping-'.length, -'.json'.length).replace(/[^0-9]/g, '');
                        if (pnPart.length < 10 || pnPart.length > 13) continue;
                        const rawLid = JSON.parse(fs.readFileSync(path.join(dir, fname), 'utf8'));
                        const lidPart = String(rawLid || '').replace(/[^0-9]/g, '');
                        if (lidPart === targetClean) {
                            const p = cleanPhoneNumber(pnPart);
                            if (p && p.length >= 10 && p.length <= 13) {
                                resolvedPhone = p;
                                if (!resolvedLid) resolvedLid = targetClean;
                                break;
                            }
                        }
                    }
                    if (resolvedPhone) break;
                } catch (_) {}
            }
        }
    }

    // 6. فحص سجل البوتات الفرعية (لو العضو مسجل كمالك بوت فرعي)
    if (!resolvedPhone && targetClean) {
        try {
            const reg = loadSubBotsRegistry();
            for (const [phone, cfg] of Object.entries(reg)) {
                if (cfg?.adminLid === targetClean || cfg?.adminNumbers?.includes(targetClean)) {
                    const p = cleanPhoneNumber(cfg.adminPhone || phone);
                    if (p && p.length >= 10 && p.length <= 13) {
                        resolvedPhone = p;
                        if (!resolvedLid) resolvedLid = targetClean;
                        break;
                    }
                }
            }
        } catch (_) {}
    }

    // 7. فحص بيانات المجموعة الحية (groupMetadata) بالتوازي عبر البوت الحالي والأساسي وجميع البوتات الفرعية النشطة
    if (!resolvedPhone && from && from.endsWith('@g.us')) {
        const metaConns = sockList.filter(c => typeof c?.groupMetadata === 'function');
        const metas = await Promise.all(
            metaConns.map(cSock => Promise.race([
                cSock.groupMetadata(from).catch(() => null),
                new Promise(resolve => setTimeout(() => resolve(null), 3500))
            ]))
        );
        for (const meta of metas) {
            if (meta?.participants) scanParticipantsForTarget(meta.participants);
            if (resolvedPhone) break;
        }
    }

    // 8. البحث في كل المجموعات المشتركة الأخرى وملف البزنس بالتوازي كمحاولة إضافية لو لم يظهر في الجروب الحالي
    if (!resolvedPhone && targetClean) {
        const lidJidQuery = targetRaw.includes('@lid') ? targetRaw : `${targetClean}@lid`;
        const fetchConns = [currentConn, global.conn].filter((s, idx, arr) => s && arr.indexOf(s) === idx);

        const extraResults = await Promise.all([
            ...fetchConns
                .filter(s => typeof s.groupFetchAllParticipating === 'function')
                .map(fSock => Promise.race([
                    fSock.groupFetchAllParticipating().then(res => ({ kind: 'groups', res })).catch(() => null),
                    new Promise(resolve => setTimeout(() => resolve(null), 3500))
                ])),
            ...fetchConns
                .filter(s => typeof s.getBusinessProfile === 'function')
                .map(bSock => Promise.race([
                    bSock.getBusinessProfile(lidJidQuery).then(res => ({ kind: 'biz', res })).catch(() => null),
                    new Promise(resolve => setTimeout(() => resolve(null), 2500))
                ]))
        ]);

        for (const item of extraResults) {
            if (!item) continue;
            if (item.kind === 'groups' && item.res && typeof item.res === 'object') {
                for (const g of Object.values(item.res)) {
                    if (g?.participants) scanParticipantsForTarget(g.participants);
                    if (resolvedPhone) break;
                }
            } else if (!resolvedPhone && item.kind === 'biz' && item.res?.wid && String(item.res.wid).includes('s.whatsapp.net')) {
                const p = acceptPhoneCandidate(item.res.wid);
                if (p) {
                    resolvedPhone = p;
                    if (!resolvedLid) resolvedLid = targetClean;
                }
            }
            if (resolvedPhone) break;
        }
    }

    // لو لقينا الرقم ولم نجد الـ LID، نحاول استكماله من lidMap أو signalRepository
    if (resolvedPhone && !resolvedLid) {
        if (localDB?.lidMap?.[resolvedPhone]) {
            resolvedLid = String(localDB.lidMap[resolvedPhone]).replace(/[^0-9]/g, '');
        } else if (currentConn?.signalRepository?.lidMapping?.getLIDForPN) {
            try {
                const fetchedLid = await currentConn.signalRepository.lidMapping.getLIDForPN(`${resolvedPhone}@s.whatsapp.net`);
                if (fetchedLid) resolvedLid = getCleanNumber(fetchedLid);
            } catch (_) {}
        }
    }

    if (resolvedPhone && resolvedLid && resolvedPhone !== resolvedLid) {
        recordLidPnPairInLocalDB(localDB, resolvedPhone, resolvedLid, true);
    }

    return { phone: resolvedPhone, lid: resolvedLid };
}

function parseControlAction(text, myNames = [], otherNames = []) {
    if (!text || typeof text !== 'string') return null;
    let raw = normalizeArabic(text.toLowerCase().trim());
    raw = raw.replace(/^[./#!]+/, '').replace(/[!?.،,]/g, '').trim();

    if (['قفل البوت', 'ايقاف البوت', 'طفي البوت', 'اطفاء البوت'].includes(raw)) {
        return null;
    }

    const tokens = raw.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;

    // تجاهل أوامر الميزات والإعدادات (مثل حماية الجروب ايقاف / فتح الجروب / افتح الشات / وقف طلبات / وقف مسلم) حتى لا تنيم/توقظ البوت بالخطأ
    const featureCommandNouns = [
        'حمايه', 'الجروب', 'الجروبات', 'الروم', 'الرومات', 'الشات', 'المجموعه',
        'الترحيب', 'ترحيب', 'مسلم', 'مصلم', 'الاذان', 'الاذكار', 'اذان', 'اذكار',
        'طلبات', 'الطلبات', 'تنصيب', 'تليجرام', 'مواعيد', 'المواعيد', 'الوقتيه', 'وقتيه',
        'وقتي', 'الوقتي', 'اغنيه', 'اغنية', 'الاغاني',
        'كوره', 'التبنيد', 'التشغيل', 'لينك', 'اللينك', 'الروابط'
    ];
    if (tokens.some(t => featureCommandNouns.includes(t)) || raw.includes('ضد التبنيد') || raw.includes('ايقاف التشغيل')) {
        return null;
    }

    const stopPhrases = ['وضع الخمول', 'ايقاف مؤقت', 'إيقاف مؤقت'];
    const wakePhrases = ['الغاء الخمول', 'إلغاء الخمول', 'فك الكتم', 'فك الصمت', 'الغاء الكتم', 'الغاء الصمت', 'افتح البوت', 'فتح البوت', 'افتح يا بوت'];

    const stopKeywords = ['وقف', 'وقفي', 'نام', 'نامي', 'خمول'];
    const wakeKeywords = ['شغل', 'شغلي', 'تشغيل', 'اصحي', 'اصحى', 'اصحيي', 'اصحا', 'صحي', 'صحى', 'استيقظ', 'قوم', 'قومي', 'اتكلم', 'اتكلمي', 'اكلم', 'اكلمي'];
    const muteKeywords = ['اسكت', 'اسكتي', 'اخرس', 'اخرسي', 'صمت'];

    let action = null;
    let matchedKw = null;

    for (const ph of stopPhrases) {
        if (raw.includes(ph)) { action = 'stop'; matchedKw = ph; break; }
    }
    if (!action) {
        for (const ph of wakePhrases) {
            if (raw.includes(ph)) { action = 'wake'; matchedKw = ph; break; }
        }
    }

    const isAll = tokens.includes('الكل') || tokens.includes('الجميع') || ['نامو', 'اصحو', 'شغلو', 'اتكلمو', 'وقفو', 'اسكتو'].includes(raw);

    if (!action) {
        for (const kw of [...stopKeywords, ...wakeKeywords, ...muteKeywords]) {
            if (tokens.includes(kw) || raw === kw) {
                matchedKw = kw;
                if (stopKeywords.includes(kw)) action = 'stop';
                else if (wakeKeywords.includes(kw)) action = 'wake';
                else if (muteKeywords.includes(kw)) action = 'mute';
                break;
            }
        }
    }

    if (!action) return null;

    let target = 'bare';
    if (isAll) {
        target = 'all';
    } else {
        const kwParts = matchedKw ? matchedKw.split(/\s+/) : [];
        const remWords = tokens.filter(t => t !== matchedKw && !kwParts.includes(t) && t !== 'يا' && t !== 'خاص' && t !== 'الخاص' && t !== 'في' && t !== 'خاصه' && t !== 'البوت' && t !== 'بوت');
        const remJoined = remWords.join(' ');

        const matchesList = (list) => {
            if (remWords.length === 0) return false;
            return list.some(n => {
                if (!n) return false;
                const cleanN = normalizeArabic(n.toLowerCase().trim());
                return cleanN && remJoined === cleanN;
            });
        };

        if (matchesList(myNames)) {
            target = 'me';
        } else if (matchesList(otherNames)) {
            target = 'other';
        } else if (remWords.length > 0) {
            // الكلمات الإضافية لا تطابق اسم هذا البوت ولا أي بوت آخر (مثل: شغل عمرو دياب / وقف التنبيه / نام بدري)
            return null;
        }
    }

    return { action, target, raw, matchedKw };
}

const botCounter = {};
const lastBotTime = {};
const wordSpamTracker = {};
const wordBannedUsers = {};
const dynamicState = {};
const installState = new Map();
const installTimers = new Map();

// 🪪 جلسات تسجيل وتحديث البطاقة الشخصية التفاعلية خطوة بخطوة
const registerSessions = new Map();
const registerTimers = new Map();

function clearRegisterSession(key) {
    if (key && registerTimers.has(key)) {
        clearTimeout(registerTimers.get(key));
        registerTimers.delete(key);
    }
    if (key) registerSessions.delete(key);
}

// ⚙️ جلسات تعديل البوت الفرعي التفاعلية خطوة بخطوة (الاسم، اسم النداء، الشخصية، النوع)
const editBotSessions = new Map();
const editBotTimers = new Map();

function clearEditBotSession(key) {
    if (key && editBotTimers.has(key)) {
        clearTimeout(editBotTimers.get(key));
        editBotTimers.delete(key);
    }
    if (key) editBotSessions.delete(key);
}

function clearInstallTimer(key) {
    if (key && installTimers.has(key)) {
        clearTimeout(installTimers.get(key));
        installTimers.delete(key);
    }
}

function setInstallState(key, data, conn = null, jid = null) {
    if (!key) return;
    clearInstallTimer(key);
    data.createdAt = Date.now();
    installState.set(key, data);

    // ⏱️ إلغاء تلقائي للتنصيب بعد 3 دقائق بالضبط إذا لم يكمل المستخدم الخطوات
    const timer = setTimeout(async () => {
        if (installState.has(key)) {
            const currentObj = installState.get(key);
            installState.delete(key);
            installTimers.delete(key);
            if (currentObj?.otherKey) {
                installState.delete(currentObj.otherKey);
                clearInstallTimer(currentObj.otherKey);
            }
            if (conn && jid) {
                try {
                    await conn.sendMessage(jid, {
                        text: '⌛ *تم إلغاء عملية التنصيب تلقائياً لمرور 3 دقائق دون إكمال الخطوات.* 🛑\n💡 _لو حبيت تبدأ من جديد في أي وقت، اكتب (تنصيب)._'
                    });
                } catch (_) {}
            }
        }
    }, 3 * 60 * 1000);
    installTimers.set(key, timer);
}

function removeInstallState(key) {
    if (!key) return;
    clearInstallTimer(key);
    installState.delete(key);
}

function isSubBotNameTaken(nameToTest, excludeAdminPhone = '') {
    if (!nameToTest) return false;
    const cleanTest = normalizeArabic(nameToTest.toLowerCase().replace(/[*_~`]/g, '').trim());
    if (['شادو', 'shadow', 'shado'].includes(cleanTest)) return true;

    try {
        const registry = loadSubBotsRegistry();
        for (const [phone, cfg] of Object.entries(registry)) {
            if (!cfg) continue;
            const adminP = cleanPhoneNumber(cfg.adminPhone) || String(cfg.adminPhone || '');
            const botP = cleanPhoneNumber(phone) || String(phone || '');
            if (excludeAdminPhone && (adminP === excludeAdminPhone || botP === excludeAdminPhone)) {
                continue; // إذا كان نفس صاحب البوت يعدل أو ينصب بوته
            }
            const existBotName = normalizeArabic((cfg.botName || '').toLowerCase().replace(/[*_~`]/g, '').trim());
            const existCallName = normalizeArabic((cfg.callName || '').toLowerCase().replace(/[*_~`]/g, '').trim());
            if (existBotName === cleanTest || existCallName === cleanTest) {
                return true;
            }
        }
    } catch (_) {}
    return false;
}

// ⏱️ دالة التأخير المخصصة لمنع الحظر والسبام
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// 📂 قاعدة بيانات التنبيهات والتحكم المحلية لشادو بوت
const dbPath = path.join(process.cwd(), 'scramble_db.json');

function loadLocalDB() {
    try {
        if (fs.existsSync(dbPath)) {
            let db = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
            if (!db.warnAdmins) db.warnAdmins = {};
            if (!db.warns) db.warns = {};
            if (!db.bannedUsers) db.bannedUsers = [];
            if (!db.bannedGroups) db.bannedGroups = [];
            if (!db.hajjUsers) db.hajjUsers = [];
            if (!db.mainHajjUsers) db.mainHajjUsers = [];
            if (!db.users) db.users = {};
            if (!db.lidMap) db.lidMap = {};
            if (typeof db.isBotSleeping !== 'boolean') db.isBotSleeping = false;
            // تثبيت معرفات الحج شادو الأصلي
            db.lidMap['201129249396'] = '194961618301016';
            db.lidMap['194961618301016'] = '201129249396';
            return db;
        }
    } catch (e) {
        console.error("Error loading DB:", e);
    }
    return {
        users: {},
        bannedUsers: [],
        bannedGroups: [],
        hajjUsers: [],
        mainHajjUsers: [],
        warns: {},
        warnAdmins: {},
        lidMap: { '201129249396': '194961618301016', '194961618301016': '201129249396' },
        isBotSleeping: false
    };
}

function saveLocalDB(db) {
    try {
        fs.writeFileSync(dbPath, JSON.stringify(db, null, 2), 'utf-8');
    } catch (e) {
        console.error("Error saving DB:", e);
    }
}

function normalizeArabic(text) {
    if (!text) return '';
    return text.trim().toLowerCase()
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي');
}

// دالة متوافقة تماماً مع تيرمكس لجلب التاريخ والوقت الحالي
function getArabicDateTime() {
    const date = new Date();
    const options = {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: true, timeZone: 'Africa/Cairo'
    };
    return date.toLocaleString('ar-EG', options);
}

// دالة موحدة لتنظيف الـ JID الخاص بالمستخدمين
function cleanUserJid(jid) {
    if (!jid) return '';
    let clean = jid.split('@')[0].split(':')[0].trim();
    return clean + '@s.whatsapp.net';
}

function getCleanNumber(jid) {
    if (!jid) return '';
    return jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function isUserMuted(senderJid, fromGid, localDB, currentBotNum = '', currentBotName = '') {
    if (!fromGid || !localDB?.mutedUsers?.[fromGid]) return false;
    const mutedList = localDB.mutedUsers[fromGid];
    if (!Array.isArray(mutedList) || mutedList.length === 0) return false;

    const senderClean = getCleanNumber(senderJid);
    if (!senderClean) return false;

    const mappedPhone = localDB.lidMap?.[senderClean] || '';

    for (let i = 0; i < mutedList.length; i++) {
        const item = mutedList[i];
        let cleanU = '';
        let targetBot = null;
        let targetBotName = null;

        if (typeof item === 'object' && item !== null) {
            cleanU = item.user || item.phone || item.lid || '';
            targetBot = item.bot || null;
            targetBotName = item.botName || null;
        } else {
            cleanU = typeof item === 'string' ? (item.includes('@') ? getCleanNumber(item) : item) : String(item);
        }

        const isMatch = (
            cleanU === senderClean ||
            (mappedPhone && cleanU === mappedPhone) ||
            (localDB.lidMap?.[cleanU] && localDB.lidMap[cleanU] === senderClean) ||
            (typeof item === 'string' && item === senderJid) ||
            (typeof item === 'object' && (item.phone === senderClean || item.lid === senderClean || item.user === senderClean))
        );

        if (isMatch) {
            // إذا كان الكتم مخصصاً لبوت معين، نتأكد أن هذا البوت فقط هو الذي يحذف الرسائل
            if (targetBot || targetBotName) {
                const normCurrentBotName = (currentBotName || '').toLowerCase().trim();
                const normTargetBotName = (targetBotName || '').toLowerCase().trim();
                const matchesBot = (targetBot && currentBotNum && targetBot === currentBotNum) ||
                                  (normTargetBotName && normCurrentBotName && (normTargetBotName === normCurrentBotName || (normTargetBotName === 'شادو' && normCurrentBotName === '')));
                if (matchesBot) return true;
                continue; // إذا كان الكتم لبوت آخر، هذا البوت لا يحذف
            }
            return true; // إذا كان كتماً قديماً بدون تحديد بوت، يُحذف كالمعتاد
        }
    }
    return false;
}

function isUserInList(jidOrList, list = [], localDBOverride = null) {
    if (!jidOrList || !Array.isArray(list) || list.length === 0) return false;
    const candidates = Array.isArray(jidOrList) ? jidOrList.filter(Boolean) : [jidOrList];
    if (candidates.length === 0) return false;
    const localDB = localDBOverride || loadLocalDB();
    const lidMap = localDB?.lidMap || {};

    const candidateNums = new Set();
    const addWithVariants = (raw) => {
        const clean = getCleanNumber(raw);
        if (!clean) return;
        candidateNums.add(clean);
        if (clean.startsWith('01') && clean.length === 11) candidateNums.add(`20${clean.slice(1)}`);
        if (clean.startsWith('201') && clean.length === 12) candidateNums.add(`0${clean.slice(2)}`);
        const mapped = lidMap?.[clean];
        if (mapped) {
            const cm = getCleanNumber(mapped);
            if (cm) candidateNums.add(cm);
        }
        for (const [k, v] of Object.entries(lidMap)) {
            if (getCleanNumber(v) === clean) {
                const ck = getCleanNumber(k);
                if (ck) candidateNums.add(ck);
            }
        }
    };
    candidates.forEach(addWithVariants);

    return candidates.some(c => list.includes(c)) || list.some(item => {
        const cleanItem = getCleanNumber(item);
        return Boolean(cleanItem && candidateNums.has(cleanItem));
    });
}

function isUserBanned(jidOrList, localDB, currentConn = null) {
    if (!jidOrList) return false;

    // إذا كان البوت فرعياً، نفحص قائمة المحظورين الخاصة بهذا البوت الفرعي (والسجل الاحتياطي)
    if (currentConn?.isSubBot || currentConn?.subBotPhone || currentConn?.subBotConfig) {
        const subBanned = Array.isArray(currentConn.subBotConfig?.bannedUsers) ? [...currentConn.subBotConfig.bannedUsers] : [];
        if (subBanned.length === 0) {
            const subPhone = cleanPhoneNumber(currentConn.subBotConfig?.phone || currentConn.subBotPhone || currentConn.user?.id);
            if (subPhone) {
                const reg = loadSubBotsRegistry();
                if (Array.isArray(reg?.[subPhone]?.bannedUsers)) {
                    subBanned.push(...reg[subPhone].bannedUsers);
                }
            }
        }
        return subBanned.length > 0 && isUserInList(jidOrList, subBanned, localDB);
    }

    // إذا كان البوت الأساسي، نفحص bannedUsers في قاعدة البيانات العامة
    if (!localDB || !Array.isArray(localDB.bannedUsers) || localDB.bannedUsers.length === 0) return false;
    return isUserInList(jidOrList, localDB.bannedUsers, localDB);
}

function findUserData(jid, localDB) {
    if (!jid || !localDB || !localDB.users) return null;
    let clean = getCleanNumber(jid);
    if (!clean) return null;
    if (localDB.users[jid]) return localDB.users[jid];
    let standardJid = clean + '@s.whatsapp.net';
    if (localDB.users[standardJid]) return localDB.users[standardJid];
    let lidJid = clean + '@lid';
    if (localDB.users[lidJid]) return localDB.users[lidJid];

    let mapped = localDB.lidMap?.[clean];
    if (mapped) {
        if (localDB.users[`${mapped}@s.whatsapp.net`]) return localDB.users[`${mapped}@s.whatsapp.net`];
        if (localDB.users[`${mapped}@lid`]) return localDB.users[`${mapped}@lid`];
    }

    for (const key of Object.keys(localDB.users)) {
        let cleanKey = getCleanNumber(key);
        if (cleanKey === clean || (mapped && cleanKey === mapped)) {
            return localDB.users[key];
        }
    }
    return null;
}

export function getMsgTimestamp(m) {
    if (!m) return 0;
    let ts = m.messageTimestamp;
    if (ts === undefined || ts === null) {
        ts = m.key?.timestamp || m.message?.messageContextInfo?.deviceListMetadata?.senderTimestamp;
    }
    if (ts === undefined || ts === null) return 0;

    let num = 0;
    if (typeof ts === 'number') {
        num = ts;
    } else if (typeof ts === 'string') {
        num = parseInt(ts, 10) || 0;
    } else if (typeof ts === 'object') {
        if (typeof ts.toNumber === 'function') {
            num = ts.toNumber();
        } else if (typeof ts.low === 'number') {
            const high = typeof ts.high === 'number' ? ts.high : 0;
            num = (high * 4294967296) + (ts.low >>> 0);
        }
    }

    if (num > 1e11) {
        num = Math.floor(num / 1000);
    }
    return num;
}

/**
 * 🔍 استخراج رقم الهاتف الحقيقي (PN) للمستخدم بدقة وتجاوز تشفير الـ LID
 */
async function resolveUserPhoneNumber(mek, currentConn, localDB) {
    if (!mek) return null;
    const from = mek.key?.remoteJid || '';
    const sender = mek.key?.participant || from;
    const cleanSender = getCleanNumber(sender);
    const cleanFrom = getCleanNumber(from);

    // 1. فحص remoteJidAlt أو participantAlt المرفقة مع الرسالة من بايلز (المصدر المباشر لرقم الشريحة)
    const altJids = [
        mek.key?.participantAlt,
        (!from.endsWith('@g.us') ? mek.key?.remoteJidAlt : null)
    ];
    for (const alt of altJids) {
        if (alt && typeof alt === 'string' && alt.endsWith('@s.whatsapp.net')) {
            const p = cleanPhoneNumber(getCleanNumber(alt));
            if (p && p.length >= 10 && p.length <= 13) {
                if (cleanSender && cleanSender !== p && (cleanSender.length > 13 || sender.endsWith('@lid'))) {
                    if (!localDB.lidMap) localDB.lidMap = {};
                    localDB.lidMap[cleanSender] = p;
                    localDB.lidMap[p] = cleanSender;
                    saveLocalDB(localDB);
                }
                return p;
            }
        }
    }

    // 2. فحص ما إذا كان from أو sender رقماً حقيقياً وينتهي بـ @s.whatsapp.net
    if (from.endsWith('@s.whatsapp.net')) {
        const p = cleanPhoneNumber(cleanFrom);
        if (p && p.length >= 10 && p.length <= 13) return p;
    }
    if (sender.endsWith('@s.whatsapp.net')) {
        const p = cleanPhoneNumber(cleanSender);
        if (p && p.length >= 10 && p.length <= 13) return p;
    }

    // 3. فحص قاعدة البيانات المحلية lidMap
    if (localDB?.lidMap) {
        const candidates = [cleanSender, cleanFrom];
        for (const c of candidates) {
            if (c && localDB.lidMap[c]) {
                const mapped = cleanPhoneNumber(localDB.lidMap[c]);
                if (mapped && mapped.length >= 10 && mapped.length <= 13) return mapped;
            }
        }
    }

    // 4. فحص سجل ربط LIDs الداخلي في بايلز (Baileys Signal Repository)
    try {
        const lidStore = currentConn?.signalRepository?.lidMapping;
        if (lidStore && typeof lidStore.getPNForLID === 'function') {
            const jidsToQuery = [
                sender,
                from,
                `${cleanSender}@lid`,
                `${cleanFrom}@lid`
            ].filter(j => j && j.includes('lid'));

            for (const jid of jidsToQuery) {
                const pn = await lidStore.getPNForLID(jid);
                if (pn) {
                    const p = cleanPhoneNumber(getCleanNumber(pn));
                    if (p && p.length >= 10 && p.length <= 13) {
                        if (cleanSender && cleanSender !== p) {
                            if (!localDB.lidMap) localDB.lidMap = {};
                            localDB.lidMap[cleanSender] = p;
                            localDB.lidMap[p] = cleanSender;
                            saveLocalDB(localDB);
                        }
                        return p;
                    }
                }
            }
        }
    } catch (_) {}

    // 5. فحص سجل البوتات الفرعية sub_bots.json إذا كان المستخدم قد سجل مسبقاً برقم هاتف
    try {
        const registry = loadSubBotsRegistry();
        for (const [phone, cfg] of Object.entries(registry)) {
            if (cfg.adminLid === cleanSender || cfg.adminLid === cleanFrom || cfg.adminNumbers?.includes(cleanSender)) {
                const p = cleanPhoneNumber(cfg.adminPhone || phone);
                if (p && p.length >= 10 && p.length <= 13) return p;
            }
        }
    } catch (_) {}

    return null;
}

export async function handleAllMessages(mek, currentConn) {
    try {


        // ⏰ تجاهل الأرشيف القديم جداً فقط (> 10 دقائق) للسماح باستلام رسائل فترة التحديث أو انقطاع الإنترنت المؤقت بسلاسة
        const nowSec = Math.floor(Date.now() / 1000);
        const msgTime = getMsgTimestamp(mek);
        if (msgTime > 0 && (nowSec - msgTime) > 600) {
            return;
        }

        let from = mek.key.remoteJid;
        if (!from) return;
        // تحديد هل الشات جروب حقيقي أم خاص
        const isRealGroup = from.endsWith('@g.us');
        
        // 🛠️ تحويل معرّفات الخاص والـ LID العالقة لتبدو كأنها جروب للسستم داخلياً عند الحاجة
        let isGroup = false;
        if (from.endsWith('@s.whatsapp.net') || from.endsWith('@lid') || isRealGroup) {
            isGroup = true;
        }

        let sender = isRealGroup 
            ? (mek.key.participant || (mek.key?.fromMe ? currentConn.user?.id : '')) 
            : (mek.key?.fromMe ? (currentConn.user?.id || from) : from);
        if (!sender && mek.key?.fromMe) sender = currentConn.user?.id || '';
        if (!sender) return;

        // 🔇 فحص كتم المستخدم في هذا الجروب فوراً وبلا انتظار (حذف فوري لأي رسالة حرفياً: كلام، ملصقات، صور، فيديوهات، ريكوردات، ملفات)
        if (isRealGroup) {
            const myBotNum = currentConn.user?.id?.split(':')[0]?.replace(/[^0-9]/g, '') || '';
            const myBotName = currentConn.botName || currentConn.subBotConfig?.botName || 'شادو';
            const localDB = loadLocalDB();
            if (isUserMuted(sender, from, localDB, myBotNum, myBotName)) {
                const cleanSender = getCleanNumber(sender);
                const ownerPhoneList = ['201129249396', '01129249396', '194961618301016'];
                const isOwner = (cleanSender && (ownerPhoneList.includes(cleanSender) || ownerPhoneList.includes(localDB.lidMap?.[cleanSender]))) || mek.key?.fromMe;
                if (!isOwner) {
                    currentConn.sendMessage(from, { delete: mek.key }).catch(() => {});
                    return;
                }
            }

            // 🛡️ درع حماية الجروب الخاص بهذا البوت فقط (يعمل حتى لو البوت ساكت/نائم: مسح الحالات + كروت الاتصال + الكراش والفيروسات)
            const earlyBotIdKey = currentConn.isSubBot
                ? (cleanPhoneNumber(currentConn.subBotConfig?.phone || currentConn.subBotPhone || currentConn.user?.id) || 'sub')
                : 'main_bot';
            if (localDB.groupProtection?.[`${earlyBotIdKey}_${from}`]) {
                const cleanSender = getCleanNumber(sender);
                const ownerPhoneList = ['201129249396', '01129249396', '194961618301016'];
                let isProtectedExempt = (cleanSender && (ownerPhoneList.includes(cleanSender) || ownerPhoneList.includes(localDB.lidMap?.[cleanSender]))) || mek.key?.fromMe;
                if (!isProtectedExempt && cleanSender) {
                    if (isUserInList([sender, mek.key?.participantAlt].filter(Boolean), [...(localDB.mainHajjUsers || []), ...(localDB.hajjUsers || [])], localDB)) {
                        isProtectedExempt = true;
                    }
                    if (!isProtectedExempt && currentConn.isSubBot && currentConn.subBotConfig) {
                        const subCfg = currentConn.subBotConfig;
                        const subPriv = [subCfg.adminPhone, subCfg.adminLid, ...(subCfg.subMainHajjUsers || []), ...(subCfg.subHajjUsers || [])].filter(Boolean);
                        if (isUserInList([sender, mek.key?.participantAlt].filter(Boolean), subPriv, localDB)) {
                            isProtectedExempt = true;
                        }
                    }
                }
                if (!isProtectedExempt) {
                    let mObj = mek.message;
                    if (mObj?.ephemeralMessage) mObj = mObj.ephemeralMessage.message;
                    if (mObj?.viewOnceMessageV2) mObj = mObj.viewOnceMessageV2.message;
                    if (mObj?.viewOnceMessage) mObj = mObj.viewOnceMessage.message;

                    const earlyBody = extractMessageBody(mek) || '';
                    const isStatusMsg = isStatusOrStatusMention(mek, mObj);
                    const isContactMsg = Boolean(mObj?.contactMessage || mObj?.contactsArrayMessage || (earlyBody && earlyBody.includes('BEGIN:VCARD')));
                    const isCrashMsg = earlyBody.length > 7000 || /[\u200B-\u200D\uFEFF]{20,}/.test(earlyBody) || /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]{1000,}/.test(earlyBody);

                    if (isStatusMsg || isContactMsg || isCrashMsg) {
                        // استثناء مشرفي الجروب من الحذف/الطرد
                        let isEarlyGroupAdmin = false;
                        try {
                            const gMeta = await getCachedGroupMetadata(currentConn, from);
                            if (gMeta?.participants) {
                                const pMatch = gMeta.participants.find(p => {
                                    const pId = getCleanNumber(p.id);
                                    const pLid = getCleanNumber(p.lid);
                                    const pPh = getCleanNumber(p.phoneNumber);
                                    return (pId && pId === cleanSender) || (pLid && pLid === cleanSender) || (pPh && pPh === cleanSender);
                                });
                                if (pMatch && (pMatch.admin === 'admin' || pMatch.admin === 'superadmin')) {
                                    isEarlyGroupAdmin = true;
                                }
                            }
                        } catch (_) {}

                        if (!isEarlyGroupAdmin) {
                            if (isStatusMsg) {
                                try {
                                    await currentConn.sendMessage(from, { delete: mek.key });
                                    await currentConn.sendMessage(from, {
                                        text: `⚠️ *درع الحماية نشط:* ممنوع مشاركة الحالات أو منشن الحالات في المجموعة! تم مسح الحالة من @${cleanSender} بنجاح. 🛡️📵`,
                                        mentions: [sender]
                                    });
                                } catch (_) {}
                                return;
                            }
                            if (isContactMsg) {
                                try {
                                    await currentConn.sendMessage(from, { delete: mek.key });
                                    await currentConn.sendMessage(from, {
                                        text: `⚠️ *درع الحماية نشط:* ممنوع مشاركة جهات الاتصال في المجموعة! تم مسح كارت الاتصال من @${cleanSender} بنجاح. 🛡️📵`,
                                        mentions: [sender]
                                    });
                                } catch (_) {}
                                return;
                            }
                            if (isCrashMsg) {
                                try {
                                    await currentConn.sendMessage(from, { delete: mek.key });
                                    await currentConn.groupParticipantsUpdate(from, [sender], 'remove');
                                    await currentConn.sendMessage(from, {
                                        text: `🚨 *تحذير أمني ضد التبنيد:* تم طرد @${cleanSender} وحذف رسالته فوراً لإرساله نصوص فيروسات / كراش تهدد الجروب بالحظر! 🛡️`,
                                        mentions: [sender]
                                    });
                                } catch (_) {}
                                return;
                            }
                        }
                    }
                }
            }
        }

        let cleanSender = getCleanNumber(sender);
        let cleanSenderNum = cleanSender;
        let standardSenderJid = cleanUserJid(sender);

        // 🚫 فحص مبكر لحظر المستخدم قبل أي استطلاع أو تفاعل أو رياكشن (في الجروبات والخاص)
        const earlyLocalDB = loadLocalDB();
        const earlyOwnerList = ['201129249396', '01129249396', '194961618301016'];
        const earlySenderCandidates = [sender, mek.key?.participantAlt, mek.key?.remoteJidAlt].filter(Boolean);
        const isEarlyOwner = isUserInList(earlySenderCandidates, earlyOwnerList, earlyLocalDB);
        if (!isEarlyOwner && isUserBanned(earlySenderCandidates, earlyLocalDB, currentConn)) {
            return;
        }

        // 📊 فك تشفير ضغطات الاستطلاعات التفاعلية (Polls) وتحويلها لأوامر فورية
        const pollVoteRes = decryptIncomingPollVote(mek, currentConn, getConnBotIdKey(currentConn));
        if (pollVoteRes) {
            if (pollVoteRes.ignored || !pollVoteRes.commandText) {
                return;
            }
            if (!isEarlyOwner && pollVoteRes.voterJid && isUserBanned([pollVoteRes.voterJid, ...earlySenderCandidates], earlyLocalDB, currentConn)) {
                return;
            }
            const cmdFromPoll = pollVoteRes.commandText;
            mek = {
                ...mek,
                _isPollSelection: true,
                _pollVoterJid: pollVoteRes.voterJid || sender,
                message: { extendedTextMessage: { text: cmdFromPoll } },
                text: cmdFromPoll
            };
        }

        // 📩 تسجيل كل من يراسل البوت في الخاص فوراً (حتى لو أرسل نقطة . أو أي رسالة) لضمان اشتغال لعبة بكاسة بدون مشاكل LID/PN
        if (!isRealGroup && from !== 'status@broadcast' && !mek.key?.fromMe) {
            if (!currentConn.pmUsers) currentConn.pmUsers = new Set();
            if (!currentConn.pmUserJidMap) currentConn.pmUserJidMap = new Map();
            const dmCandidates = [from, mek.key?.remoteJidAlt, mek.key?.participant, mek.key?.participantAlt].filter(Boolean);
            for (const c of dmCandidates) {
                const normJid = c.includes(':') ? `${c.split(':')[0]}@${c.split('@')[1] || 's.whatsapp.net'}` : c;
                const cNum = getCleanNumber(normJid);
                currentConn.pmUsers.add(normJid);
                currentConn.pmUserJidMap.set(normJid, from);
                if (cNum) {
                    currentConn.pmUsers.add(cNum);
                    currentConn.pmUserJidMap.set(cNum, from);
                    const mapped = earlyLocalDB?.lidMap?.[cNum];
                    if (mapped) {
                        currentConn.pmUsers.add(mapped);
                        currentConn.pmUserJidMap.set(mapped, from);
                    }
                }
            }
        }

        // 🧹 تسجيل جهات الاتصال والحالات الواردة بدون نص في الجروب لتمكين أمر (تنضيف الروم) من مسحها
        if (isRealGroup && mek?.key?.id && !mek.key.fromMe) {
            try {
                let rawEarly = mek.message;
                if (rawEarly?.ephemeralMessage) rawEarly = rawEarly.ephemeralMessage.message;
                if (rawEarly?.viewOnceMessageV2) rawEarly = rawEarly.viewOnceMessageV2.message;
                if (rawEarly?.viewOnceMessage) rawEarly = rawEarly.viewOnceMessage.message;
                const isEarlyContact = Boolean(rawEarly?.contactMessage || rawEarly?.contactsArrayMessage);
                const isEarlyStatus = isStatusOrStatusMention(mek, rawEarly);
                if (isEarlyContact || isEarlyStatus) {
                    const kind = isEarlyContact ? 'contact' : 'status';
                    if (typeof global.__shadowRecordGroupBadMsg === 'function') {
                        global.__shadowRecordGroupBadMsg(from, mek.key, kind);
                    } else {
                        if (!global.__shadowGroupBadMsgs) global.__shadowGroupBadMsgs = new Map();
                        let arr = global.__shadowGroupBadMsgs.get(from);
                        if (!arr) {
                            arr = [];
                            global.__shadowGroupBadMsgs.set(from, arr);
                            while (global.__shadowGroupBadMsgs.size > 40) {
                                global.__shadowGroupBadMsgs.delete(global.__shadowGroupBadMsgs.keys().next().value);
                            }
                        }
                        if (!arr.some(item => item.key?.id === mek.key.id)) {
                            arr.push({ key: mek.key, kind, ts: Date.now() });
                            if (arr.length > 50) arr.shift();
                        }
                    }
                }
            } catch (_) {}
        }

        // 🕵️‍♂️ تسجيل خفيف للرسائل + التقاط رسائل الحذف للجميع لأمر (محذوف)
        if (recordMessageForAntiDelete(mek, currentConn)) {
            return;
        }

        // 🔓 جلب النص بأعلى مرونة لفك تشفير كافة أنواع الرسائل
        let body = extractMessageBody(mek);
        let textLower = body.toLowerCase().trim();

        // 🎛️ استكمال الخطوة الثانية لأمر (تركيب صوت) عند إرسال فويس/ملف صوت (بدون نص) أو الإلغاء
        if (await checkPendingSoundStickerAudio(mek, currentConn, textLower)) {
            return;
        }

        if (!textLower) {
            await handleEarlyDmAutoReplyIfNeeded(mek, currentConn, from, sender, cleanSender);
            return;
        }

        // 🛑 تجاهل تام لأي رسالة واردة عبارة عن نقطة أو نقط فقط لوحدها (. أو .. إلخ) ما لم تكن للانضمام بلعبة البكاسة
        const isOnlyDots = /^[\.\s\u200B-\u200D\uFEFF]+$/.test(textLower);
        if (isOnlyDots) {
            const isBakasaWaiting = Boolean(currentConn.bakasa && currentConn.bakasa[from] && (currentConn.bakasa[from].status === 'waiting' || currentConn.bakasa[from].status === 'choosing_category'));
            if (!isBakasaWaiting) {
                await handleEarlyDmAutoReplyIfNeeded(mek, currentConn, from, sender, cleanSender);
                return;
            }
        }

        let normalizedBody = normalizeArabic(textLower);
        if (/^[./#!]/.test(normalizedBody)) {
            normalizedBody = normalizedBody.replace(/^[./#!]+/, '').trim();
        }
        mek.text = textLower;
        
        // 👑 المالك المطلق (الحج شادو الحقيقي الأصلي)
        const ownerPhone = '201129249396';
        const ownerLid = '194961618301016';
        const ownerAltPhone = '';
        let localDB = loadLocalDB();
        ensureLidHarvesterListeners(currentConn);

        // التقاط تلقائي فوري لأي ربط (LID <-> PN) يظهر في الرسالة الواردة لكل الأعضاء
        try {
            const altVal = mek.key?.participantAlt || (!isRealGroup ? mek.key?.remoteJidAlt : null);
            if (altVal && sender) {
                if (String(altVal).includes('s.whatsapp.net') && (sender.endsWith('@lid') || cleanSender.length > 13)) {
                    recordLidPnPairInLocalDB(localDB, altVal, sender, true);
                } else if (String(altVal).endsWith('@lid') && sender.endsWith('@s.whatsapp.net')) {
                    recordLidPnPairInLocalDB(localDB, sender, altVal, true);
                }
            }
        } catch (_) {}

        // 🏷️ استخراج اسم البوت وإعدادات البوت الفرعي (Sub-Bot) بأعلى دقة وشمولية
        let myNumber = currentConn.user?.id?.split(':')[0]?.replace(/[^0-9]/g, '') || '';
        let subBotConfig = currentConn.subBotConfig || null;
        let botName = currentConn.botName || 'شادو';

        if (currentConn.subBotPhone) {
            currentConn.isSubBot = true;
            if (!myNumber) myNumber = currentConn.subBotPhone;
        }

        if (!subBotConfig) {
            const registry = loadSubBotsRegistry();
            if (myNumber && registry[myNumber]) {
                subBotConfig = registry[myNumber];
            } else if (currentConn.subBotPhone && registry[currentConn.subBotPhone]) {
                subBotConfig = registry[currentConn.subBotPhone];
            } else {
                for (const [p, cfg] of Object.entries(registry)) {
                    if (p === myNumber || cfg.phone === myNumber || (myNumber && p.endsWith(myNumber))) {
                        subBotConfig = cfg;
                        break;
                    }
                }
            }
            if (!subBotConfig && myNumber) {
                const subConfigPath = path.join(process.cwd(), 'sessions', 'sub_bots', myNumber, 'config.json');
                if (fs.existsSync(subConfigPath)) {
                    try { subBotConfig = JSON.parse(fs.readFileSync(subConfigPath, 'utf8')); } catch (_) {}
                }
            }
        }

        if (subBotConfig) {
            currentConn.subBotConfig = subBotConfig;
            currentConn.isSubBot = true;
            if (subBotConfig.botName) botName = subBotConfig.botName;
            if (subBotConfig.callName) currentConn.callName = subBotConfig.callName;
        }

        // 🆔 بناء قائمة بكل المعرفات الممكنة للبوت الحالي مبكراً
        const thisBotIdentities = new Set();
        if (myNumber) thisBotIdentities.add(myNumber);
        if (currentConn.user?.id) {
            const uPhone = currentConn.user.id.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
            if (uPhone) thisBotIdentities.add(uPhone);
        }
        if (currentConn.user?.lid) {
            const uLid = currentConn.user.lid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
            if (uLid) thisBotIdentities.add(uLid);
        }
        if (subBotConfig?.phone) {
            const sPhone = cleanPhoneNumber(subBotConfig.phone);
            if (sPhone) thisBotIdentities.add(sPhone);
        }
        if (currentConn.subBotPhone) {
            const sPhone = cleanPhoneNumber(currentConn.subBotPhone);
            if (sPhone) thisBotIdentities.add(sPhone);
        }
        if (myNumber && localDB?.lidMap?.[myNumber]) {
            thisBotIdentities.add(String(localDB.lidMap[myNumber]).replace(/[^0-9]/g, ''));
        }
        if (localDB?.lidMap) {
            for (const [phone, lid] of Object.entries(localDB.lidMap)) {
                if (thisBotIdentities.has(phone)) thisBotIdentities.add(String(lid).replace(/[^0-9]/g, ''));
                if (thisBotIdentities.has(lid)) thisBotIdentities.add(String(phone).replace(/[^0-9]/g, ''));
            }
        }

        // 🔍 تحديث خريطة الـ LID وتسجيل الجروبات النشطة تلقائياً
        if (isRealGroup) {
            if (!localDB.knownGroups) localDB.knownGroups = [];
            if (!localDB.knownGroups.includes(from)) {
                localDB.knownGroups.push(from);
                saveLocalDB(localDB);
            }
            if (subBotConfig) {
                if (!subBotConfig.knownGroups) subBotConfig.knownGroups = [];
                if (!subBotConfig.knownGroups.includes(from)) {
                    subBotConfig.knownGroups.push(from);
                }
            }
        }

        if (isRealGroup && (sender.endsWith('@lid') || cleanSender.length > 13)) {
            try {
                const groupMeta = await currentConn.groupMetadata(from).catch(() => null);
                if (groupMeta && groupMeta.participants) {
                    let mapUpdated = false;
                    if (!localDB.lidMap) localDB.lidMap = {};
                    for (const p of groupMeta.participants) {
                        const pPhone = cleanPhoneNumber(p.phoneNumber?.split('@')[0]?.split(':')[0]) ||
                                       cleanPhoneNumber(p.jid?.split('@')[0]?.split(':')[0]) ||
                                       (p.id?.endsWith('@s.whatsapp.net') ? cleanPhoneNumber(p.id?.split('@')[0]?.split(':')[0]) : '');
                        const pLid = p.lid?.split('@')[0]?.split(':')[0]?.replace(/[^0-9]/g, '') ||
                                     (p.id?.endsWith('@lid') ? p.id?.split('@')[0]?.split(':')[0]?.replace(/[^0-9]/g, '') : '');
                        if (pPhone && pLid) {
                            if (localDB.lidMap[pPhone] !== pLid || localDB.lidMap[pLid] !== pPhone) {
                                localDB.lidMap[pPhone] = pLid;
                                localDB.lidMap[pLid] = pPhone;
                                mapUpdated = true;
                            }
                        }
                    }
                    if (mapUpdated) saveLocalDB(localDB);
                }
            } catch (_) {}
        }

        // الحج الأصلي شادو (متحكم مطلق في البوت الرئيسي وجميع البوتات الفرعية)
        const ownerPhoneList = [
            '201129249396', '01129249396', '194961618301016'
        ];
        const senderAltPn = (
            mek.key?.participantAlt?.endsWith('@s.whatsapp.net') ? getCleanNumber(mek.key.participantAlt) :
            (!isRealGroup && mek.key?.remoteJidAlt?.endsWith('@s.whatsapp.net') ? getCleanNumber(mek.key.remoteJidAlt) : '')
        );
        const isAbsoluteOwner = Boolean(
            cleanSender && (
                ownerPhoneList.includes(cleanSender) ||
                cleanSender === ownerPhone ||
                cleanSender === ownerLid ||
                (senderAltPn && ownerPhoneList.includes(senderAltPn)) ||
                (localDB.lidMap?.[cleanSender] && ownerPhoneList.includes(localDB.lidMap[cleanSender])) ||
                (localDB.lidMap?.[cleanSender] && (localDB.lidMap[cleanSender] === ownerPhone || localDB.lidMap[cleanSender] === ownerLid))
            ) ||
            (!currentConn.isSubBot && ownerPhoneList.includes(myNumber) && mek.key?.fromMe)
        );

        // صاحب البوت الفرعي هو الحج الأساسي على بوته فقط، والحج المرفوع له رتبته المعزولة (حج فرعي / حج أساسي)
        let isSubBotAdmin = false;
        let isSubBotMainOwner = false;
        let isSubBotMainHajj = false;
        let isSubBotHajj = false;
        if (subBotConfig) {
            const adminPhone = cleanPhoneNumber(subBotConfig.adminPhone) || subBotConfig.adminPhone || '';
            const adminLocalPhone = (adminPhone.startsWith('201') && adminPhone.length === 12) ? ('0' + adminPhone.slice(2)) : '';
            const adminLid = subBotConfig.adminLid ? String(subBotConfig.adminLid).replace(/[^0-9]/g, '') : '';
            const adminJidClean = subBotConfig.adminJid ? getCleanNumber(subBotConfig.adminJid) : '';
            const senderCleanPhone = cleanPhoneNumber(cleanSender);
            let mappedSender = localDB.lidMap?.[cleanSender] || '';
            let mappedSenderClean = cleanPhoneNumber(mappedSender);
            const adminNumbers = Array.isArray(subBotConfig.adminNumbers) ? subBotConfig.adminNumbers : [];
            const subMainHajjs = Array.isArray(subBotConfig.subMainHajjUsers) ? subBotConfig.subMainHajjUsers : [];
            const subHajjs = Array.isArray(subBotConfig.subHajjUsers) ? subBotConfig.subHajjUsers : [];

            // استخراج الرقم الحقيقي من بيانات بايلز (Signal LID Mapping أو Alt JIDs)
            if (!mappedSender && (sender.endsWith('@lid') || cleanSender.length > 13)) {
                try {
                    if (currentConn?.signalRepository?.lidMapping?.getPNForLID) {
                        const pn = await currentConn.signalRepository.lidMapping.getPNForLID(sender);
                        if (pn && typeof pn === 'string') {
                            const p = cleanPhoneNumber(getCleanNumber(pn));
                            if (p && p.length >= 10 && p.length <= 13) {
                                mappedSender = p;
                                mappedSenderClean = p;
                                if (!localDB.lidMap) localDB.lidMap = {};
                                localDB.lidMap[cleanSender] = p;
                                localDB.lidMap[p] = cleanSender;
                                saveLocalDB(localDB);
                            }
                        }
                    }
                } catch (_) {}
                if (!mappedSender) {
                    const altJids = [
                        mek.key?.participantAlt,
                        (!isRealGroup ? mek.key?.remoteJidAlt : null)
                    ];
                    for (const alt of altJids) {
                        if (alt && typeof alt === 'string' && alt.endsWith('@s.whatsapp.net')) {
                            const p = cleanPhoneNumber(getCleanNumber(alt));
                            if (p && p.length >= 10 && p.length <= 13) {
                                mappedSender = p;
                                mappedSenderClean = p;
                                if (!localDB.lidMap) localDB.lidMap = {};
                                localDB.lidMap[cleanSender] = p;
                                localDB.lidMap[p] = cleanSender;
                                saveLocalDB(localDB);
                                break;
                            }
                        }
                    }
                }
            }

            const matchesSubList = (list = []) => list.some(item => {
                const c = getCleanNumber(item);
                const cPn = cleanPhoneNumber(c);
                return (c && (c === cleanSender || c === senderCleanPhone || (mappedSender && c === mappedSender) || (mappedSenderClean && c === mappedSenderClean))) ||
                       (cPn && (cPn === cleanSender || cPn === senderCleanPhone || (mappedSender && cPn === mappedSender) || (mappedSenderClean && cPn === mappedSenderClean))) ||
                       item === sender;
            });

            // 1. فحص هل هو المالك الأصلي للبوت الفرعي (لا يمكن تنزيله أبداً)
            if (
                (adminPhone && (cleanSender === adminPhone || senderCleanPhone === adminPhone || (senderAltPn && senderAltPn === adminPhone))) ||
                (adminLocalPhone && (cleanSender === adminLocalPhone || senderCleanPhone === adminLocalPhone || (senderAltPn && senderAltPn === adminLocalPhone))) ||
                (adminLid && (cleanSender === adminLid || sender.startsWith(adminLid))) ||
                (adminJidClean && (cleanSender === adminJidClean || senderCleanPhone === adminJidClean || (senderAltPn && senderAltPn === adminJidClean))) ||
                (mappedSender && (mappedSender === adminPhone || mappedSender === adminLid || mappedSender === adminJidClean || mappedSenderClean === adminPhone || mappedSender === adminLocalPhone)) ||
                (subBotConfig.adminJid && sender === subBotConfig.adminJid)
            ) {
                isSubBotAdmin = true;
                isSubBotMainOwner = true;
                if (sender.endsWith('@lid') || cleanSender.length > 13) {
                    if (!subBotConfig.adminLid || subBotConfig.adminLid !== cleanSender) {
                        subBotConfig.adminLid = cleanSender;
                        if (!Array.isArray(subBotConfig.adminNumbers)) subBotConfig.adminNumbers = [];
                        if (!subBotConfig.adminNumbers.includes(cleanSender)) subBotConfig.adminNumbers.push(cleanSender);
                        if (!subBotConfig.adminNumbers.includes(`${cleanSender}@lid`)) subBotConfig.adminNumbers.push(`${cleanSender}@lid`);
                        
                        const subPhone = subBotConfig.phone || myNumber;
                        const sessionDir = path.join(process.cwd(), 'sessions', 'sub_bots', subPhone);
                        if (fs.existsSync(sessionDir)) {
                            try { fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify(subBotConfig, null, 2), 'utf8'); } catch (_) {}
                        }
                        const reg = loadSubBotsRegistry();
                        if (reg[subPhone]) {
                            reg[subPhone].adminLid = cleanSender;
                            reg[subPhone].adminNumbers = subBotConfig.adminNumbers;
                            saveSubBotsRegistry(reg);
                        }
                        if (adminPhone) {
                            if (!localDB.lidMap) localDB.lidMap = {};
                            localDB.lidMap[adminPhone] = cleanSender;
                            localDB.lidMap[cleanSender] = adminPhone;
                            saveLocalDB(localDB);
                        }
                    }
                }
            }

            if (!isSubBotMainOwner && (sender.endsWith('@lid') || cleanSender.length > 13) && adminPhone) {
                if (localDB.lidMap?.[cleanSender] === adminPhone || localDB.lidMap?.[cleanSender] === adminLocalPhone || localDB.lidMap?.[adminPhone] === cleanSender) {
                    isSubBotAdmin = true;
                    isSubBotMainOwner = true;
                } else {
                    // فحص مباشر من الذاكرة أو من خوادم واتساب عند استخدام رقم حج مختلف عبر @lid
                    let resolvedAdminLid = '';
                    try {
                        if (currentConn?.signalRepository?.lidMapping?.getLIDForPN) {
                            const lidRes = await currentConn.signalRepository.lidMapping.getLIDForPN(`${adminPhone}@s.whatsapp.net`);
                            if (lidRes) resolvedAdminLid = String(lidRes).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                        }
                    } catch (_) {}
                    if (!resolvedAdminLid && !subBotConfig._adminLidLookupTried && typeof currentConn?.onWhatsApp === 'function') {
                        subBotConfig._adminLidLookupTried = true;
                        try {
                            const waCheck = await Promise.race([
                                currentConn.onWhatsApp(`${adminPhone}@s.whatsapp.net`).catch(() => null),
                                new Promise(resolve => setTimeout(() => resolve(null), 3000))
                            ]);
                            if (waCheck?.[0]?.lid) {
                                resolvedAdminLid = String(waCheck[0].lid).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                            }
                        } catch (_) {}
                    }
                    if (resolvedAdminLid && resolvedAdminLid === cleanSender) {
                        isSubBotAdmin = true;
                        isSubBotMainOwner = true;
                        subBotConfig.adminLid = cleanSender;
                        if (!Array.isArray(subBotConfig.adminNumbers)) subBotConfig.adminNumbers = [];
                        if (!Array.isArray(subBotConfig.subMainHajjUsers)) subBotConfig.subMainHajjUsers = [];
                        for (const val of [cleanSender, `${cleanSender}@lid`, adminPhone]) {
                            if (val && !subBotConfig.adminNumbers.includes(val)) subBotConfig.adminNumbers.push(val);
                            if (val && !subBotConfig.subMainHajjUsers.includes(val)) subBotConfig.subMainHajjUsers.push(val);
                        }
                        const subPhone = subBotConfig.phone || myNumber;
                        const sessionDir = path.join(process.cwd(), 'sessions', 'sub_bots', subPhone);
                        if (fs.existsSync(sessionDir)) {
                            try { fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify(subBotConfig, null, 2), 'utf8'); } catch (_) {}
                        }
                        const reg = loadSubBotsRegistry();
                        if (reg[subPhone]) {
                            reg[subPhone].adminLid = cleanSender;
                            reg[subPhone].adminNumbers = subBotConfig.adminNumbers;
                            reg[subPhone].subMainHajjUsers = subBotConfig.subMainHajjUsers;
                            saveSubBotsRegistry(reg);
                        }
                        if (!localDB.lidMap) localDB.lidMap = {};
                        localDB.lidMap[adminPhone] = cleanSender;
                        localDB.lidMap[cleanSender] = adminPhone;
                        saveLocalDB(localDB);
                    }
                }
            }

            // 2. فحص هل هو حج أساسي مرفوع في البوت الفرعي أم حج فرعي/مساعد
            if (!isSubBotMainOwner) {
                if (matchesSubList(subMainHajjs)) {
                    isSubBotAdmin = true;
                    isSubBotMainHajj = true;
                } else if (matchesSubList(subHajjs)) {
                    isSubBotHajj = true;
                } else if (matchesSubList(adminNumbers) && !isAbsoluteOwner) {
                    // بقايا قديمة من adminNumbers تُعامل كحج فرعي فقط ولا تمنح صلاحية المالك الأصلي
                    isSubBotHajj = true;
                }
            }
        }

        // الحج الرئيسي لهذا البوت بالتحديد: فصل دقيق بين البوت الأساسي والبوتات الفرعية والحج الفرعي vs الأساسي
        let isMainHajj = false;
        let isAssistantHajj = false;

        if (currentConn.isSubBot) {
            isMainHajj = isAbsoluteOwner || isSubBotMainOwner || isSubBotMainHajj;
            isAssistantHajj = !isMainHajj && isSubBotHajj;
        } else {
            isMainHajj = isAbsoluteOwner || isUserInList(sender, localDB.mainHajjUsers);
            isAssistantHajj = !isMainHajj && isUserInList(sender, localDB.hajjUsers);
        }
        const isHajj = isMainHajj || isAssistantHajj;
        const isBotOwner = currentConn.isSubBot 
            ? (isAbsoluteOwner || isSubBotMainOwner || isSubBotMainHajj)
            : isAbsoluteOwner;

        // فحص إشراف المرسل داخل المجموعة
        let isSenderAdmin = false;
        if (isRealGroup) {
            try {
                const groupMeta = await getCachedGroupMetadata(currentConn, from);
                if (groupMeta && Array.isArray(groupMeta.participants)) {
                    const adminUser = groupMeta.participants.find(p => {
                        const pNum = getCleanNumber(p.id);
                        const pLid = p.lid ? getCleanNumber(p.lid) : '';
                        return (p.admin === 'admin' || p.admin === 'superadmin') && Boolean(cleanSender) && (
                            (pNum && pNum === cleanSender) || 
                            (pLid && pLid === cleanSender) || 
                            (localDB.lidMap?.[cleanSender] && localDB.lidMap[cleanSender] === pNum)
                        );
                    });
                    if (adminUser) isSenderAdmin = true;
                }
            } catch (_) {}
        }
        
        const botCallName = subBotConfig?.callName || currentConn.callName || '';
        const normalizedCallName = normalizeArabic((botCallName || '').toLowerCase().trim());
        const currentLowerName = (botName || 'شادو').toLowerCase().trim();
        const normalizedBotName = normalizeArabic(currentLowerName);

        mek.isSuperAdmin = isBotOwner;
        mek.botName = botName;
        mek.callName = botCallName;
        mek.isSubBotAdmin = isSubBotAdmin;
        mek.isSubBotMainOwner = isSubBotMainOwner;
        mek.isSubBotMainHajj = isSubBotMainHajj;
        mek.isSubBotHajj = isSubBotHajj;
        mek.isBotOwner = isBotOwner;
        mek.isSenderAdmin = isSenderAdmin;
        currentConn.botName = botName;
        currentConn.callName = botCallName;
        currentConn.isSubBot = Boolean(subBotConfig);
        currentConn.subBotConfig = subBotConfig;

        // ⏱️ دالة التوقيت المضبوطة للحماية من حظر واتساب (مخففة ثانية لسرعة الاستجابة)
        const respondWithStrictTiming = async (reactChar, actionFunction) => {
            await delay(2000);
            try {
                if (reactChar) await currentConn.sendMessage(from, { react: { text: reactChar, key: mek.key } }).catch(() => {});
            } catch (e) {}
            await delay(2500);
            try {
                await actionFunction();
            } catch (err) {
                console.error('❌ [Auto-Reply] خطأ في إرسال الرد، جاري إعادة المحاولة:', err?.message || err);
                try {
                    await delay(1000);
                    await actionFunction();
                } catch (retryErr) {
                    console.error('❌ [Auto-Reply] فشلت إعادة المحاولة:', retryErr?.message || retryErr);
                }
            }
        };

        // 🔑 المعرف الثابت الموحد للبوت وللجروب
        const botIdKey = currentConn.isSubBot 
            ? (cleanPhoneNumber(subBotConfig?.phone || currentConn.subBotPhone || myNumber) || 'sub') 
            : 'main_bot';
        const roomKey = `${botIdKey}_${from}`;

        // 👑 تحديد المسموح له بالتحكم بالنوم والصمت (نام / اصحي / اسكت):
        // في البوت الأساسي: الحج شادو الأصلي فقط
        // في البوت الفرعي: الحج شادو الأصلي أو الحج الأساسي صاحب البوت الفرعي فقط
        const isSleepOwner = currentConn.isSubBot
            ? (isAbsoluteOwner || isSubBotMainOwner || isSubBotMainHajj)
            : isAbsoluteOwner;

        // 🤖 إعداد هويات وأسماء هذا البوت والبوتات الأخرى في النظام لعزلها وفصلها
        const myNames = [normalizedBotName];
        if (normalizedCallName) myNames.push(normalizedCallName);
        if (!currentConn.isSubBot) {
            myNames.push('شادو');
        }

        const subBotsRegistry = loadSubBotsRegistry();
        const otherBotNames = [];
        const otherCallNames = [];
        const allOtherBotNumbers = new Set();
        const mainBotNumber = '201229409956';

        if (currentConn.isSubBot) {
            allOtherBotNumbers.add(mainBotNumber);
            otherBotNames.push('شادو');
            otherCallNames.push('شادو');
        }

        for (const [p, info] of Object.entries(subBotsRegistry)) {
            const cleanP = p.replace(/[^0-9]/g, '');
            if (cleanP && !thisBotIdentities.has(cleanP)) {
                allOtherBotNumbers.add(cleanP);
                if (info.phone) allOtherBotNumbers.add(info.phone.replace(/[^0-9]/g, ''));
                if (info.botName) otherBotNames.push(normalizeArabic(info.botName.toLowerCase().trim()));
                if (info.callName) otherCallNames.push(normalizeArabic(info.callName.toLowerCase().trim()));
            }
        }

        // 💤 فحص الحالة الحالية (صمت / نوم) قبل تنفيذ أي أمر جديد
        const allGroupsMuteKey = `${botIdKey}__ALL_GROUPS__`;
        const rawRoomMute = botMuteMap.get(roomKey) || null;
        const rawAllGroupsMute = botMuteMap.get(allGroupsMuteKey) || null;
        const isAllGroupsMuted = Boolean(rawAllGroupsMute);
        const isCurrentRoomSleeping = botSleepMap.get(roomKey) || false;
        const activeMuteModeRaw = rawRoomMute || (isRealGroup ? rawAllGroupsMute : null);
        const activeMuteMode = activeMuteModeRaw === true ? 'all' : (activeMuteModeRaw || null);

        // 🤫 [أمر اسكت الانتقائي: اسكت ما عدا انا | اسكت ما عدا انا والحجوج | اسكت ما عدا انا والمشرفين (للجروب الحالي أو لكل الجروبات)]
        const selectiveMuteMatch = normalizedBody.match(
            /^(?:اسكت|اسكتي|اخرس|اخرسي|صمت)(?:\s+(?:في\s+)?(?:كل|جميع)\s+(?:ال)?(?:جروبات|قروبات|رومات|مجموعات))?\s+(?:ما\s*عدا|معدا|الا|إلا)\s+(.+)$/i
        );
        if (selectiveMuteMatch) {
            const targetScopeAllGroups = /(?:كل|جميع)\s+(?:ال)?(?:جروبات|قروبات|رومات|مجموعات)/i.test(normalizedBody);
            const exceptPart = (selectiveMuteMatch[1] || '').trim();
            let selectiveMode = null;
            if (/(?:مشرفين|المشرفين|مشرف|ادمن|الادمن|ادمنيه|الادمنيه)/i.test(exceptPart)) {
                selectiveMode = 'except_admins';
            } else if (/(?:حجوج|الحجوج|حجاج|الحجاج|الحج|حج)/i.test(exceptPart)) {
                selectiveMode = 'except_hajj';
            } else if (/(?:انا|أنا|صاحب\s*البوت|المالك|نفسي|ليا)/i.test(exceptPart)) {
                selectiveMode = 'except_owner';
            }

            if (selectiveMode) {
                if (!isSleepOwner && !mek.key?.fromMe) {
                    if (isRealGroup) return;
                    await respondWithStrictTiming('❌', async () => {
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج وأصحاب البوت فقط! 👑' }, { quoted: mek });
                    });
                    return;
                }

                const masterTitle = isAbsoluteOwner ? 'يا حاج شادو يا غالي يا كبير' : 'يا صاحب البوت';
                const targetKey = targetScopeAllGroups ? allGroupsMuteKey : roomKey;
                const placeLabel = targetScopeAllGroups ? 'كل الجروبات' : (isRealGroup ? 'هذا الجروب' : 'هذه المحادثة الخاصة');
                setRoomMute(targetKey, selectiveMode);

                const modeDesc = selectiveMode === 'except_owner'
                    ? 'سكت البوت عن الجميع *ما عدا صاحب البوت والحج الأساسي فقط* 👑'
                    : selectiveMode === 'except_hajj'
                        ? 'سكت البوت عن الجميع *ما عدا صاحب البوت والحجوج فقط* 👑⚔️'
                        : 'سكت البوت عن الأعضاء فقط، *ويستجيب للمشرفين والحجوج وصاحب البوت* 🛡️👑';

                await respondWithStrictTiming('🤫', async () => {
                    await currentConn.sendMessage(from, {
                        text: `🤫 *أمرك ${masterTitle}! تم تفعيل الصمت الانتقائي لبوت (${botName}) في ${placeLabel}.*\n✅ ${modeDesc}\n💡 لإعادة تشغيل البوت للجميع أرسل: *(اتكلم)* أو *(اكلم)* أو *(اصحي)*.`
                    }, { quoted: mek });
                });
                return;
            }
        }

        // 🤫 [أمر اسكت / اتكلم في كل الجروبات (يعمل في الخاص أو أي جروب ويسكت/يشغل البوت في كل الجروبات)]
        const isAllGroupsMuteCmd = /^(?:اسكت|اسكتي|اخرس|اخرسي|صمت)\s+(?:في\s+)?(?:كل|جميع)\s+(?:ال)?(?:جروبات|قروبات|رومات|مجموعات)$/i.test(normalizedBody);
        const isAllGroupsUnmuteCmd = /^(?:اتكلم|اتكلمي|اكلم|اكلمي|اصحي|اصحى|اصحا|صحي|شغل|شغلي|تشغيل|فك\s*صمت|فك\s*كتم|الغاء\s*صمت)\s+(?:في\s+)?(?:كل|جميع)\s+(?:ال)?(?:جروبات|قروبات|رومات|مجموعات)$/i.test(normalizedBody);

        if (isAllGroupsMuteCmd || isAllGroupsUnmuteCmd) {
            if (!isSleepOwner && !mek.key?.fromMe) {
                if (isRealGroup) return;
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج وأصحاب البوت فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            const masterTitle = isAbsoluteOwner ? 'يا حاج شادو يا غالي يا كبير' : 'يا صاحب البوت';
            if (isAllGroupsMuteCmd) {
                setRoomMute(allGroupsMuteKey, 'all');
                await respondWithStrictTiming('🤫', async () => {
                    await currentConn.sendMessage(from, {
                        text: `🤫 *أمرك ${masterTitle}! تم كتم صوت بوت (${botName}) بالكامل في كل الجروبات بنجاح.* 🤐\nلن يرد البوت في أي جروب نهائياً (ويظل شغالاً معك في الخاص).\n💡 لإعادة تشغيله في كل الجروبات أرسل هنا أو في أي جروب: *(اتكلم في كل الجروبات)* أو *(اصحي في كل الجروبات)*.`
                    }, { quoted: mek });
                });
                return;
            }

            // فك الصمت عن كل الجروبات (بما فيها أي جروب تم كتمه فردياً لهذا البوت)
            botMuteMap.delete(allGroupsMuteKey);
            const prefix = `${botIdKey}_`;
            for (const key of Array.from(botMuteMap.keys())) {
                if (key.startsWith(prefix) && key.endsWith('@g.us')) {
                    botMuteMap.delete(key);
                }
            }
            clearRoomState(allGroupsMuteKey);
            if (isRealGroup) clearRoomState(roomKey);

            await respondWithStrictTiming('⚡', async () => {
                await currentConn.sendMessage(from, {
                    text: `⚡ *صباح الفل ${masterTitle}! تم فك الصمت وتشغيل بوت (${botName}) في كل الجروبات وعاد للعمل بكامل طاقته!* 🚀🔥`
                }, { quoted: mek });
            });
            return;
        }

        // 🎮 [أوامر التحكم الشاملة: وقف / شغل / نام / اصحي / اسكت / اتكلم مع التخصيص بالاسم وعزل البوتات]
        const ctrlAction = parseControlAction(normalizedBody, myNames, [...otherBotNames, ...otherCallNames]);

        // 🤫 حساب هل المرسل الحالي ممنوع من التحدث مع البوت حسب وضع الصمت (all / except_owner / except_hajj / except_admins)
        let isCurrentRoomMuted = false;
        if (activeMuteMode) {
            if (activeMuteMode === 'all') {
                isCurrentRoomMuted = true;
            } else if (activeMuteMode === 'except_owner') {
                isCurrentRoomMuted = !(isSleepOwner || isAbsoluteOwner || mek.key?.fromMe);
            } else if (activeMuteMode === 'except_hajj') {
                isCurrentRoomMuted = !(isSleepOwner || isAbsoluteOwner || isHajj || mek.key?.fromMe);
            } else if (activeMuteMode === 'except_admins') {
                if (isSleepOwner || isAbsoluteOwner || isHajj || mek.key?.fromMe) {
                    isCurrentRoomMuted = false;
                } else if (isRealGroup) {
                    let senderIsAdmin = false;
                    try {
                        const gMeta = await getCachedGroupMetadata(currentConn, from);
                        if (gMeta?.participants) {
                            const sNum = getCleanNumber(mek.key?.participantAlt || sender);
                            const sLid = getCleanNumber(sender);
                            senderIsAdmin = gMeta.participants.some(p => {
                                if (!p.admin) return false;
                                const pNum = getCleanNumber(p.phoneNumber || p.id);
                                const pLid = getCleanNumber(p.id);
                                return (sNum && (pNum === sNum || pLid === sNum)) || (sLid && (pNum === sLid || pLid === sLid));
                            });
                        }
                    } catch (_) {}
                    isCurrentRoomMuted = !senderIsAdmin;
                } else {
                    isCurrentRoomMuted = true;
                }
            }
        }

        // 🤫 إذا كان البوت مكتوماً للمرسل الحالي: لا يفتح إلا بأمر إيقاظ/اتكلم/اكلم من المالك أو الحج
        if (isCurrentRoomMuted) {
            const isUnmuteWakeCmd = Boolean(
                ctrlAction &&
                ctrlAction.action === 'wake' &&
                ctrlAction.target !== 'other' &&
                (isSleepOwner || mek.key?.fromMe)
            );
            if (!isUnmuteWakeCmd) {
                return;
            }
        }

        if (ctrlAction) {
            // لو الأمر موجه لبوت آخر بالتحديد (مثلاً: وقف روما، وبوتنا شادو)، يتجاهله بصمت تام!
            if (ctrlAction.target === 'other') {
                return;
            }

            // فحص الصلاحية: الحج شادو أو صاحب البوت المصرح له
            if (!isSleepOwner && !mek.key?.fromMe) {
                if (isRealGroup) return; // صامت في الجروبات لعدم الإزعاج
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج وأصحاب البوت فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            const masterTitle = isAbsoluteOwner ? 'يا حاج شادو يا غالي يا كبير' : 'يا صاحب البوت';
            const placeName = isRealGroup ? 'هذا الجروب' : 'هذه المحادثة الخاصة';

            if (ctrlAction.action === 'stop') {
                if (ctrlAction.target === 'all' && isAbsoluteOwner) {
                    setRoomSleep(roomKey);
                    setRoomSleep(`main_bot_${from}`);
                    for (const p of Object.keys(subBotsRegistry)) {
                        const cp = cleanPhoneNumber(p);
                        if (cp) setRoomSleep(`${cp}_${from}`);
                    }
                    await respondWithStrictTiming('💤', async () => {
                        await currentConn.sendMessage(from, { 
                            text: `💤 *أمرك ${masterTitle}! تم إيقاف جميع البوتات في ${placeName} بنجاح.* 🌙\nجميع البوتات الآن متوقفة وصامتة تماماً في هذا الجروب.\n💡 لتشغيلها مجدداً أرسل: *(شغل الكل)* أو *(اصحي الكل)*.` 
                        }, { quoted: mek });
                    });
                    return;
                } else {
                    setRoomSleep(roomKey);
                    await respondWithStrictTiming('💤', async () => {
                        await currentConn.sendMessage(from, { 
                            text: `💤 *أمرك ${masterTitle}! تم إيقاف بوت (${botName}) في ${placeName} بنجاح.* 🌙\nالبوت الآن متوقف وصامت تماماً في هذا الجروب ولن يرد على أي رسالة.\n💡 لتشغيله مجدداً أرسل: *(شغل ${botName})* أو *(شغل)* أو *(اصحي).*` 
                        }, { quoted: mek });
                    });
                    return;
                }
            }

            if (ctrlAction.action === 'mute') {
                if (ctrlAction.target === 'all' && isAbsoluteOwner) {
                    setRoomMute(roomKey);
                    setRoomMute(`main_bot_${from}`);
                    for (const p of Object.keys(subBotsRegistry)) {
                        const cp = cleanPhoneNumber(p);
                        if (cp) setRoomMute(`${cp}_${from}`);
                    }
                } else {
                    setRoomMute(roomKey);
                }
                await respondWithStrictTiming('🤫', async () => {
                    await currentConn.sendMessage(from, { 
                        text: `🤫 *أمرك ${masterTitle}! تم كتم صوت بوت (${botName}) بالكامل في ${placeName} فقط.* 🤐\nلن يستجيب لأي شخص أو أي رسالة نهائياً حتى ترسل: *(اتكلم)* هنا.` 
                    }, { quoted: mek });
                });
                return;
            }

            if (ctrlAction.action === 'wake') {
                if (ctrlAction.target === 'all' && isAbsoluteOwner) {
                    clearRoomState(roomKey);
                    clearRoomState(`main_bot_${from}`);
                    for (const p of Object.keys(subBotsRegistry)) {
                        const cp = cleanPhoneNumber(p);
                        if (cp) clearRoomState(`${cp}_${from}`);
                    }
                    await respondWithStrictTiming('⚡', async () => {
                        await currentConn.sendMessage(from, { 
                            text: `⚡ *صباح الفل ${masterTitle}! تم تشغيل جميع البوتات في ${placeName} وعادت للعمل بكامل طاقتها للجميع!* 🚀🔥` 
                        }, { quoted: mek });
                    });
                    return;
                } else {
                    const wasSleeping = botSleepMap.get(roomKey) || false;
                    const wasMuted = (botMuteMap.get(roomKey) || false) || (isRealGroup && isAllGroupsMuted);
                    clearRoomState(roomKey);
                    if (isRealGroup && isAllGroupsMuted) {
                        clearRoomState(allGroupsMuteKey);
                    }

                    await respondWithStrictTiming('⚡', async () => {
                        if (wasSleeping || wasMuted) {
                            await currentConn.sendMessage(from, { 
                                text: `⚡ *صباح الفل ${masterTitle}! تم تشغيل بوت (${botName}) في ${placeName} وعاد للعمل بكامل طاقته للجميع!* 🚀🔥` 
                            }, { quoted: mek });
                        } else {
                            await currentConn.sendMessage(from, { 
                                text: `⚡ *بوت (${botName}) مستيقظ وشغال بالفعل وبكامل طاقته ${masterTitle}!* 🚀🔥` 
                            }, { quoted: mek });
                        }
                    });
                    return;
                }
            }
        }

        // 💤 فحص الإيقاف والصمت التام في هذا الجروب
        if (isCurrentRoomSleeping || isCurrentRoomMuted) {
            // البوت متوقف/نائم في هذا الجروب تماماً
            // يصمت صمتاً تاماً عن الجميع بدون استثناء (حتى صاحب البوت والحج)
            // لكي يستطيع الحج إيقاف بوت وتشغيل بوت آخر في نفس الجروب بدون أي تضارب أو ردود مزدوجة!
            return;
        }

        // ⏰ فحص توقيت الاستيقاظ لهذا الجروب: تجاهل الرسائل القديمة الأقدم من لحظة الاستيقاظ (مع سماحية 10 ثوانٍ لفارق الساعة)
        const lastWakeTime = botWakeTimeMap.get(roomKey);
        if (lastWakeTime && !isSleepOwner) {
            const mTime = getMsgTimestamp(mek);
            if (mTime > 0 && mTime < (lastWakeTime - 10)) {
                return;
            }
        }

        // 🚫 فحص حظر المستخدم
        if (isUserBanned([sender, mek.key?.participantAlt, mek.key?.remoteJidAlt, mek._pollVoterJid].filter(Boolean), localDB, currentConn) && !isAbsoluteOwner) return;

        // 🌍 إذا كانت لغة البوت مضبوطة على لغة غير العربية والمستخدم كتب أمر بتلك اللغة -> نحوله لأمر البوت الحقيقي تلقائياً
        const activeBotLang = getBotLanguage(currentConn);
        if (!activeBotLang.code.startsWith('ar') && !/^(?:language|lang|اوامر|منيو|لغة|لغه)(\s|$)/i.test(normalizedBody)) {
            const mappedForeignCmd = await translateIncomingForeignCommand(body, activeBotLang.code);
            if (mappedForeignCmd) {
                body = mappedForeignCmd;
                textLower = mappedForeignCmd.toLowerCase().trim();
                normalizedBody = normalizeArabic(textLower);
                if (mek.message?.imageMessage) {
                    mek = { ...mek, message: { ...mek.message, imageMessage: { ...mek.message.imageMessage, caption: mappedForeignCmd } }, text: mappedForeignCmd };
                } else if (mek.message?.videoMessage) {
                    mek = { ...mek, message: { ...mek.message, videoMessage: { ...mek.message.videoMessage, caption: mappedForeignCmd } }, text: mappedForeignCmd };
                } else if (mek.message?.extendedTextMessage) {
                    mek = { ...mek, message: { ...mek.message, extendedTextMessage: { ...mek.message.extendedTextMessage, text: mappedForeignCmd } }, text: mappedForeignCmd };
                } else {
                    mek = { ...mek, message: { ...mek.message, conversation: mappedForeignCmd }, text: mappedForeignCmd };
                }
            }
        }

        // 🧠⚡ [توجيه الطلبات الطبيعية والذكاء الاصطناعي باسم البوت مباشرة: "شادو انت بتعمل اي" / "ايس اعملي ده استيكر صوت" / "شادو هاتلي اغنية كذا"]
        let pendingBotNameAiQuestion = null;
        try {
            const botTriggerNames = [];
            if (botName && botName.trim().length >= 2) botTriggerNames.push(botName.trim());
            if (botCallName && botCallName.trim().length >= 2) botTriggerNames.push(botCallName.trim());
            if (!currentConn.isSubBot) botTriggerNames.push('شادو');
            const uniqueBotTriggerNames = Array.from(new Set(botTriggerNames.map(n => normalizeArabic(n.toLowerCase()).trim()).filter(n => n.length >= 2)));

            if (!mek._fromAiExec && uniqueBotTriggerNames.length > 0 && normalizedBody.length > 2) {
                const escapedBotNames = uniqueBotTriggerNames
                    .sort((a, b) => b.length - a.length)
                    .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                    .join('|');
                const botPrefixRx = new RegExp(`^(?:يا\\s+)?(?:${escapedBotNames})(?:[\\s,،:؛!؟]+)+([\\s\\S]+)$`, 'i');
                const normPrefixMatch = normalizedBody.match(botPrefixRx);

                if (normPrefixMatch && normPrefixMatch[1]) {
                    const restNorm = normPrefixMatch[1].trim();
                    // استخراج النص الأصلي (بالروابط والإنجليزي بدون تعديل) بعد اسم البوت
                    const rawEscaped = Array.from(new Set(botTriggerNames.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).join('|');
                    const rawPrefixMatch = body.trim().match(new RegExp(`^(?:يا\\s+)?(?:${rawEscaped})(?:[\\s,،:؛!؟]+)+([\\s\\S]+)$`, 'i'));
                    const restRaw = (rawPrefixMatch?.[1] || restNorm).trim();

                    // تجاهل الشتائم فقط هنا (عشان البوت قليل الأدب يرد عليها بالنظام الخاص بيها)، أما التحيات زي "شادو عامل اي" فيرد عليها الـ AI بودّ!
                    const isRestCurse = PRECOMPILED_CURSE_SET.has(normalizeArabic(_collapseCurseText(restNorm))) || PRECOMPILED_CURSE_REGEX.test(restNorm);

                    if (!isRestCurse && restRaw.length >= 2) {
                        const isAskingHowOrWhat = /(?:استخدمو?\s*ازاي|ازاي\s*(?:استخدم|اعمل|اشغل|انصب)|شرح\s*امر|يعني\s*اي|بتعمل\s*اي|بتعرف\s*تعمل|ايه\s*اوامر|اوامرك|وظيفتك|مهامك)/i.test(restNorm);

                        const resolveNaturalBotCommand = (rawText, normText) => {
                            if (isAskingHowOrWhat) return null;

                            // 0. إزالة المقدمات التمهيدية العامية المصرية (مثل: عايزك / ممكن / لو سمحت / بالله عليك / يسطا / بص / طب)
                            const fillerPrefixRx = /^(?:بص|بقولك\s*ايه?|طب|طيب|لو\s*سمحت|لو\s*تكرمت|ممكن|تقدر|ينفع|عايزك|عاوزك|محتاجك|ياريت|يا\s*ريت|بالله\s*عليك|بعد\s*اذنك|ابوس\s*ايدك|يا\s*(?:صاحبي|برنس|اسطا|غالي|حب|بطل|معلم|كبير|باشا)|يسطا|بسرعه|فورا|دلوقتي|حالا)[\s,،:؛!؟]+/i;
                            const fillerSuffixRx = /[\s,،:؛!؟]+(?:لو\s*سمحت|لو\s*تكرمت|بالله\s*عليك|بعد\s*اذنك|بسرعه|فورا|دلوقتي|حالا|يا\s*(?:صاحبي|برنس|اسطا|غالي|حب|بطل|معلم)|يسطا|من\s*فضلك)+$/i;

                            let cleanRaw = rawText.trim();
                            let cleanNorm = normText.trim();
                            for (let i = 0; i < 4; i++) {
                                const nextNorm = cleanNorm.replace(fillerPrefixRx, '').trim();
                                if (nextNorm === cleanNorm || nextNorm.length < 2) break;
                                const strippedWords = cleanNorm.split(/\s+/).length - nextNorm.split(/\s+/).length;
                                cleanNorm = nextNorm;
                                if (strippedWords > 0) {
                                    const rawTokens = cleanRaw.split(/\s+/);
                                    cleanRaw = rawTokens.slice(strippedWords).join(' ').trim() || cleanRaw;
                                }
                            }
                            const trimmedNorm = cleanNorm.replace(fillerSuffixRx, '').trim();

                            // 1. أوامر مباشرة مكتوبة بعد اسم البوت (مثل: شادو سجل رد كذا / ايس اغنية كذا / شادو لغة انجليزي / شادو لينك)
                            const directCmdRx = /^(?:لغه|لغة|تغيير\s*اللغه|تغيير\s*اللغة|language|lang|سجل\s*رد|تسجيل\s*رد|الغاء\s*سجل\s*رد|مسح\s*سجل\s*رد|حذف\s*سجل\s*رد|استيكر|ستيكر|ملصق|تركيب\s*صوت|ركب\s*صوت|دمج\s*صوت|سرقه|سرقة|اغنيه|شغل|انطق|صوره|بروف|بروفايل|بطاقتي|سجل|خط|تحويل|ترجمه|قران|مواقيت\s*الصلاه|صوت\s*الاذان|محذوف|محزوف|تغيير\s*خلفيه|تغيير\s*بروفايل|منيو|اوامر|اكس\s*او|بكاسه|كوره|احزر|رتب|بازل|افلام|صراحه|زواج|تحدي|عواصم|فكك|قنبله|قنبلة|شرح\s*قنبله|توب|المتصدرين|يومي|عمل|برات|تاثير|تأثير|لصوره|لصورة|لصوت|متشات|ماتشات|مباريات|طقس|الطقس|الجو|عمله|عملة|اختصار|باركود|مشغول|افك|بنج|اسماء\s*الله|حكمه|حكمة|قفل|فتح|طرد|كتم|فك\s*كتم|المكتومين|حذف|احذف|منشن|مخفي|راقب|فك\s*راقب|المراقبين|تنضيف\s*الروم|تنظيف\s*الروم|حمايه\s*الجروب|تنبيه|الغي\s*التنبيهات|صفر\s*التنبيهات|رفع\s*تنبيه|نزل\s*تنبيه|رفع\s*ادمن|نزل\s*ادمن|ترقيه|تنزيل|رفع\s*حج|نزل\s*حج|حظر\s*مستخدم|فك\s*حظر\s*مستخدم|تعديل|تفعيل\s*الترحيب|الغاء\s*الترحيب|وقف\s*مسلم|تشغيل\s*مسلم|لينك|اللينك|رابط|الرابط|عدد\s*الناس|معلومات\s*الروم|اقبل\s*طلبات|وقف\s*طلبات|لاست\s*ركوست|قول|ادخل|غادر|الغاء\s*تنصيب|اذاعه|ازاعه|اسكت|اتكلم|اكلم)(\s|$)/i;
                            if (directCmdRx.test(cleanNorm)) return cleanRaw;

                            // 2. طلبات طبيعية بالعامية المصرية -> تحويلها للأمر الفعلي فوراً (0ms)
                            // اللغة
                            const langChangeM = cleanRaw.match(/(?:ت?غير|ت?غيّر|غيرلي|غيّرلي|ت?خلي|خلّي|ت?حول|حوّل|ت?بدل|ت?رجع|رجّع|اتكلم|تكلم)\s*(?:لي\s*)?(?:لغ[هة]\s*)?(?:ال)?بوت(?:\s*(?:الي|إلى|لـ|ل|ب|باللغ[هة]|للغ[هة]|بلغة|لغه|لغة))?\s+(.+)$/i)
                                || cleanRaw.match(/(?:ت?غير|ت?غيّر|غيرلي|غيّرلي|ت?خلي|ت?حول)\s*(?:ال)?لغ[هة]\s*(?:ال)?(?:بوت\s*)?(?:الي|إلى|لـ|ل|ب)?\s+(.+)$/i);
                            if (langChangeM?.[1]) return `لغة ${langChangeM[1].trim()}`;

                            // سجل رد الخاص
                            const saveReplyM = cleanRaw.match(/(?:ت?سجل|سجلي|سجلهولي|ت?عمل|اعملي|ت?حط|حطلي)\s*(?:لي\s*)?(?:ال)?رد(?:\s*التلقائي|\s*في\s*الخاص|\s*خاص)?\s*[:\-]?\s*([\s\S]+)$/i);
                            if (saveReplyM?.[1]) return `سجل رد ${saveReplyM[1].trim()}`;
                            if (/(?:ت?مسح|امسح|ت?حذف|احذف|ت?لغي|الغي|الغاء|ت?شيل|شيل)\s*(?:سجل\s*)?(?:ال)?رد(?:\s*التلقائي)?/i.test(trimmedNorm)) return 'الغاء سجل رد';

                            // تغيير اسم البوت / البروفايل / الخلفية
                            const renameM = cleanRaw.match(/(?:ت?غير|ت?غيّر|ت?عدل|عدلي|ت?خلي)\s*اسمك\s*(?:الي|إلى|لـ|ل|ب)?\s+(.+)$/i);
                            if (renameM?.[1]) return `تعديل ${renameM[1].trim()}`;
                            if (/(?:ت?غير|ت?غيّر|ت?عدل|ت?بدل)\s*(?:صور[هة]|صورة)?\s*(?:ال)?بروفايل(?:ك)?/i.test(trimmedNorm)) return 'تغيير بروفايل';
                            if (/(?:ت?غير|ت?غيّر|ت?عدل|ت?بدل)\s*(?:خلفي[هة]|صور[هة])\s*(?:ال)?(?:جروب|قروب|روم)/i.test(trimmedNorm)) return 'تغيير خلفية';

                            // السكوت والكلام (شامل الأوضاع الانتقائية)
                            if (/(?:اسكت|تسكت|اقفل\s*بوقك)\s*(?:في\s*)?كل\s*(?:ال)?جروبات/i.test(trimmedNorm)) return 'اسكت في كل الجروبات';
                            if (/(?:اتكلم|تتكلم|اصحي|صحصح)\s*(?:في\s*)?كل\s*(?:ال)?جروبات/i.test(trimmedNorm)) return 'اتكلم في كل الجروبات';
                            if (/(?:اسكت|تسكت)\s*ما\s*عدا\s*انا\s*و(?:ال)?مشرفين/i.test(trimmedNorm)) return 'اسكت ما عدا انا والمشرفين';
                            if (/(?:اسكت|تسكت)\s*ما\s*عدا\s*انا\s*و(?:ال)?حجوج/i.test(trimmedNorm)) return 'اسكت ما عدا انا والحجوج';
                            if (/(?:اسكت|تسكت)\s*ما\s*عدا\s*انا/i.test(trimmedNorm)) return 'اسكت ما عدا انا';

                            // رابط / لينك الجروب (يدعم: هاتلي اللينك / عايزك تجبلي اللينك / ابعت رابط الجروب / اللينك بتاع الروم...)
                            if (/(?:هات|هاتلي|جيب|جيبلي|تجيب|تجيبلي|تجب|تجبلي|ابعت|ابعتلي|ابعتلنا|اديني|ادينا|طلع|طلعلي|وريني)?\s*(?:ال)?(?:لينك|رابط)(?:\s*(?:بتاع|دعوه|دعوة)?\s*(?:ال)?(?:جروب|قروب|روم|مجموعه))?$/i.test(trimmedNorm)
                                || /^(?:ال)?(?:لينك|رابط)\s*(?:بتاع\s*)?(?:ال)?(?:جروب|قروب|روم|مجموعه)$/i.test(trimmedNorm)) {
                                return 'لينك';
                            }

                            // إدارة الجروب (قفل / فتح / طرد / كتم / أدمن / حذف / حماية / ترحيب / تنبيه / حظر / مراقبة / تنضيف / طلبات / مسلم)
                            if (/(?:اقفل|اقفلي|اقفلهولي|تقفل|تقفللي|تقفلهولي|قفل|قفلي)\s*(?:ال)?(?:جروب|قروب|روم|شات)(?:\s|$)/i.test(trimmedNorm)) return 'قفل الجروب';
                            if (/(?:افتح|افتحلي|افتحهولي|تفتح|تفتحلي|تفتحهولي|فتح|فتحي)\s*(?:ال)?(?:جروب|قروب|روم|شات)(?:\s|$)/i.test(trimmedNorm)) return 'فتح الجروب';
                            if (/(?:نضف|نضفلي|تنضف|تنضفلي|نظف|نظفلي|تنظف|تنظفلي|تنضيف|تنظيف)\s*(?:ال)?(?:جروب|قروب|روم|شات)(?:\s|$)/i.test(trimmedNorm)) return 'تنضيف الروم';
                            if (/^(?:اطرد|تطرد|طرد|خرّج|خرج|تخرج|شيل\s*ده|طلع\s*ده)\b/i.test(trimmedNorm)) return 'طرد';
                            if (/^(?:ارفع|ترفع|رقيه|رقي|ترقي|خليه|خلي\s*ده)\s*(?:ادمن|مشرف|الادمن)/i.test(trimmedNorm)) return 'رفع ادمن';
                            if (/^(?:نزل|تنزل|شيل|تشيل|شيله|نزله)\s*(?:من\s*)?(?:ادمن|مشرف|الادمن|المشرف)/i.test(trimmedNorm)) return 'نزل ادمن';
                            if (/^(?:اكتم|تكتم|اعمل\s*كتم|تعمل\s*كتم|اكتمه|تكتمه)\b/i.test(trimmedNorm)) return 'كتم';
                            if (/^(?:فك|تفك|الغي|تلغي|شيل|تشيل)\s*(?:ال)?كتم\b/i.test(trimmedNorm)) return 'فك كتم';
                            if (/^(?:امسح|تمسح|احذف|تحذف)\s*(?:الرساله|دي|ده|الرساله\s*دي)?$/i.test(trimmedNorm)) return 'حذف';
                            if (/^(?:شغل|تشغل|فعل|تفعل)\s*(?:حمايه\s*الجروب|الحمايه|درع\s*الحمايه)$/i.test(trimmedNorm)) return 'حماية الجروب تشغيل';
                            if (/^(?:وقف|توقف|اقفل|تقفل|الغي|تلغي)\s*(?:حمايه\s*الجروب|الحمايه|درع\s*الحمايه)$/i.test(trimmedNorm)) return 'حماية الجروب ايقاف';
                            if (/^(?:شغل|تشغل|فعل|تفعل)\s*(?:ال)?ترحيب$/i.test(trimmedNorm)) return 'تفعيل الترحيب';
                            if (/^(?:وقف|توقف|اقفل|تقفل|الغي|تلغي)\s*(?:ال)?ترحيب$/i.test(trimmedNorm)) return 'الغاء الترحيب';
                            if (/^(?:شغل|تشغل|فعل|تفعل)\s*(?:ال)?(?:مسلم|اذكار|الاذكار)$/i.test(trimmedNorm)) return 'تشغيل مسلم';
                            if (/^(?:وقف|توقف|اقفل|تقفل|الغي|تلغي)\s*(?:ال)?(?:مسلم|اذكار|الاذكار)$/i.test(trimmedNorm)) return 'وقف مسلم';
                            if (/^(?:اقبل|تقبل|فعل|تفعل)\s*(?:ال)?طلبات(?:\s*الانضمام)?$/i.test(trimmedNorm)) return 'اقبل طلبات';
                            if (/^(?:وقف|توقف|اقفل|تقفل)\s*(?:ال)?طلبات(?:\s*الانضمام)?$/i.test(trimmedNorm)) return 'وقف طلبات';
                            if (/^(?:اعمل|تعمل|ادي|تدي|اديله|تديله)\s*تنبيه\b/i.test(trimmedNorm)) return 'تنبيه';
                            if (/^(?:صفر|تصفر|الغي|تلغي|امسح|تمسح)\s*(?:ال)?تنبيهات\b/i.test(trimmedNorm)) return 'الغي التنبيهات';
                            if (/^(?:احظر|تحظر|اعمل\s*حظر|تعمل\s*حظر)\b/i.test(trimmedNorm)) return 'حظر مستخدم';
                            if (/^(?:فك|تفك|الغي|تلغي)\s*(?:ال)?حظر\b/i.test(trimmedNorm)) return 'فك حظر مستخدم';
                            if (/^(?:راقب|تراقب|راقبه|تراقبه)\b/i.test(trimmedNorm)) return 'راقب';
                            if (/^(?:فك|تفك|الغي|تلغي|شيل|تشيل)\s*(?:ال)?مراقبه\b/i.test(trimmedNorm)) return 'فك راقب';
                            if (/^(?:اطلع|تطلع|اخرج|تخرج|غادر|تغادر)\s*(?:من\s*)?(?:ال)?(?:جروب|قروب|روم)$/i.test(trimmedNorm)) return 'غادر الجروب';
                            const joinM = cleanRaw.match(/(?:ادخل|تدخل|خش|تخش)\s*(?:ال)?(?:جروب|قروب|روم)?\s*(https?:\/\/chat\.whatsapp\.com\/\S+)/i);
                            if (joinM?.[1]) return `ادخل ${joinM[1]}`;

                            // معلومات الجروب والأعضاء والقوائم والمنشن
                            if (/(?:معلومات|تفاصيل|بيانات|احصائيات)\s*(?:ال)?(?:جروب|قروب|روم|مجموعه)|(?:اي|ايه)\s*معلومات\s*(?:ال)?(?:جروب|روم)|كام\s*ادمن\s*(?:في|بال)?(?:جروب|روم)?/i.test(trimmedNorm)) return 'معلومات الروم';
                            if (/(?:كام\s*(?:واحد|عضو|شخص)|عدد\s*الاعضاء|عدد\s*الناس)/i.test(trimmedNorm)) return 'عدد الناس';
                            if (/(?:مين\s*المكتومين|قايمه\s*المكتومين|قائمه\s*المكتومين|المكتومين)/i.test(trimmedNorm)) return 'المكتومين';
                            if (/(?:مين\s*المراقبين|قايمه\s*المراقبين|قائمه\s*المراقبين|المراقبين)/i.test(trimmedNorm)) return 'المراقبين';
                            if (/(?:منشن\s*مخفي|تاغ\s*مخفي|نداء\s*مخفي)/i.test(trimmedNorm)) {
                                const msgAfter = cleanRaw.replace(/^.*?(?:مخفي)\s*/i, '').trim();
                                return msgAfter ? `مخفي ${msgAfter}` : 'مخفي';
                            }
                            if (/(?:اعمل\s*منشن|تعمل\s*منشن|منشن\s*للكل|منشن\s*الكل|نادي\s*الكل|تنادي\s*الكل)/i.test(trimmedNorm)) {
                                const msgAfter = cleanRaw.replace(/^.*?(?:للكل|الكل|منشن)\s*/i, '').trim();
                                return msgAfter ? `منشن ${msgAfter}` : 'منشن';
                            }

                            // البروفايل والبطاقة
                            if (/(?:هات|هاتلي|جيب|جيبلي|تجبلي|تجيبلي|ابعت|ابعتلي|وريني)\s*(?:بروف|صور[هة]\s*(?:ال)?بروفايل)/i.test(trimmedNorm)) return 'بروف';
                            if (/(?:هات|هاتلي|جيبلي|تجبلي|وريني)\s*(?:بطاقتي|بروفايلي)$/i.test(trimmedNorm)) return 'بروفايل';

                            // تحويل استيكر لصورة / استخراج صوت من فيديو / برات / تأثيرات الصوت
                            if (/(?:طلع|طلعلي|تطلع|تطلعلي|استخرج|حول|حولي|تحول|هات|هاتلي|جيب|جيبلي).*(?:صور[هة]).*(?:استيكر|ستيكر|ملصق)|(?:حول|حولي|تحول|خلي).*(?:استيكر|ستيكر|ملصق).*(?:ل?صور[هة])/i.test(trimmedNorm)) return 'لصورة';
                            if (/(?:طلع|طلعلي|تطلع|تطلعلي|استخرج|حول|حولي|تحول|هات|هاتلي|فصل|افصل).*(?:صوت|فويس|mp3).*(?:فيديو)|(?:حول|حولي|تحول|خلي).*(?:فيديو).*(?:ل?صوت|فويس|mp3)/i.test(trimmedNorm)) return 'لصوت';
                            const bratNatM = cleanRaw.match(/(?:اعمل|اعملي|تعمل|تعملي|هات|هاتلي|سوي)\s*(?:لي\s*)?(?:استيكر|ستيكر|ملصق)?\s*(?:برات|brat)(?:\s*(?:مكتوب\s*فيه|بـ|لـ))?\s*(.*)$/i);
                            if (bratNatM) return bratNatM[1]?.trim() ? `برات ${bratNatM[1].trim()}` : 'برات';
                            const fxNatM = trimmedNorm.match(/(?:خلي|خليه|تخلي|حول|تحول|اعمل|تعمل|غير|تغير)\s*(?:ال)?(?:صوت|فويس|اغنيه|ده)?.*?\b(روبوت|سنجاب|عميق|سريع|بطيء|بطئ|صدي|صدى|بيس)\b/i);
                            if (fxNatM?.[1]) return `تأثير ${fxNatM[1]}`;

                            // متشات / طقس / عملة / اختصار / باركود / مشغول / بنج / اقتصاد / ألعاب جديدة
                            if (/(?:هات|هاتلي|جيب|جيبلي|وريني|شوف|شوفلي|اي|ايه)\s*(?:جدول\s*)?(?:ال)?(?:متشات|ماتشات|مباريات)(?:\s+(.*))?$/i.test(trimmedNorm)) {
                                const mArg = cleanRaw.replace(/^.*?(?:متشات|ماتشات|مباريات)\s*/i, '').trim();
                                return mArg ? `متشات ${mArg}` : 'متشات';
                            }
                            const wxNatM = cleanRaw.match(/(?:هات|هاتلي|جيبلي|شوف|شوفلي|ايه|اي|عامل\s*ايه)\s*(?:حال[هة]\s*)?(?:ال)?(?:طقس|الجو)(?:\s*(?:في|ف|بـ|لـ|النهارده\s*في)?\s*(.+))?$/i);
                            if (wxNatM) return wxNatM[1]?.trim() ? `طقس ${wxNatM[1].trim()}` : 'طقس القاهرة';
                            const qrNatM = cleanRaw.match(/(?:اعمل|اعملي|تعمل|تعملي|ولد|هاتلي)\s*(?:لي\s*)?(?:باركود|كيو\s*ار|qr)(?:\s*(?:لـ|ل|عن))?\s+(.+)$/i);
                            if (qrNatM?.[1]) return `باركود ${qrNatM[1].trim()}`;
                            const shortNatM = cleanRaw.match(/(?:اختصر|اختصرلي|تختصر|تختصرلي|قصر|قصرلي)\s*(?:الرابط|اللينك|ده)?\s*(https?:\/\/\S+)/i);
                            if (shortNatM?.[1]) return `اختصار ${shortNatM[1]}`;
                            const afkNatM = cleanRaw.match(/^(?:انا\s*)?(?:مشغول|هكون\s*مشغول|رايح\s*مشوار)(?:\s+([\s\S]+))?$/i);
                            if (afkNatM) return afkNatM[1]?.trim() ? `مشغول ${afkNatM[1].trim()}` : 'مشغول';
                            if (/(?:هات|هاتلي|وريني|شوف|مين)\s*(?:توب|اعلي\s*نقط|أعلى\s*نقط|متصدرين|المتصدرين|الاغنياء)(?:\s*(?:ال)?(?:روم|جروب))?/i.test(trimmedNorm)) return 'توب';
                            if (/(?:هات|هاتلي|عايز|اديني)\s*(?:ال)?(?:مكافاه|مكافأة|راتب)?\s*(?:ال)?يومي/i.test(trimmedNorm)) return 'يومي';
                            if (/(?:شغلني|عايز\s*اشتغل|اروح\s*الشغل|اعمل\s*شغل)/i.test(trimmedNorm)) return 'عمل';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?)\s*(?:عواصم|العواصم)/i.test(trimmedNorm)) return 'عواصم';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?)\s*(?:فكك|تفكيك)/i.test(trimmedNorm)) return 'فكك';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?)\s*(?:قنبله|القنبله)/i.test(trimmedNorm)) return 'قنبلة';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?|اديني)\s*(?:تحدي)/i.test(trimmedNorm)) return 'تحدي';
                            if (/(?:هات|هاتلي|ابعتلي|قولي)\s*(?:اسماء\s*الله|أسماء\s*الله)/i.test(trimmedNorm)) return 'اسماء الله';
                            if (/(?:هات|هاتلي|قولي|اديني)\s*(?:حكمه|حكمة|مقوله)/i.test(trimmedNorm)) return 'حكمة';
                            if (/(?:شوف|قيس|فحص)\s*(?:ال)?(?:بنج|سرعه|سرعة\s*البوت)/i.test(trimmedNorm)) return 'بنج';

                            // الملصقات والوسائط
                            if (/(?:استيكر|ستيكر|ملصق)\s*(?:ب)?صوت|صوت\s*(?:استيكر|ستيكر)/i.test(trimmedNorm)) {
                                if (/(?:ركب|تركب|تركيب|دمج|تدمج)/.test(trimmedNorm)) return 'تركيب صوت';
                                return 'استيكر صوت';
                            }
                            if (/(?:ركب|تركب|تركيب|دمج|تدمج)\s*(?:عليه\s*|عليها\s*)?صوت/i.test(trimmedNorm)) return 'تركيب صوت';
                            if (/(?:استيكر|ستيكر|ملصق)\s*فيديو/i.test(trimmedNorm)) return 'استيكر فيديو';
                            if (/(?:اعمل|اعملي|تعمل|تعملي|اعمله|حول|حولي|تحول|حولو|خلي|خليه|تخلي|سوي)\s*(?:ده|دي|الصوره|الفيديو|لي)?\s*(?:استيكر|ستيكر|ملصق)/i.test(trimmedNorm)) {
                                const rightsM = cleanRaw.match(/(?:حقوق|باسم)\s+(.+)$/i);
                                return rightsM?.[1] ? `استيكر حقوق ${rightsM[1].trim()}` : 'استيكر';
                            }

                            // الأغاني والصور والقرآن والنطق والترجمة والتحميل والخطوط
                            const songM = cleanRaw.match(/(?:هات|هاتلي|ابعت|ابعتلي|شغل|شغلي|تشغل|عايز|عاوز|جيب|جيبلي|تجيب|تجيبلي|تجبلي)\s+(?:اغني[هة]|أغني[هة]|مهرجان|تراك|موسيقي|موسيقى)\s+(.+)$/i);
                            if (songM?.[1]) return `اغنية ${songM[1].trim()}`;

                            const aiImgM = cleanRaw.match(/(?:ارسم|ارسملي|ترسم|ترسملي|اعمل|اعملي|تعمل|ولد|ولدلي)\s+(?:صور[هة]|صورة)?\s*(.+)$/i);
                            if (aiImgM?.[1] && !/استيكر|ستيكر|ملصق|منشن|كتم|حظر|تنبيه|رد/.test(normalizeArabic(aiImgM[1]))) {
                                return `صوره ai ${aiImgM[1].trim()}`;
                            }

                            const webImgM = cleanRaw.match(/(?:هات|هاتلي|ابعت|ابعتلي|وريني|جيب|جيبلي|تجيب|تجيبلي|تجبلي|عايز|عاوز)\s+(?:صور[هة]|صورة)\s+(.+)$/i);
                            if (webImgM?.[1]) return `صوره ${webImgM[1].trim()}`;

                            const quranM = cleanRaw.match(/(?:هات|هاتلي|ابعت|ابعتلي|شغل|شغلي|تشغل|عايز|اقرا|اقرأ|تقرا|جيبلي|تجبلي)\s+(?:سور[هة]|سورة|قران|قرآن)\s+(.+)$/i);
                            if (quranM?.[1]) return `قران ${quranM[1].trim()}`;

                            const ttsM = cleanRaw.match(/(?:انطق|انطقلي|تنطق|تنطقلي|انطقهولي|قول\s*بصوت|تقول\s*بصوت|اقرا\s*بصوت|اقرأ\s*بصوت)\s+([\s\S]+)$/i);
                            if (ttsM?.[1]) return `انطق ${ttsM[1].trim()}`;

                            const sayM = cleanRaw.match(/^(?:قول|قولي|تقول|كرر|اكتب)\s+([\s\S]+)$/i);
                            if (sayM?.[1] && !/بصوت/.test(cleanNorm)) return `قول ${sayM[1].trim()}`;

                            const trM = cleanRaw.match(/(?:ترجم|ترجملي|تترجم|تترجملي)\s*(.*)$/i);
                            if (trM) return trM[1]?.trim() ? `ترجمه ${trM[1].trim()}` : 'ترجمه';

                            const urlInRest = cleanRaw.match(/https?:\/\/\S+/i);
                            if (urlInRest && /(?:حول|تحول|نزل|نزلي|تنزل|حمل|حملي|تحمل|هات|هاتلي|ابعت|ابعتلي|جيبلي|تجبلي)/.test(cleanNorm)) {
                                return `تحويل ${urlInRest[0]}`;
                            }

                            const fontM = cleanRaw.match(/(?:زخرف|زخرفلي|تزخرف|تزخرفلي|اكتب\s*بخطوط)\s+(.+)$/i);
                            if (fontM?.[1]) return `خط ${fontM[1].trim()}`;

                            // المحذوف والصلاة والمنيو والألعاب
                            if (/(?:هات|هاتلي|جيبلي|تجبلي|تجيبلي|وريني|ايه\s*اللي|مين\s*مسح|الرساله\s*اللي|الرسايل\s*اللي).*(?:محذوف|محزوف|اتمسح|اتمسحت|مسح|مسحت)/i.test(trimmedNorm)) return 'محذوف';
                            if (/(?:مواقيت|مواعيد)\s*(?:الصلاه|الاذان)|(?:الاذان|الفجر|المغرب|العشاء|الظهر|العصر)\s*امتي/i.test(trimmedNorm)) return 'مواقيت الصلاة';
                            if (/(?:صوت\s*الاذان|شغل\s*الاذان|هاتلي\s*الاذان)/i.test(trimmedNorm)) return 'صوت الاذان';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?)\s*(?:اكس\s*او|xo)/i.test(trimmedNorm)) return 'اكس او';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?)\s*بكاسه/i.test(trimmedNorm)) return 'بكاسة';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?)\s*كوره/i.test(trimmedNorm)) return 'كورة';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?)\s*بازل/i.test(trimmedNorm)) return 'بازل';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?)\s*افلام/i.test(trimmedNorm)) return 'افلام';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?)\s*صراحه/i.test(trimmedNorm)) return 'صراحة';
                            if (/(?:العب|نلعب|تلعب|عايز\s*العب|شغل\s*لعبه?)\s*احزر/i.test(trimmedNorm)) return 'احزر';
                            if (/(?:هات|هاتلي|جيبلي|تجبلي|افتح|افتحلي|وريني)\s*(?:ال)?(?:منيو|اوامر|قائمه|قايمه)$/i.test(trimmedNorm)) return 'منيو';

                            return null;
                        };

                        const mappedCommand = resolveNaturalBotCommand(restRaw, restNorm);
                        if (mappedCommand) {
                            body = mappedCommand;
                            textLower = mappedCommand.toLowerCase().trim();
                            normalizedBody = normalizeArabic(textLower);
                            if (mek.message?.imageMessage) {
                                mek = { ...mek, message: { ...mek.message, imageMessage: { ...mek.message.imageMessage, caption: mappedCommand } }, text: mappedCommand };
                            } else if (mek.message?.videoMessage) {
                                mek = { ...mek, message: { ...mek.message, videoMessage: { ...mek.message.videoMessage, caption: mappedCommand } }, text: mappedCommand };
                            } else if (mek.message?.extendedTextMessage) {
                                mek = { ...mek, message: { ...mek.message, extendedTextMessage: { ...mek.message.extendedTextMessage, text: mappedCommand } }, text: mappedCommand };
                            } else {
                                mek = { ...mek, message: { ...mek.message, conversation: mappedCommand }, text: mappedCommand };
                            }
                        } else {
                            pendingBotNameAiQuestion = restRaw;
                        }
                    }
                }
            }
        } catch (_) {}

        // 🌍 [أمر تغيير لغة البوت لأي لغة في العالم: لغة <اسم اللغة> / language <name>]
        const langCmdMatch = normalizedBody.match(/^(?:لغه|لغة|تغيير\s*اللغه|تغيير\s*اللغة|تغير\s*اللغه|language|lang)(?:\s+(.+))?$/i);
        if (langCmdMatch) {
            if (!isSleepOwner && !isAbsoluteOwner && !isHajj && !mek.key?.fromMe) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ أمر تغيير لغة البوت مخصص لصاحب البوت والحجوج فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            const langArg = (langCmdMatch[1] || '').trim();
            const currentLang = getBotLanguage(currentConn);
            if (!langArg) {
                await respondWithStrictTiming('🌍', async () => {
                    await currentConn.sendMessage(from, {
                        text: `🌍 *لغة بوت (${botName}) الحالية:* ${currentLang.label}\n\n` +
                              `✨ *لتغيير لغة البوت لأي لغة في العالم اكتب:*\n` +
                              `• *لغة انجليزي* (أو *lang en*)\n` +
                              `• *لغة فرنسي* | *لغة اسباني* | *لغة الماني*\n` +
                              `• *لغة تركي* | *لغة ايطالي* | *لغة روسي*\n` +
                              `• *لغة ياباني* | *لغة كوري* | *لغة صيني* | *لغة هندي*\n` +
                              `• أو أي لغة أخرى بالاسم أو الكود الدولي (مثل *lang pt*)\n` +
                              `• وللرجوع للعربي: *لغة عربي* (أو *lang ar*)`
                    }, { quoted: mek });
                });
                return;
            }

            const resolvedLang = resolveLanguageInput(langArg);
            if (!resolvedLang) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, {
                        text: `⚠️ لم أتعرف على اللغة « ${langArg} ».\n💡 اكتب اسم اللغة بالعربي أو الإنجليزي (مثل: *لغة انجليزي* / *لغة فرنسي* / *لغة تركي* / *لغة عربي*) أو كودها الدولي المكون من حرفين (مثل *lang de*).`
                    }, { quoted: mek });
                });
                return;
            }

            setBotLanguage(currentConn, resolvedLang);
            await respondWithStrictTiming('🌍', async () => {
                const guideAfterSwitch =
                    `✅ *تم تغيير لغة بوت (${botName}) بالكامل إلى:* ${resolvedLang.label} 🌍✨\n\n` +
                    `📌 *من الآن كل ردود البوت والمنيو والنداء والأوامر هتكون بهذه اللغة!*\n` +
                    `📋 لعرض كل الأوامر باللغة الجديدة اكتب: *اوامر* أو *menu*\n` +
                    `🤖 للنداء على البوت اكتب: *bot* أو *${botName}*\n` +
                    `🎵 أمثلة أوامر سريعة: *sticker* | *sound sticker* | *song [name]* | *image [name]* | *speak [text]* | *deleted* | *lock group* | *open group*\n\n` +
                    `🔄 للرجوع للعربية في أي وقت اكتب: *لغة عربي* أو *lang ar*`;
                await currentConn.sendMessage(from, { text: guideAfterSwitch }, { quoted: mek });
            });
            return;
        }

        // 🤖 [نظام "الرد التلقائي" بالذكاء الاصطناعي في الخاص فقط — يعمل قبل أي أمر آخر حتى لا تتعارض إجابة "مشغول دلوقتي" مع أمر AFK]
        if (await handleAiAutoReplyCommands({
            mek,
            currentConn,
            from,
            sender,
            rawBody: body,
            normalizedBody,
            isRealGroup,
            isAbsoluteOwner,
            isSubBotMainOwner,
            localDB,
            subBotConfig,
            botName,
            respondWithStrictTiming
        })) {
            return;
        }

        // 🖼️🕵️‍♂️ أوامر (محذوف / تغيير خلفية / تغيير بروفايل)
        if (await handleMediaToolsCommands({
            mek,
            currentConn,
            from,
            normalizedBody,
            rawBody: body,
            isRealGroup,
            isSleepOwner,
            isAbsoluteOwner,
            isHajj,
            lidMap: localDB?.lidMap,
            respondWithStrictTiming,
            checkIsGroupAdmin: async () => {
                if (!isRealGroup) return false;
                const gMeta = await getCachedGroupMetadata(currentConn, from);
                if (!gMeta?.participants) return false;
                const sNum = getCleanNumber(mek.key?.participantAlt || sender);
                const sLid = getCleanNumber(sender);
                return gMeta.participants.some(p => {
                    if (!p.admin) return false;
                    const pNum = getCleanNumber(p.phoneNumber || p.id);
                    const pLid = getCleanNumber(p.id);
                    return (sNum && (pNum === sNum || pLid === sNum)) || (sLid && (pNum === sLid || pLid === sLid));
                });
            }
        })) {
            return;
        }

        // 💤 فحص منشنات وضع الانشغال (AFK) في الجروبات فقط وعودة العضو تلقائياً (منفصل تماماً عن "الرد التلقائي" في الخاص)
        if (isRealGroup) {
            checkAfkMentionsAndReturn({
                mek,
                currentConn,
                from,
                sender,
                rawBody: body,
                isRealGroup,
                botName
            }).catch(() => {});
        }

        // ⚽ أمر متشات (مباريات اليوم وحتى أسبوع + النتائج المنتهية والحية)
        if (await handleMatchesCommand({
            mek,
            currentConn,
            from,
            normalizedBody,
            rawBody: body,
            botName,
            respondWithStrictTiming
        })) {
            return;
        }

        // 🎮 ألعاب شادو الإضافية (تحدي | عواصم | فكك | قنبلة | توب)
        if (await handleShadowGamesCommands({
            mek,
            currentConn,
            from,
            sender,
            pushName: mek.pushName || '',
            normalizedBody,
            rawBody: body,
            isRealGroup,
            botName,
            respondWithStrictTiming,
            getGroupMetadata: () => getCachedGroupMetadata(currentConn, from)
        })) {
            return;
        }

        // 💰 اقتصاد شادو السريع (يومي | عمل | تحويل | سرقة)
        if (await handleShadowEconomyCommands({
            mek,
            currentConn,
            from,
            sender,
            pushName: mek.pushName || '',
            normalizedBody,
            rawBody: body,
            isRealGroup,
            botName,
            respondWithStrictTiming
        })) {
            return;
        }

        // 🎵📸 ميديا وتأثيرات شادو الإضافية (برات | تأثير | لصورة | لصوت)
        if (await handleShadowMediaCommands({
            mek,
            currentConn,
            from,
            normalizedBody,
            rawBody: body,
            botName,
            respondWithStrictTiming
        })) {
            return;
        }

        // 🛠️ أدوات شادو اليومية (طقس | عملة | اختصار | باركود | مشغول (جروبات فقط) | بنج | اسماء الله | حكمة)
        if (await handleShadowToolsCommands({
            mek,
            currentConn,
            from,
            sender,
            pushName: mek.pushName || '',
            normalizedBody,
            rawBody: body,
            isRealGroup,
            botName,
            respondWithStrictTiming
        })) {
            return;
        }

        // 🤖 لو أمر "الرد التلقائي" مفعّل على هذا البوت والرسالة في الخاص من شخص غير المالك -> يرد الـ AI بالنيابة عن صاحبه!
        if (!isRealGroup && !mek.key?.fromMe && (from.endsWith('@s.whatsapp.net') || from.endsWith('@lid'))) {
            const aiDmHandled = await maybeHandlePrivateAiAutoReply({
                mek,
                currentConn,
                from,
                sender,
                rawBody: body,
                localDB,
                subBotConfig,
                botName,
                isBotOwner,
                isAbsoluteOwner,
                isSleepingOrMuted: Boolean(botSleepMap.get(roomKey) || botMuteMap.get(roomKey))
            });
            if (aiDmHandled) return;
        }

        // 📩 [أمر سجل رد + الرد التلقائي في الخاص مرة واحدة كل 12 ساعة - خاص بصاحب البوت الفرعي والحج الأساسي فقط]
        const canConfigureDmReply = isAbsoluteOwner || (currentConn.isSubBot && isSubBotMainOwner);
        const trimmedBodyRaw = body.trim();
        const saveDmReplyMatch = trimmedBodyRaw.match(/^(?:\.|\/|!)?(?:سجل\s*رد|تسجيل\s*رد)(?:\s+([\s\S]+))?$/i);
        const clearDmReplyMatch = /^(?:\.|\/|!)?(?:مسح|حذف|الغاء|إلغاء)\s*سجل\s*(?:ال)?رد$/i.test(normalizedBody);

        if (clearDmReplyMatch) {
            if (!canConfigureDmReply) {
                if (isRealGroup) return;
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لصاحب البوت والحج الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }
            let modifiedDmDb = false;
            if (localDB.dmAutoReplies?.[botIdKey]) {
                delete localDB.dmAutoReplies[botIdKey];
                modifiedDmDb = true;
            }
            if (localDB.dmAutoReplySent?.[botIdKey]) {
                delete localDB.dmAutoReplySent[botIdKey];
                modifiedDmDb = true;
            }
            if (modifiedDmDb) {
                saveLocalDB(localDB);
            }
            syncSubBotDmAutoReply(currentConn, subBotConfig, myNumber, null);
            await respondWithStrictTiming('🗑️', async () => {
                await currentConn.sendMessage(from, { text: `🗑️ *تم مسح وإيقاف الرد التلقائي للخاص لبوت (${botName}) بنجاح!*` }, { quoted: mek });
            });
            return;
        }

        if (saveDmReplyMatch) {
            if (!canConfigureDmReply) {
                if (isRealGroup) return;
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لصاحب البوت والحج الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }
            const replyTextToSave = (saveDmReplyMatch[1] || '').trim();
            if (!replyTextToSave) {
                const currentSaved = localDB?.dmAutoReplies?.[botIdKey]?.text || subBotConfig?.dmAutoReply || '';
                await respondWithStrictTiming('ℹ️', async () => {
                    const infoText = currentSaved
                        ? `📌 *الرد التلقائي المسجل حالياً في الخاص لبوت (${botName}):*\n\n${currentSaved}\n\n✏️ للتعديل اكتب: *سجل رد [الرد الجديد]*\n🗑️ وللحذف اكتب: *الغاء سجل رد*`
                        : `⚠️ اكتب الرد بعد الأمر، مثال:\n*سجل رد اهلاً بيك، لو محتاج حاجه اكتبلي وهرد عليك قريب.*\n\n📌 أي شخص يبعت للرقم ده خاص هيتبعتله الرد ده مرة واحدة كل ساعة لو بعت رسالة.`;
                    await currentConn.sendMessage(from, { text: infoText }, { quoted: mek });
                });
                return;
            }

            if (!localDB.dmAutoReplies) localDB.dmAutoReplies = {};
            localDB.dmAutoReplies[botIdKey] = {
                text: replyTextToSave,
                updatedAt: Date.now()
            };
            // تصفير عداد الإرسال عند تسجيل رد جديد ليتم تطبيقه فوراً للرسائل الجديدة
            if (!localDB.dmAutoReplySent) localDB.dmAutoReplySent = {};
            localDB.dmAutoReplySent[botIdKey] = {};
            saveLocalDB(localDB);
            syncSubBotDmAutoReply(currentConn, subBotConfig, myNumber, replyTextToSave);

            await respondWithStrictTiming('✅', async () => {
                await currentConn.sendMessage(from, {
                    text: `✅ *تم حفظ الرد التلقائي للخاص لبوت (${botName}) بنجاح!* 💬\n\n📝 *الرد المسجل:*\n${replyTextToSave}\n\n⏱️ أي شخص هيبعت للرقم ده خاص (كلام، نقط، استيكر، أو أي رسالة) هيتبعتله الرد ده مرة واحدة، ويتجدد كل ساعة لو الشخص بعت تاني.`
                }, { quoted: mek });
            });
            return;
        }

        // إرسال الرد التلقائي في الخاص عند أول رسالة لكل شخص (مرة كل ساعة)
        if (!isRealGroup && !mek.key?.fromMe && (from.endsWith('@s.whatsapp.net') || from.endsWith('@lid'))) {
            await trySendDmAutoReply({
                mek,
                currentConn,
                from,
                cleanSender,
                localDB,
                botIdKey,
                roomKey,
                subBotConfig
            });
        }

        // 🛡️⚡ [نظام عكس الحظر التلقائي ودرع حماية الرقم من الحظر والفيضان]
        // حماية البوت من أي هجوم سبام أو تكرار سريع قد يتسبب في حظر شريحة البوت من واتساب
        const isProtectedUser = isAbsoluteOwner || isMainHajj || isBotOwner || (isRealGroup && isSenderAdmin);
        if (!isProtectedUser) {
            const nowMs = Date.now();
            if (!global.userFloodMap) global.userFloodMap = new Map();
            if (global.userFloodMap.size > 300) {
                for (const [k, v] of global.userFloodMap.entries()) {
                    if (!v?.blocked && (nowMs - (v?.lastBurstAt || 0)) > 120000) {
                        global.userFloodMap.delete(k);
                    }
                    if (global.userFloodMap.size <= 250) break;
                }
                while (global.userFloodMap.size > 300) {
                    global.userFloodMap.delete(global.userFloodMap.keys().next().value);
                }
            }
            let floodData = global.userFloodMap.get(cleanSender);
            if (!floodData) {
                floodData = { timestamps: [], attackCount: 0, blocked: false };
                global.userFloodMap.set(cleanSender, floodData);
            }

            // تنظيف التواقيع الأقدم من 4 ثوانٍ
            floodData.timestamps = floodData.timestamps.filter(t => nowMs - t < 4000);
            floodData.timestamps.push(nowMs);

            // إذا أرسل أكثر من 3 رسائل في أقل من 3.5 ثوانٍ
            if (floodData.timestamps.length > 3) {
                if (nowMs - (floodData.lastBurstAt || 0) > 60000) {
                    floodData.attackCount = 0;
                }
                floodData.lastBurstAt = nowMs;
                floodData.attackCount = (floodData.attackCount || 0) + 1;

                // المستوى 2: استمرار الهجوم والسبام المتعمد -> تفعيل "عكس الحظر" فوراً!
                if (floodData.attackCount >= 5 && !floodData.blocked) {
                    floodData.blocked = true;
                    // 1. حظر على واتساب (بلوك)
                    try { await currentConn.updateBlockStatus(sender, 'block'); } catch (_) {}
                    // 2. حظر دائم في قاعدة البيانات
                    let cleanTargetJid = cleanUserJid(sender);
                    if (!localDB.bannedUsers) localDB.bannedUsers = [];
                    if (!localDB.bannedUsers.includes(cleanTargetJid)) localDB.bannedUsers.push(cleanTargetJid);
                    if (!localDB.bannedUsers.includes(cleanSender)) localDB.bannedUsers.push(cleanSender);
                    saveLocalDB(localDB);

                    // 3. طرد فوري من الجروب إذا كان البوت مشرفاً
                    if (isRealGroup) {
                        try {
                            await currentConn.groupParticipantsUpdate(from, [sender], 'remove');
                        } catch (_) {}
                    }

                    // 4. إشعار الردع وعكس الحظر
                    const mirrorNotice = 
                        `🛡️⚡ *[درع الأمان الذكي - نظام عكس الحظر]* 👑\n` +
                        `━━━━━━━━━━━━━━━━━━━━\n` +
                        `⚠️ *تم رصد هجوم سبام وفيضان رسائل خبيث من:* @${cleanSenderNum}\n` +
                        `🔄 *النتيجة:* قام البوت بـ *عكس الحظر* عليه تلقائياً! ⚡\n` +
                        `🚫 تم حظره وبلوكه على واتساب وطرده من السستم نهائياً لحماية رقم البوت!`;
                    await currentConn.sendMessage(from, { text: mirrorNotice, mentions: [sender] }, { quoted: mek });
                    return;
                }

                // المستوى 1: تجاهل صامت للرسائل السريعة لحماية البوت من إرسال ردود سبام
                return;
            }
        }

        // 🔇 فحص كتم المستخدم في هذا الجروب (حذف فوري لرسائل المكتوم بدون تجميد البوت)
        if (isRealGroup) {
            const myBotNum = currentConn.user?.id?.split(':')[0]?.replace(/[^0-9]/g, '') || '';
            const myBotName = currentConn.botName || currentConn.subBotConfig?.botName || 'شادو';
            if (isUserMuted(sender, from, localDB, myBotNum, myBotName)) {
                currentConn.sendMessage(from, { delete: mek.key }).catch(() => {});
                return;
            }
        }

        // 🛡️ مكافحة نصوص الكراش والفيروسات ومسح جهات الاتصال والحالات في الجروبات المحمية
        if (isRealGroup && localDB.groupProtection?.[from] && !isAbsoluteOwner && !isSenderAdmin) {
            let mObj = mek.message;
            if (mObj?.ephemeralMessage) mObj = mObj.ephemeralMessage.message;
            if (mObj?.viewOnceMessageV2) mObj = mObj.viewOnceMessageV2.message;
            if (mObj?.viewOnceMessage) mObj = mObj.viewOnceMessage.message;

            // 1. مسح الحالات ومنشن الحالات فوراً
            if (isStatusOrStatusMention(mek, mObj)) {
                try {
                    await currentConn.sendMessage(from, { delete: mek.key });
                    await currentConn.sendMessage(from, {
                        text: `⚠️ *درع الحماية نشط:* ممنوع مشاركة الحالات أو منشن الحالات في المجموعة! تم مسح الحالة من @${cleanSender} بنجاح. 🛡️📵`,
                        mentions: [sender]
                    });
                } catch (_) {}
                return;
            }

            // 2. مسح كروت الاتصال
            const isContactMsg = Boolean(mObj?.contactMessage || mObj?.contactsArrayMessage || (body && body.includes('BEGIN:VCARD')));
            if (isContactMsg) {
                try {
                    await currentConn.sendMessage(from, { delete: mek.key });
                    await currentConn.sendMessage(from, {
                        text: `⚠️ *درع الحماية نشط:* ممنوع مشاركة جهات الاتصال في المجموعة! تم مسح كارت الاتصال من @${cleanSender} بنجاح. 🛡️📵`,
                        mentions: [sender]
                    });
                } catch (_) {}
                return;
            }

            // 3. مكافحة الكراش
            const rawLen = (body || '').length;
            const hasCrash = rawLen > 7000 || /[\u200B-\u200D\uFEFF]{20,}/.test(body) || /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]{1000,}/.test(body);
            if (hasCrash) {
                try {
                    await currentConn.sendMessage(from, { delete: mek.key });
                    await currentConn.groupParticipantsUpdate(from, [sender], 'remove');
                } catch (_) {}
                return;
            }
        }

        // =========================================================================
        // 🤖 [اسم المناداة والنداء وتوجيه الأوامر للبوت المستهدف وعزل البوتات في الروم الواحد]
        // =========================================================================

        // 0️⃣ إذا كانت الرسالة عبارة عن ريبلاي (اقتباس) لرسالة صادرة من بوت آخر في النظام (داخل الجروبات فقط):
        // يجب على هذا البوت تجاهلها بصمت تام لكي لا يتدخل في لعبة أو أمر بوت آخر!
        const quotedParticipantEarly = isRealGroup
            ? (mek.message?.extendedTextMessage?.contextInfo?.participant || mek.message?.imageMessage?.contextInfo?.participant || null)
            : null;
        if (isRealGroup && quotedParticipantEarly) {
            const cleanQuotedPart = quotedParticipantEarly.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
            if (cleanQuotedPart && allOtherBotNumbers.has(cleanQuotedPart) && !thisBotIdentities.has(cleanQuotedPart)) {
                return;
            }
        }

        // فحص وجود بوتات أخرى من نظامنا في نفس هذا الجروب
        let otherBotsPresentInRoom = false;
        let mainBotPresentInRoom = false;
        let groupMeta = null;
        if (isRealGroup) {
            try {
                groupMeta = await getCachedGroupMetadata(currentConn, from);
                if (groupMeta && groupMeta.participants) {
                    for (const p of groupMeta.participants) {
                        const pNum = p.id.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                        if (allOtherBotNumbers.has(pNum)) {
                            otherBotsPresentInRoom = true;
                            if (pNum === mainBotNumber && global.conn && global.conn.user?.id) mainBotPresentInRoom = true;
                        }
                    }
                }
            } catch (_) {}
        }

        // 💫 الرد على "بوت" أو "يا بوت" (اسمي كذا يا نجم)
        if (normalizedBody === 'بوت' || normalizedBody === 'يا بوت') {
            // إذا كان البوت الأساسي موجوداً في نفس الروم، يصمت البوت الفرعي ليرد البوت الأساسي فقط
            if (isRealGroup && currentConn.isSubBot && mainBotPresentInRoom) {
                return;
            }
            const currentTime = Date.now();
            const isFemale = (currentConn.gender === 'female' || currentConn.subBotConfig?.gender === 'female');
            const starTitle = isFemale ? 'يا نجم/ة 🐤💫' : 'يا نجم 🐤💫';
            await respondWithStrictTiming('💫', async () => {
                if (lastBotTime[sender] && (currentTime - lastBotTime[sender] > 120000)) {
                    botCounter[sender] = 0;
                }
                if (!botCounter[sender]) botCounter[sender] = 0;
                botCounter[sender]++;
                lastBotTime[sender] = currentTime;
                if (botCounter[sender] >= 5) {
                    await currentConn.sendMessage(from, { text: `خلاص يا حبيبي/حبيبتي قولنا ${botName}` }, { quoted: mek });
                } else {
                    await currentConn.sendMessage(from, { text: `اسمي ${botName} ${starTitle}` }, { quoted: mek });
                }
            });
            return;
        }

        // 1️⃣ فحص هل الرسالة مجرد نداء بالاسم فقط (رد التحية والمساعدة)
        const isCallingMyName = (
            (normalizedBody !== 'بوت' && normalizedBody !== 'يا بوت') &&
            (
                (normalizedCallName && normalizedCallName !== 'بوت' && (normalizedBody === normalizedCallName || normalizedBody === `يا ${normalizedCallName}`)) ||
                (normalizedBotName !== 'بوت' && (normalizedBody === normalizedBotName || normalizedBody === `يا ${normalizedBotName}`)) ||
                (!currentConn.isSubBot && (normalizedBody === 'شادو' || normalizedBody === 'يا شادو'))
            )
        );

        if (isCallingMyName) {
            const isFemale = (currentConn.gender === 'female' || currentConn.subBotConfig?.gender === 'female');
            const fananTitle = isFemale ? 'يا فنان/ة اتفضل/ي يا حبيبي/حبيبتي اؤمر/ي❤️' : 'يا فنان اتفضل يا حبيبي اامر❤️';
            await respondWithStrictTiming('✨', async () => {
                await currentConn.sendMessage(from, { text: `تحت امرك ${fananTitle}` }, { quoted: mek });
            });
            return;
        }

        // 2️⃣ تحديد وفحص البوت المستهدف وعزل البوتات في الروم الواحد (سواء كان اسم البوت في أول الأمر أو في آخره)
        const cleanMyNames = Array.from(new Set(myNames.filter(Boolean)));
        const otherNames = otherBotNames.concat(otherCallNames).filter(n => n && !cleanMyNames.includes(n));

        // فحص هل الرسالة موجهة صراحةً لبوت آخر في أولها أو في آخرها؟
        // استثناء الأوامر التي تأخذ محتوى أو نصاً حراً من فحص الاسم في نهايتها بدون (يا) حتى لا تتأثر مثل: (سؤال عن قمر / زخرفة شادو)
        const isContentTakingCmd = /^(?:سؤال|سوال|السؤال|ai|ذكاء|خط|زخرف[هة]|خطوط|سرق[هة]|اسرق|استيكر|ستيكر|قول|انطق|فويس|اغني[هة]|شغل|ترجم[هة]|ترجم|تحويل|تحميل|تنزيل|صور[هة]?|قران|قرآن|سور[هة])(?:\s|$)/i.test(normalizedBody);
        let isTargetedToOther = false;
        for (const other of otherNames) {
            if (
                normalizedBody === other ||
                normalizedBody === `يا ${other}` ||
                normalizedBody.startsWith(other + ' ') ||
                normalizedBody.startsWith(`يا ${other} `) ||
                (!isContentTakingCmd && normalizedBody.endsWith(' ' + other)) ||
                normalizedBody.endsWith(' يا ' + other)
            ) {
                isTargetedToOther = true;
                break;
            }
        }

        if (isRealGroup && isTargetedToOther) {
            // في الجروبات فقط: الرسالة موجهة صراحةً لبوت آخر: هذا البوت يتجاهلها بصمت حتى يرد البوت المطلوب فقط!
            return;
        }

        // فحص هل الرسالة موجهة لهذا البوت تحديداً (في أولها أو في آخرها) وقص الاسم
        let matchedTarget = null;
        let wasExplicitlyTargetedAtMe = false;
        for (const my of cleanMyNames) {
            if (normalizedBody.startsWith(`يا ${my} `)) {
                matchedTarget = { type: 'start', len: `يا ${my} `.length, name: my };
                break;
            }
            if (normalizedBody.startsWith(`${my} `)) {
                matchedTarget = { type: 'start', len: `${my} `.length, name: my };
                break;
            }
        }
        if (!matchedTarget) {
            for (const my of cleanMyNames) {
                if (normalizedBody.endsWith(' يا ' + my)) {
                    matchedTarget = { type: 'end', len: (' يا ' + my).length, name: my };
                    break;
                }
                if (!isContentTakingCmd && normalizedBody.endsWith(' ' + my)) {
                    matchedTarget = { type: 'end', len: (' ' + my).length, name: my };
                    break;
                }
            }
        }

        if (matchedTarget) {
            wasExplicitlyTargetedAtMe = true;
            if (matchedTarget.type === 'start') {
                normalizedBody = normalizedBody.slice(matchedTarget.len).trim();
                textLower = textLower.slice(matchedTarget.len).trim();
                mek.text = textLower;
            } else if (matchedTarget.type === 'end') {
                normalizedBody = normalizedBody.slice(0, -matchedTarget.len).trim();
                textLower = textLower.slice(0, -matchedTarget.len).trim();
                mek.text = textLower;
            }
        } else {
            // 4️⃣ في حال تواجد عدة بوتات في نفس الجروب، ولم يتم توجيه الأمر أو اللعبة لبوت معين صراحة:
            if (isRealGroup && (otherBotsPresentInRoom || mainBotPresentInRoom)) {
                const isQuotedToThisBot = Boolean(
                    mek._isPollSelection ||
                    (quotedParticipantEarly && thisBotIdentities.has(quotedParticipantEarly.split('@')[0].split(':')[0].replace(/[^0-9]/g, '')))
                );
                const isGameActiveOnMe = Boolean(
                    (currentConn.football && currentConn.football[from]) ||
                    (currentConn.obito && currentConn.obito[from]) ||
                    (currentConn.scramble && currentConn.scramble[from]) ||
                    (currentConn.movies && currentConn.movies[from]) ||
                    (currentConn.puzzleGames && currentConn.puzzleGames.has(from)) ||
                    (currentConn.bakasa && currentConn.bakasa[from] && currentConn.bakasa[from].status !== 'off') ||
                    (currentConn.sarahaGames && currentConn.sarahaGames[from]) ||
                    (currentConn.gameSolo && currentConn.gameSolo[from]) ||
                    (currentConn.game && currentConn.game[from])
                );

                if (!isQuotedToThisBot && !isGameActiveOnMe) {
                    const cleanCheck = normalizedBody.replace(/^[./#!]/, '').trim();
                    const isGameStarter = /^(كوره|كورة|لعبة الكورة|احزر|احذر|رتب|ترتيب|xo|اكس او|صراحه|صراحة|بكاسه|بكاسة|بازل|puzzle|فيلم|افلام|زواج|جواز|زوجني)$/i.test(cleanCheck);
                    const isGeneralCmd = /^(اوامر|الاوامر|أوامر|الأوامر|منيو|المنيو|مطور|المطور|بنج|ping)$/i.test(cleanCheck) ||
                        /^شرح_امر(?:\s|$)/i.test(cleanCheck) ||
                        /^(?:سؤال|سوال|السؤال|ai|ذكاء)(?:\s|$)/i.test(cleanCheck) ||
                        /^(?:@\S+\s+)*(?:(?:الغاء|إلغاء|القاء|ايقاف|إيقاف|حذف|مسح|سحب)\s*)?(?:(?:استخدم|استخدام)\s+)?كشف\s*(?:ال)?رقم(?:\s|$)/i.test(cleanCheck);
                    if (isGameStarter || isGeneralCmd) {
                        if (mainBotPresentInRoom) {
                            if (currentConn.isSubBot) return;
                        } else if (otherBotsPresentInRoom) {
                            // نتحقق من أرقام البوتات الفرعية النشطة والمتواجدة فعلياً في هذا الجروب فقط
                            const myBotNum = myNumber || currentConn.user?.id?.split(':')[0]?.replace(/[^0-9]/g, '') || '';
                            const activeSubBotsInRoom = [myBotNum];
                            if (groupMeta && Array.isArray(groupMeta.participants)) {
                                for (const p of groupMeta.participants) {
                                    const pNum = p.id?.split('@')[0]?.split(':')[0]?.replace(/[^0-9]/g, '');
                                    if (pNum && pNum !== myBotNum && activeSubBots.has(pNum)) {
                                        activeSubBotsInRoom.push(pNum);
                                    }
                                }
                            }
                            if (activeSubBotsInRoom.length > 1) {
                                activeSubBotsInRoom.sort();
                                if (activeSubBotsInRoom[0] !== myBotNum) {
                                    return;
                                }
                            }
                        }
                    }
                }
            }
        }


        // =========================================================================
        // 📖 [شرح الأمر أو اللعبة عند اختيارها من استطلاع المنيو]
        // =========================================================================
        const explainCmdMatch = normalizedBody.match(/^شرح_امر\s+(.+)$/i);
        if (explainCmdMatch) {
            const explainText = getCommandExplanation(explainCmdMatch[1], botName);
            if (explainText) {
                await respondWithStrictTiming('📖', async () => {
                    await currentConn.sendMessage(from, { text: explainText }, { quoted: mek });
                });
                return;
            }
        }

        // =========================================================================
        // 🔍 [أوامر كشف رقم + صلاحية استخدام كشف رقم (للحج شادو الأساسي فقط أو من يأذن له)]
        // =========================================================================
        const revealCtx = extractContextInfo(mek);
        const hasRevealMention = Array.isArray(revealCtx?.mentionedJid) && revealCtx.mentionedJid.length > 0;
        const normalizedForReveal = hasRevealMention
            ? normalizedBody.replace(/^@(?:[^\s]+(?:\s+[^\s]+){0,3}?)\s+(?=(?:الغاء|إلغاء|القاء|ايقاف|إيقاف|حذف|مسح|سحب|استخدم|استخدام|كشف)\b)/i, '').trim()
            : normalizedBody;
        const isRevokeRevealCmd = /^(?:@\S+\s+)*(?:الغاء|إلغاء|القاء|ايقاف|إيقاف|حذف|مسح|سحب)\s*(?:استخدام|استخدم|صلاحية|صلاحيه)?\s*كشف\s*(?:ال)?رقم(?:\s+.*)?$/i.test(normalizedForReveal);
        const grantRevealMatch = !isRevokeRevealCmd ? normalizedForReveal.match(/^(?:@\S+\s+)*(?:استخدم|استخدام)\s*كشف\s*(?:ال)?رقم(?:\s+(.*))?$/i) : null;
        const isRevealNumberCmd = !isRevokeRevealCmd && !grantRevealMatch && (
            /^(?:@\S+\s+)*كشف\s*(?:ال)?رقم(?:\s+(?:@\S+|\+?\d[\d\s\-]{6,18}))?\s*$/i.test(normalizedForReveal) ||
            (hasRevealMention && /^(?:@\S+\s+)*كشف\s*(?:ال)?رقم(?:\s+@.*)?$/i.test(normalizedForReveal))
        );

        if (isRevokeRevealCmd) {
            if (!isAbsoluteOwner) {
                if (isRealGroup) return;
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج شادو الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            const targetUser = extractTarget(mek, body);
            if (!targetUser) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, {
                        text: `⚠️ *حدد الشخص المراد إلغاء صلاحية (كشف رقم) منه!*\n• بالرد على رسالته أو المنشن:\n*الغاء استخدام كشف رقم @منشن*`
                    }, { quoted: mek });
                });
                return;
            }

            const resolvedTarget = await resolveTargetPhoneDetails(targetUser, mek, currentConn, from, localDB);
            const foundEntry = findRevealAccessEntry(localDB, [targetUser, resolvedTarget.phone, resolvedTarget.lid]);
            if (foundEntry && localDB.revealNumberAccess?.[foundEntry.key]) {
                delete localDB.revealNumberAccess[foundEntry.key];
                saveLocalDB(localDB);
            }

            const targetTag = getCleanNumber(targetUser) || resolvedTarget.phone || resolvedTarget.lid;
            await respondWithStrictTiming('🚫', async () => {
                await currentConn.sendMessage(from, {
                    text: `🚫 *تم إلغاء صلاحية استخدام أمر (كشف رقم) من @${targetTag} بنجاح!* 🔒`,
                    mentions: targetUser.includes('@') ? [targetUser] : []
                }, { quoted: mek });
            });
            return;
        }

        if (grantRevealMatch) {
            if (!isAbsoluteOwner) {
                if (isRealGroup) return;
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج شادو الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            const targetUser = extractTarget(mek, body);
            if (!targetUser) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, {
                        text: `⚠️ *حدد الشخص المراد السماح له بأمر (كشف رقم)!*\n\n• لمرة واحدة (أو عدد محدد):\n*استخدم كشف رقم 1 @منشن*\n• بشكل دائم:\n*استخدم كشف رقم @منشن*\n_(أو بالرد على رسالة الشخص)_`
                    }, { quoted: mek });
                });
                return;
            }

            const argsRaw = (grantRevealMatch[1] || '').trim();
            const targetClean = getCleanNumber(targetUser);
            const resolvedTarget = await resolveTargetPhoneDetails(targetUser, mek, currentConn, from, localDB);

            // استخراج العدد المحدد إن وجد (مثلاً: استخدم كشف رقم 1 @منشن) مع دعم الأرقام العربية وتجنب أرقام الهواتف والمنشن
            let cleanedArgs = argsRaw
                .replace(/[٠-٩]/g, d => String.fromCharCode(d.charCodeAt(0) - 1632 + 48))
                .replace(/[۰-۹]/g, d => String.fromCharCode(d.charCodeAt(0) - 1776 + 48))
                .replace(/@\S+/g, ' ');
            if (targetClean && targetClean.length >= 6) {
                cleanedArgs = cleanedArgs.replace(new RegExp(targetClean, 'g'), ' ');
            }
            if (resolvedTarget.phone) {
                cleanedArgs = cleanedArgs.replace(new RegExp(resolvedTarget.phone, 'g'), ' ');
            }
            const countMatch = cleanedArgs.match(/(?:^|\s)(\d{1,3})(?:\s|$)/);
            let limitCount = null;
            if (countMatch) {
                limitCount = Math.max(1, parseInt(countMatch[1], 10));
            } else if (/(?:^|\s)(?:مره|مرة)(?:\s|$)/i.test(cleanedArgs)) {
                limitCount = 1;
            }

            const aliasesSet = new Set();
            addRevealAccessAliases(aliasesSet, targetUser, localDB);
            addRevealAccessAliases(aliasesSet, resolvedTarget.phone, localDB);
            addRevealAccessAliases(aliasesSet, resolvedTarget.lid, localDB);

            const existingEntry = findRevealAccessEntry(localDB, Array.from(aliasesSet));
            const entryKey = existingEntry?.key || resolvedTarget.phone || targetClean || resolvedTarget.lid;
            if (!localDB.revealNumberAccess) localDB.revealNumberAccess = {};
            localDB.revealNumberAccess[entryKey] = {
                key: entryKey,
                aliases: Array.from(aliasesSet),
                mode: limitCount ? 'limited' : 'unlimited',
                remaining: limitCount || null,
                grantedAt: Date.now()
            };
            saveLocalDB(localDB);

            const targetTag = targetClean || resolvedTarget.phone || resolvedTarget.lid;
            const grantScopeText = limitCount
                ? (limitCount === 1 ? 'مرة واحدة فقط (1)' : `عدد (${limitCount}) مرات فقط`)
                : 'بشكل دائم حتى يتم إلغاؤه بأمر *(الغاء استخدام كشف رقم)*';

            await respondWithStrictTiming('✅', async () => {
                await currentConn.sendMessage(from, {
                    text: `✅ *تم السماح لـ @${targetTag} باستخدام أمر (كشف رقم) ${grantScopeText}!* 🔓`,
                    mentions: targetUser.includes('@') ? [targetUser] : []
                }, { quoted: mek });
            });
            return;
        }

        if (isRevealNumberCmd) {
            let senderAccess = null;
            if (!isAbsoluteOwner) {
                const senderCandidates = [
                    sender,
                    cleanSender,
                    mek.key?.participantAlt,
                    (!isRealGroup ? mek.key?.remoteJidAlt : null)
                ];
                senderAccess = findRevealAccessEntry(localDB, senderCandidates);
                if (!senderAccess) {
                    const resolvedSender = await resolveTargetPhoneDetails(sender, mek, currentConn, from, localDB);
                    if (resolvedSender.phone || resolvedSender.lid) {
                        senderAccess = findRevealAccessEntry(localDB, [...senderCandidates, resolvedSender.phone, resolvedSender.lid]);
                    }
                }
                const hasValidAccess = Boolean(
                    senderAccess &&
                    (senderAccess.entry.mode === 'unlimited' || Number(senderAccess.entry.remaining) > 0)
                );
                if (!hasValidAccess) {
                    if (isRealGroup) return;
                    await respondWithStrictTiming('❌', async () => {
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج شادو الأساسي فقط! 👑' }, { quoted: mek });
                    });
                    return;
                }
            }

            const targetUser = extractTarget(mek, body);
            if (!targetUser) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, {
                        text: `⚠️ *يرجى تحديد الشخص المراد كشف رقمه!*\n• بالرد على رسالته اكتب: *كشف رقم*\n• أو بالمنشن: *كشف رقم @منشن*`
                    }, { quoted: mek });
                });
                return;
            }

            const resolvedTarget = await resolveTargetPhoneDetails(targetUser, mek, currentConn, from, localDB);
            const targetClean = getCleanNumber(targetUser);
            const mentionTag = targetClean || resolvedTarget.phone || resolvedTarget.lid;

            // خصم الاستخدام المحدود إن لم يكن الحج شادو الأصلي
            let remainingNote = '';
            if (!isAbsoluteOwner && senderAccess && senderAccess.entry.mode === 'limited') {
                const nextRem = Math.max(0, Number(senderAccess.entry.remaining || 1) - 1);
                if (nextRem <= 0) {
                    delete localDB.revealNumberAccess[senderAccess.key];
                    remainingNote = `\n\n🔒 _تم استهلاك المحاولة المسموحة لك بالكامل._`;
                } else {
                    localDB.revealNumberAccess[senderAccess.key].remaining = nextRem;
                    remainingNote = `\n\nℹ️ _المحاولات المتبقية لك:_ ${nextRem}`;
                }
                saveLocalDB(localDB);
            }

            await respondWithStrictTiming('🔍', async () => {
                if (resolvedTarget.phone) {
                    const pIntl = resolvedTarget.phone;
                    const pLocalEg = (pIntl.startsWith('201') && pIntl.length === 12) ? ('01' + pIntl.slice(2)) : '';
                    const resultMsg =
                        `🔍 *نتيجة كشف الرقم:* 📱\n` +
                        `━━━━━━━━━━━━━━━━━━━━\n` +
                        `👤 *الحساب:* @${mentionTag}\n` +
                        `📞 *الرقم الدولي:* +${pIntl}\n` +
                        (pLocalEg ? `🇪🇬 *الرقم المحلي:* ${pLocalEg}\n` : '') +
                        `💬 *رابط الشات المباشر:* https://wa.me/${pIntl}` +
                        (resolvedTarget.lid ? `\n🆔 *معرف الـ LID:* ${resolvedTarget.lid}` : '') +
                        remainingNote;
                    await currentConn.sendMessage(from, {
                        text: resultMsg,
                        mentions: targetUser.includes('@') ? [targetUser] : []
                    }, { quoted: mek });
                } else {
                    const notFoundMsg =
                        `🔍 *نتيجة كشف الرقم:* ⚠️\n` +
                        `━━━━━━━━━━━━━━━━━━━━\n` +
                        `👤 *الحساب:* @${mentionTag}\n` +
                        `🆔 *معرف الحساب (LID):* ${targetClean || targetUser}\n` +
                        `⚠️ *تنبيه:* هذا الحساب يستخدم إخفاء الرقم (اسم مستخدم / LID) ولم يكشف واتساب عن رقمه للبوت في بيانات الجروب أو الجلسات حتى الآن.` +
                        remainingNote;
                    await currentConn.sendMessage(from, {
                        text: notFoundMsg,
                        mentions: targetUser.includes('@') ? [targetUser] : []
                    }, { quoted: mek });
                }
            });
            return;
        }

        // =========================================================================
        // 🚪 [أمر خروج البوت من الجروب (اخرج [الاسم] / اخرج / غادر)]
        // =========================================================================
        if (isRealGroup) {
            let specifiedLeaveName = '';
            let isLeaveCmd = false;
            const leaveRegex1 = /^(?:اخرج|غادر|خروج)(?:\s+(?:يا\s+)?(.+))?$/i;
            const leaveRegex2 = /^(?:يا\s+)?(.+?)\s+(?:اخرج|غادر|خروج)$/i;

            let matchL1 = normalizedBody.match(leaveRegex1);
            let matchL2 = normalizedBody.match(leaveRegex2);

            if (matchL1) {
                isLeaveCmd = true;
                if (matchL1[1]) specifiedLeaveName = normalizeArabic(matchL1[1].replace(/^يا\s+/, '').trim().toLowerCase());
            } else if (matchL2) {
                isLeaveCmd = true;
                if (matchL2[1]) specifiedLeaveName = normalizeArabic(matchL2[1].replace(/^يا\s+/, '').trim().toLowerCase());
            }

            if (['الجروب', 'الروم', 'المجموعة', 'من الجروب', 'من الروم', 'من المجموعة'].includes(specifiedLeaveName)) {
                specifiedLeaveName = '';
            }

            if (isLeaveCmd) {
                if (!isBotOwner) return;

                const matchesThisBot = (
                    specifiedLeaveName === normalizedBotName || 
                    (normalizedCallName && specifiedLeaveName === normalizedCallName) || 
                    specifiedLeaveName === 'الكل' ||
                    (!currentConn.isSubBot && (specifiedLeaveName === 'شادو' || specifiedLeaveName === 'الرئيسي'))
                );

                // مالك البوت الفرعي
                if (isSubBotAdmin && !isAbsoluteOwner) {
                    if (specifiedLeaveName && !matchesThisBot) return;

                    await respondWithStrictTiming('👋', async () => {
                        await currentConn.sendMessage(from, { text: `👋 *بأمر من الحج المالك.. جاري مغادرة بوت (${botName}) للمجموعة الآن! في رعاية الله.* 🤖✨` }, { quoted: mek });
                    });
                    setTimeout(async () => {
                        try { await currentConn.groupLeave(from); } catch (e) {}
                    }, 2000);
                    return;
                }

                // الحج شادو الأصلي
                if (isAbsoluteOwner) {
                    if (specifiedLeaveName) {
                        if (!matchesThisBot) return;

                        await respondWithStrictTiming('👋', async () => {
                            await currentConn.sendMessage(from, { text: `👋 *أمرك يا حج شادو.. جاري مغادرة بوت (${botName}) للمجموعة فوراً! في رعاية الله.* 🤖✨` }, { quoted: mek });
                        });
                        setTimeout(async () => {
                            try { await currentConn.groupLeave(from); } catch (e) {}
                        }, 2000);
                        return;
                    } else {
                        let botsInRoom = [];
                        try {
                            const groupMeta = await currentConn.groupMetadata(from).catch(() => null);
                            if (groupMeta && groupMeta.participants) {
                                const partNums = groupMeta.participants.map(p => p.id.split('@')[0].split(':')[0]);
                                const mainPhone = '201129249396';
                                if (partNums.includes(mainPhone) || partNums.includes(myNumber)) {
                                    botsInRoom.push({ name: 'شادو (البوت الرئيسي)', call: 'شادو', num: mainPhone });
                                }
                                const registry = loadSubBotsRegistry();
                                for (let p in registry) {
                                    if (partNums.includes(p) && p !== mainPhone) {
                                        botsInRoom.push({ 
                                            name: registry[p].botName || 'بوت فرعي', 
                                            call: registry[p].callName || registry[p].botName || p, 
                                            num: p 
                                        });
                                    }
                                }
                            }
                        } catch (_) {}

                        if (botsInRoom.length > 1) {
                            const isPrimary = !currentConn.isSubBot || myNumber === '201129249396';
                            if (isPrimary) {
                                await respondWithStrictTiming('❓', async () => {
                                    let listBots = botsInRoom.map((b, i) => `${i + 1}️⃣ *${b.name}* (اسم النداء: \`${b.call}\`)`).join('\n');
                                    const askMsg = 
                                        `❓ *عايز تخرج أنهو بوت يا حج شادو؟* 🤖🚪\n\n` +
                                        `📍 *البوتات الموجودة في الروم:* \n${listBots}\n\n` +
                                        `💡 *لتحديد البوت المطلوب، اكتب:*\n*(اخرج [اسم البوت أو اسم النداء])*\nمثال:\n` +
                                        `• \`اخرج شادو\`\n` +
                                        `• \`اخرج ${botsInRoom[1]?.call || 'اسم النداء'}\``;
                                    await currentConn.sendMessage(from, { text: askMsg }, { quoted: mek });
                                });
                            }
                            return;
                        }

                        // بوت واحد فقط في الروم
                        await respondWithStrictTiming('👋', async () => {
                            await currentConn.sendMessage(from, { text: `👋 *أمرك يا حج شادو.. جاري مغادرة بوت (${botName}) للمجموعة الآن! في رعاية الله.* 🤖✨` }, { quoted: mek });
                        });
                        setTimeout(async () => {
                            try { await currentConn.groupLeave(from); } catch (e) {}
                        }, 2000);
                        return;
                    }
                }
            }
        }

        // 🛡️ تشغيل ملف الإدارة للخاص والجروبات
        let handledByAdmin = false;
        if (datelsHandler && typeof datelsHandler.before === 'function') {
            handledByAdmin = await datelsHandler.before(mek, currentConn);
        } else if (datelsHandler?.default && typeof datelsHandler.default.before === 'function') {
            handledByAdmin = await datelsHandler.default.before(mek, currentConn);
        }
        if (handledByAdmin) return;

        // 🤖 [أمر الذكاء الاصطناعي الشامل: سؤال <السؤال> / ai <السؤال> أو مناداة البوت باسمه مباشرة مثل "شادو انت بتعمل اي"]
        const aiResult = await handleAiCommand(mek, currentConn, body, {
            sender,
            isRealGroup,
            normalizedBody,
            botName,
            botCallName,
            triggeredByBotName: Boolean(pendingBotNameAiQuestion),
            ...(pendingBotNameAiQuestion ? { forcedQuestion: pendingBotNameAiQuestion } : {})
        });
        if (aiResult && typeof aiResult === 'object' && aiResult.execCommand && !mek._fromAiExec) {
            const cmdToRun = String(aiResult.execCommand).trim();
            let execMek;
            if (mek.message?.imageMessage) {
                execMek = { ...mek, _fromAiExec: true, message: { ...mek.message, imageMessage: { ...mek.message.imageMessage, caption: cmdToRun } }, text: cmdToRun };
            } else if (mek.message?.videoMessage) {
                execMek = { ...mek, _fromAiExec: true, message: { ...mek.message, videoMessage: { ...mek.message.videoMessage, caption: cmdToRun } }, text: cmdToRun };
            } else if (mek.message?.extendedTextMessage) {
                execMek = { ...mek, _fromAiExec: true, message: { ...mek.message, extendedTextMessage: { ...mek.message.extendedTextMessage, text: cmdToRun } }, text: cmdToRun };
            } else {
                execMek = { ...mek, _fromAiExec: true, message: { ...mek.message, conversation: cmdToRun }, text: cmdToRun };
            }
            await handleAllMessages(execMek, currentConn);
            return;
        }
        if (aiResult) return;
        
        const now = Date.now();

        // =========================================================================
        // 🤖 [نظام التنصيب التفاعلي للبوتات الفرعية (Sub-Bots / JadiBot)]
        // =========================================================================

        // 🗑️ فحص وجود تأكيد معلق لحذف بوت فرعي للحج شادو وسؤاله قبل إرسال الإشعار
        if (isAbsoluteOwner && global.pendingSubBotDelete && global.pendingSubBotDelete.has(cleanSender)) {
            const pendingDel = global.pendingSubBotDelete.get(cleanSender);
            // مهلة التأكيد: 3 دقائق
            if (Date.now() - pendingDel.time > 3 * 60 * 1000) {
                global.pendingSubBotDelete.delete(cleanSender);
            } else {
                const normAns = normalizedBody.trim();
                const isYes = ['نعم', 'اه', 'ايوه', 'ايوة', '1', 'ارسل', 'ابعت', 'بلغ'].includes(normAns);
                const isNo = ['لا', 'لأ', 'بدون', 'بدون اشعار', '2', 'متبعتش'].includes(normAns);
                const isCancel = ['الغاء', 'إلغاء', 'خروج', 'stop', 'cancel', '3'].includes(normAns);

                if (isYes || isNo) {
                    global.pendingSubBotDelete.delete(cleanSender);
                    const shouldNotify = isYes;
                    const res = await deleteSubBotRemote(pendingDel.phone, currentConn, shouldNotify);
                    await respondWithStrictTiming('🗑️', async () => {
                        await currentConn.sendMessage(from, { text: res.message }, { quoted: mek });
                    });
                    return;
                } else if (isCancel) {
                    global.pendingSubBotDelete.delete(cleanSender);
                    await respondWithStrictTiming('❌', async () => {
                        await currentConn.sendMessage(from, { text: `❌ تم إلغاء عملية حذف البوت الفرعي (+${pendingDel.phone}).` }, { quoted: mek });
                    });
                    return;
                }
            }
        }

        // 🔄 فحص وجود استفسار معلق لكود اقتران منتهي (عايز كود تاني ولا تلغي العملية)
        const cleanFrom = getCleanNumber(from);
        const retryKey = (global.pendingPairingRetry && (
            (cleanSender && global.pendingPairingRetry.has(cleanSender) ? cleanSender : null) ||
            (cleanFrom && global.pendingPairingRetry.has(cleanFrom) ? cleanFrom : null)
        )) || null;

        if (retryKey && !currentConn.isSubBot) {
            const retryData = global.pendingPairingRetry.get(retryKey);
            const normAns = normalizedBody.trim();
            const wantsNewCode = ['تجديد', 'تجديد الكود', 'جدد', 'كود تاني', 'كود جديد', 'تاني', 'جديد', 'كود', '1', 'اه', 'نعم', 'ايوه', 'ايوة', 'ارسل كود', 'واحد'].includes(normAns);
            const wantsCancel = ['الغاء', 'إلغاء', 'لا', 'لأ', 'خروج', 'stop', 'cancel', '2', 'اتنين', 'اثنين'].includes(normAns);

            if (wantsNewCode) {
                if (retryData.autoCancelTimer) clearTimeout(retryData.autoCancelTimer);
                global.pendingPairingRetry.delete(retryData.adminPhone);
                if (retryData.notifyJid) global.pendingPairingRetry.delete(getCleanNumber(retryData.notifyJid));
                global.pendingPairingRetry.delete(retryKey);

                await respondWithStrictTiming('🔄', async () => {
                    await currentConn.sendMessage(from, { text: '🔄 *أمرك! جاري تجديد واستخراج كود اقتران جديد ساري بنفس البيانات الآن، انتظر ثوانٍ...* ⏳' }, { quoted: mek });
                });

                dispatchBalancedSubBotPairing(
                    retryData.targetPhone,
                    retryData.botName,
                    retryData.callName,
                    retryData.adminPhone,
                    retryData.adminLid,
                    retryData.gender,
                    retryData.personality,
                    currentConn,
                    from,
                    mek
                );
                return;
            } else if (wantsCancel) {
                if (retryData.autoCancelTimer) clearTimeout(retryData.autoCancelTimer);
                global.pendingPairingRetry.delete(retryData.adminPhone);
                if (retryData.notifyJid) global.pendingPairingRetry.delete(getCleanNumber(retryData.notifyJid));
                global.pendingPairingRetry.delete(retryKey);

                try {
                    if (fs.existsSync(retryData.sessionDir)) {
                        fs.rmSync(retryData.sessionDir, { recursive: true, force: true });
                    }
                } catch (_) {}

                // حفظ بيانات البوت الملغي للحفاظ على الخصوصية وإمكانية الاسترجاع عند كتابة (تنصيب)
                saveSavedBotProfile(cleanSender || retryKey, {
                    botName: retryData.botName,
                    callName: retryData.callName,
                    gender: retryData.gender,
                    personality: retryData.personality,
                    targetPhone: retryData.targetPhone,
                    adminPhone: cleanSender || retryData.adminPhone
                });

                await respondWithStrictTiming('🛑', async () => {
                    await currentConn.sendMessage(from, { 
                        text: `❌ *تم إلغاء عملية التنصيب بنجاح.* 🛑\n💡 _تم حفظ بيانات بوتك (${retryData.botName})، لو حبيت ترجع تشغله في أي وقت اكتب فقط (تنصيب)._` 
                    }, { quoted: mek });
                });
                return;
            }
        }

        // 1. فحص وجود عملية تنصيب جارية لهذا المستخدم (تتم حصرياً في الخاص)
        const installKey = installState.has(cleanSender) ? cleanSender : (installState.has(cleanFrom) ? cleanFrom : null);

        if (installKey && !currentConn.isSubBot) {
            const currentInstall = installState.get(installKey);

            // التحقق من انتهاء مهلة الجلسة (3 دقائق)
            if (Date.now() - (currentInstall.createdAt || 0) > 3 * 60 * 1000) {
                removeInstallState(installKey);
                removeInstallState(cleanSender);
                removeInstallState(cleanFrom);
            } else if (!isRealGroup) {
                // معالجة خطوات التنصيب في الخاص فقط

                // إمكانية الإلغاء
                if (['الغاء', 'إلغاء', 'خروج', 'stop', 'cancel'].includes(normalizedBody)) {
                    removeInstallState(cleanSender);
                    removeInstallState(installKey);
                    removeInstallState(cleanFrom);
                    await respondWithStrictTiming('❌', async () => {
                        await currentConn.sendMessage(from, { text: '❌ تم إلغاء عملية تنصيب البوت الفرعي بنجاح.' }, { quoted: mek });
                    });
                    return;
                }

                // 🔄 خطوة الاختيار بين تشغيل البوت القديم المحفوظ أو تنصيب بوت جديد
                if (currentInstall.step === 'CONFIRM_REUSE') {
                    const normAns = normalizedBody.trim();
                    const isOld = ['1', 'القديم', 'قديم', 'بوت قديم', 'تشغيل القديم', 'نعم', 'اه', 'ايوه', 'ايوة', 'واحد'].includes(normAns);
                    const isNew = ['2', 'جديد', 'جديد بوت', 'تنصيب جديد', 'لا', 'لأ', 'اتنين', 'اثنين'].includes(normAns);

                    if (isOld) {
                        const saved = currentInstall.savedProfile;
                        currentInstall.botName = saved.botName;
                        currentInstall.callName = saved.callName || saved.botName;
                        currentInstall.gender = saved.gender || 'male';
                        currentInstall.step = 4; // الانتقال لاختيار الشخصية
                        delete currentInstall.savedProfile;
                        setInstallState(cleanSender, currentInstall, currentConn, from);

                        const askPersonalityText = 
                            `✅ *تم استرجاع بيانات وتسمية بوتك القديم بنجاح!* 🌸\n` +
                            `🏷️ *الاسم الرسمي:* « ${saved.botName} »\n` +
                            `🗣️ *اسم النداء:* « ${saved.callName || saved.botName} »\n` +
                            `👤 *الجنس:* ${saved.gender === 'female' ? 'أنثى 👧' : 'ذكر 👦'}\n\n` +
                            `🎭 *اختار شخصية وأسلوب البوت:*\n` +
                            `• أرسل رقم *(1)* أو اكتب *(محترم)*: بوت مهذب وراقي، بفلتر شتائم ورقابة صارمة ومبيقولش أي ألفاظ 😇✨\n` +
                            `• أرسل رقم *(2)* أو اكتب *(قليل الادب)*: بوت سرسجي ومسخرة، مفيهوش أي فلتر شتائم، بيرد ويشتم ومفتوح على البحري! 😈🔥\n\n` +
                            `❌ للإلغاء في أي وقت اكتب: (الغاء)`;

                        await respondWithStrictTiming('🎭', async () => {
                            await currentConn.sendMessage(from, { text: askPersonalityText }, { quoted: mek });
                        });
                        return;
                    } else if (isNew) {
                        removeSavedBotProfile(cleanSender);
                        currentInstall.step = 1;
                        delete currentInstall.savedProfile;
                        setInstallState(cleanSender, currentInstall, currentConn, from);

                        const startNewText = 
                            `✨ *تمام! هنبدأ تنصيب جديد خطوة بخطوة:* 🆕\n\n` +
                            `1️⃣ *ما هو الاسم الرسمي الذي تريده لبوتك الجديد؟*\n` +
                            `(اكتب الاسم فقط في رسالة، مثال: إمبراطور الظلام / شادو 2 / الصقر الملكي)\n\n` +
                            `❌ للإلغاء في أي وقت اكتب: (الغاء)`;

                        await respondWithStrictTiming('🏷️', async () => {
                            await currentConn.sendMessage(from, { text: startNewText }, { quoted: mek });
                        });
                        return;
                    } else {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { 
                                text: `⚠️ *برجاء الاختيار يا فنان:*\n• أرسل *(1)* أو *(القديم)* لتشغيل بوتك السابق (${currentInstall.savedProfile?.botName})\n• أرسل *(2)* أو *(جديد)* لتنصيب بوت جديد\n• أو اكتب *(الغاء)*` 
                            }, { quoted: mek });
                        });
                        return;
                    }
                }

                // الخطوة 1: اختيار اسم البوت الرسمي
                if (currentInstall.step === 1) {
                    if (['تنصيب', '.تنصيب', 'بوت فرعي', 'جديد بوت', 'jadibot'].includes(normalizedBody)) {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { 
                                text: '⚠️ *كلمة (تنصيب) ليست اسماً للبوت!*\nبرجاء كتابة الاسم الرسمي الذي تريده لبوتك (مثال: إمبراطور الظلام / الصقر / الفهد / شادو 2):' 
                            }, { quoted: mek });
                        });
                        return;
                    }

                    // إزالة علامات التنسيق من الأطراف فقط مع الحفاظ على كل الزخارف والتشكيل والرموز والإيموجي
                    const chosenName = body.trim().replace(/^[*_~`]+|[*_~`]+$/g, '').trim().slice(0, 60);
                    if (!chosenName || chosenName.length < 1) {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { text: '⚠️ برجاء كتابة اسم رسمي واضح لبوتك (مثال: إمبراطور الظلام / شادو 2 / الصقر الملكي):' }, { quoted: mek });
                        });
                        return;
                    }

                    // 🔍 فحص ما إذا كان الاسم مشغولاً ومستخدماً من قبل شخص آخر
                    if (isSubBotNameTaken(chosenName, cleanSender)) {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { 
                                text: `⚠️ *عذراً يا غالي.. هذا الاسم « ${chosenName} » مشغول بالفعل ومستخدم من قبل!* 🚫\nبرجاء اختيار اسم آخر ومميز لبوتك:` 
                            }, { quoted: mek });
                        });
                        return;
                    }

                    currentInstall.step = 2;
                    currentInstall.botName = chosenName;
                    setInstallState(cleanSender, currentInstall, currentConn, from);

                    const step2Text = 
                        `✅ *الاسم الرسمي للبوت:* « ${chosenName} » 🏷️\n\n` +
                        `2️⃣ *ما هو اسم النداء السهل الذي ستنادي به البوت للتحكم به وتوجيه الأوامر له؟*\n` +
                        `• اكتب اسماً سهلاً بدون ألقاب أو زخرفة (مثال: إمبراطور / سوسو / فهد / الصقر)\n` +
                        `• هذا الاسم هو الذي ستتحكم من خلاله في البوت وتوجه له الأوامر وتنده عليه به!\n\n` +
                        `❌ للإلغاء في أي وقت اكتب: (الغاء)`;

                    await respondWithStrictTiming('🗣️', async () => {
                        await currentConn.sendMessage(from, { text: step2Text }, { quoted: mek });
                    });
                    return;
                }

                // الخطوة 2: اختيار اسم النداء السهل
                if (currentInstall.step === 2) {
                    const chosenCall = body.trim().replace(/^[*_~`]+|[*_~`]+$/g, '').trim().slice(0, 40);
                    if (!chosenCall || chosenCall.length < 1) {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { text: '⚠️ برجاء كتابة اسم نداء سهل ومختصر (مثال: إمبراطور / سوسو / فهد):' }, { quoted: mek });
                        });
                        return;
                    }

                    // 🔍 فحص ما إذا كان اسم النداء مشغولاً ومستخدماً من قبل
                    if (isSubBotNameTaken(chosenCall, cleanSender)) {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { 
                                text: `⚠️ *عذراً يا غالي.. اسم النداء « ${chosenCall} » مشغول بالفعل ومستخدم من قبل!* 🚫\nبرجاء كتابة اسم نداء آخر ومميز:` 
                            }, { quoted: mek });
                        });
                        return;
                    }

                    currentInstall.step = 3;
                    currentInstall.callName = chosenCall;
                    setInstallState(cleanSender, currentInstall, currentConn, from);

                    const step3Text = 
                        `✅ *تم اعتماد اسم النداء:* « ${chosenCall} » 🗣️\n\n` +
                        `3️⃣ *حدد جنس وهوية البوت (ذكر أم أنثى)؟*\n` +
                        `• أرسل رقم *(1)* أو اكتب *(ذكر)*: البوت يتكلم بصيغة المذكر (ولد) 👦\n` +
                        `• أرسل رقم *(2)* أو اكتب *(أنثى)*: البوت يتكلم بصيغة المؤنث (بنت) 👧\n\n` +
                        `❌ للإلغاء في أي وقت اكتب: (الغاء)`;

                    await respondWithStrictTiming('👤', async () => {
                        await currentConn.sendMessage(from, { text: step3Text }, { quoted: mek });
                    });
                    return;
                }

                // الخطوة 3: تحديد جنس البوت (ذكر أم أنثى)
                if (currentInstall.step === 3) {
                    let chosenGender = '';
                    if (['1', 'ذكر', 'ولد', 'مذكر', 'راجل', 'رجل'].includes(normalizedBody)) {
                        chosenGender = 'male';
                    } else if (['2', 'انثى', 'أنثى', 'بنت', 'مؤنث', 'ست'].includes(normalizedBody)) {
                        chosenGender = 'female';
                    } else {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { text: '⚠️ برجاء الاختيار بالأرقام أو الكلمات:\n1️⃣ للذكر (ولد) 👦\n2️⃣ للأنثى (بنت) 👧' }, { quoted: mek });
                        });
                        return;
                    }

                    currentInstall.step = 4;
                    currentInstall.gender = chosenGender;
                    setInstallState(cleanSender, currentInstall, currentConn, from);

                    const step4Text = 
                        `✅ *تم تحديد جنس البوت:* « ${chosenGender === 'female' ? 'أنثى 👧' : 'ذكر 👦'} »\n\n` +
                        `4️⃣ *حدد شخصية وأسلوب البوت في الشات والردود:*\n` +
                        `• أرسل رقم *(1)* أو اكتب *(محترم)*: بوت مهذب وراقي، بفلتر شتائم ورقابة صارمة ومبيقولش أي ألفاظ 😇✨\n` +
                        `• أرسل رقم *(2)* أو اكتب *(قليل الادب)*: بوت سرسجي ومسخرة، مفيهوش أي فلتر شتائم، بيرد ويشتم ومفتوح على البحري بدون أي قيود! 😈🔥\n\n` +
                        `⚠️ *تنبيه وإخلاء مسؤولية هامة:* ⚠️\n` +
                        `اختيار بوت (قليل الأدب) يجعله ينطق ويشتم بأقسى الألفاظ والشتائم بدون قيود، وقد يعرض رقم هاتفك للبلاغات والحظر من شركة واتساب! إدارة البوت غير مسؤولة تماماً عن حظر أي رقم يختار هذه الشخصية.\n\n` +
                        `❌ للإلغاء في أي وقت اكتب: (الغاء)`;

                    await respondWithStrictTiming('🎭', async () => {
                        await currentConn.sendMessage(from, { text: step4Text }, { quoted: mek });
                    });
                    return;
                }

                // الخطوة 4: تحديد شخصية البوت (محترم أم قليل الأدب)
                if (currentInstall.step === 4) {
                    let chosenPersonality = '';
                    if (['1', 'محترم', 'مؤدب', 'راقي', 'مؤدبين'].includes(normalizedBody)) {
                        chosenPersonality = 'respectful';
                    } else if (['2', 'قليل الادب', 'قليل ادب', 'قليل أدب', 'سرسجي', 'مسخره', 'مسخرة', 'بيشتم'].includes(normalizedBody)) {
                        chosenPersonality = 'bad';
                    } else {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { text: '⚠️ برجاء الاختيار بالأرقام أو الكلمات:\n1️⃣ محترم (بفلتر شتائم وردود مهذبة) 😇✨\n2️⃣ قليل الأدب (سرسجي ومفتوح بدون قيود) 😈🔥\n\n⚠️ ملاحظة: اختيار (قليل الأدب) على مسؤوليتك الشخصية تجنباً لحظر رقمك من واتساب.' }, { quoted: mek });
                        });
                        return;
                    }

                    currentInstall.step = 5;
                    currentInstall.personality = chosenPersonality;
                    setInstallState(cleanSender, currentInstall, currentConn, from);

                    const step5Text = 
                        `✅ *تم تحديد شخصية البوت:* « ${chosenPersonality === 'bad' ? 'قليل الأدب 😈🔥 (على مسؤوليتك الكاملة)' : 'محترم 😇✨'} »\n\n` +
                        `5️⃣ *ما هو رقم الهاتف الذي تريد تشغيله كـ (بوت) وربطه بالكود؟*\n` +
                        `• اكتب رقم الهاتف الذي سيصبح بوتاً (مثال: 01012345678 أو 201012345678)\n` +
                        `• أو اكتب *(رقمي)* إذا كان هذا الرقم الذي تراسلني منه هو نفسه الذي تريد تحويله لبوت.\n\n` +
                        `❌ للإلغاء في أي وقت اكتب: (الغاء)`;

                    await respondWithStrictTiming('📱', async () => {
                        await currentConn.sendMessage(from, { text: step5Text }, { quoted: mek });
                    });
                    return;
                }

                // الخطوة 5: رقم هاتف البوت
                if (currentInstall.step === 5) {
                    let targetBotPhone = '';
                    const isSelf = ['رقمي', 'نفسه', 'نفس الرقم', 'نفس رقمي', 'حسابي', 'ده', 'انا', 'أنا'].includes(normalizedBody);
                    if (isSelf) {
                        const resolved = await resolveUserPhoneNumber(mek, currentConn, localDB);
                        if (resolved) {
                            targetBotPhone = resolved;
                        } else {
                            await respondWithStrictTiming('⚠️', async () => {
                                await currentConn.sendMessage(from, { 
                                    text: '⚠️ حسابك يظهر برمز مشفر داخل واتساب (LID) تعذر استخراج رقم الشريحة منه تلقائياً لاستخراج كود الاقتران!\nبرجاء كتابة رقم هاتف البوت بالأرقام (مثال: 01012345678 أو 201012345678):' 
                                }, { quoted: mek });
                            });
                            return;
                        }
                    } else {
                        targetBotPhone = cleanPhoneNumber(body);
                    }

                    if (!targetBotPhone || targetBotPhone.length < 10 || targetBotPhone.length > 13) {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { text: '❌ هذا الرقم غير صالح!\nبرجاء كتابة رقم هاتف البوت بشكل صحيح (مثال: 01012345678 أو 201012345678)\nأو اكتب (رقمي) لاستخدام رقمك الحالي:' }, { quoted: mek });
                        });
                        return;
                    }

                    currentInstall.step = 6;
                    currentInstall.targetPhone = targetBotPhone;
                    setInstallState(cleanSender, currentInstall, currentConn, from);

                    const step6Text = 
                        `✅ *تم تحديد رقم البوت:* « +${targetBotPhone} » 📱\n\n` +
                        `6️⃣ *من هو الحج الأساسي (المالك والمتحكم الكامل بالبوت)؟*\n` +
                        `• اكتب رقم الحج الأساسي مع كود الدولة (مثال: 01012345678 أو 201012345678)\n` +
                        `• أو اكتب كلمة *(رقمي)* أو *(نفسي)* لتعيين نفسك أنت الحج الأساسي لهذا البوت!\n\n` +
                        `❌ للإلغاء في أي وقت اكتب: (الغاء)`;

                    await respondWithStrictTiming('👑', async () => {
                        await currentConn.sendMessage(from, { text: step6Text }, { quoted: mek });
                    });
                    return;
                }

                // الخطوة 6: رقم الحج الأساسي والتعرف على LID وإطلاق كود الربط
                if (currentInstall.step === 6) {
                    let adminPhone = '';
                    let adminLid = '';

                    const isSelf = ['رقمي', 'نفسي', 'نفسه', 'انا', 'أنا', 'نفس الرقم', 'حسابي', 'ده', 'نفس'].includes(normalizedBody);

                    if (isSelf) {
                        const resolvedPhone = await resolveUserPhoneNumber(mek, currentConn, localDB);
                        if (resolvedPhone) {
                            adminPhone = resolvedPhone;
                        } else if (currentInstall.targetPhone && currentInstall.targetPhone.length <= 13) {
                            adminPhone = currentInstall.targetPhone;
                        } else {
                            adminPhone = cleanPhoneNumber(cleanSender);
                        }

                        if (sender.endsWith('@lid') || from.endsWith('@lid') || cleanSender.length > 13) {
                            adminLid = cleanSender;
                        }
                    } else {
                        const ctx = mek.message?.extendedTextMessage?.contextInfo;
                        const bodyDigits = body.replace(/[^0-9]/g, '');
                        let rawAdmin = '';

                        // 1. أولوية عليا: إذا كتب المستخدم أرقاماً في نص الرسالة، فهذا هو رقم الحج المطلوب تعيينه
                        if (bodyDigits.length >= 8) {
                            rawAdmin = bodyDigits;
                        } else if (ctx?.mentionedJid && ctx.mentionedJid.length > 0) {
                            // 2. إذا قام بعمل منشن لشخص
                            rawAdmin = ctx.mentionedJid[0];
                        } else if (ctx?.participant) {
                            // 3. إذا اقتبس رسالة شخص آخر (مع التأكد أنها ليست رسالة البوت نفسه)
                            const myId = currentConn.user?.id?.split(':')[0]?.replace(/[^0-9]/g, '');
                            const partNum = ctx.participant.split(':')[0]?.replace(/[^0-9]/g, '');
                            if (partNum && partNum !== myId && partNum !== '201229409956') {
                                rawAdmin = ctx.participant;
                            } else {
                                rawAdmin = body;
                            }
                        } else {
                            rawAdmin = body;
                        }

                        let cleaned = cleanPhoneNumber(rawAdmin) || getCleanNumber(rawAdmin);
                        if (cleaned && cleaned.length >= 10 && cleaned.length <= 13) {
                            adminPhone = cleaned;
                        } else {
                            adminPhone = cleaned;
                            if (rawAdmin.includes('@lid') || cleaned.length > 13) {
                                adminLid = cleaned;
                            }
                        }
                        if (!adminLid && localDB.lidMap?.[adminPhone]) {
                            adminLid = localDB.lidMap[adminPhone];
                        }
                    }

                    if (!adminPhone || adminPhone.length < 5) {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { 
                                text: '❌ تعذر التعرف على هوية أو رقم الحج الأساسي!\nبرجاء كتابة الرقم بالأرقام (مثال: 01012345678 أو 201012345678)\nأو اكتب كلمة (رقمي) أو (نفسي) لتعيين حسابك الحالي:' 
                            }, { quoted: mek });
                        });
                        return;
                    }

                    // استخراج الـ LID بطريقة سريعة مع مهلة مناسبة لتجنب أي تعليق
                    if (!adminLid && adminPhone.length <= 13) {
                        try {
                            const lidPromise = (async () => {
                                const waCheck = await currentConn.onWhatsApp(`${adminPhone}@s.whatsapp.net`);
                                if (waCheck && waCheck[0]?.lid) {
                                    return waCheck[0].lid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                                }
                                return '';
                            })();
                            const timeoutPromise = new Promise(resolve => setTimeout(() => resolve(''), 2500));
                            adminLid = await Promise.race([lidPromise, timeoutPromise]);
                        } catch (_) {}
                    }

                    // إذا كان الحج هو نفس القائم بالتنصيب أو حسابه يطابق الرقم
                    if (!adminLid) {
                        const myResolved = await resolveUserPhoneNumber(mek, currentConn, localDB);
                        if (isSelf || myResolved === adminPhone || cleanSender === adminPhone || cleanPhoneNumber(cleanSender) === adminPhone) {
                            if (sender.endsWith('@lid') || cleanSender.length > 13) {
                                adminLid = cleanSender;
                            }
                        }
                    }

                    if (adminPhone && adminLid) {
                        localDB.lidMap[adminPhone] = adminLid;
                        localDB.lidMap[adminLid] = adminPhone;
                        saveLocalDB(localDB);
                    }

                    const finalBotName = currentInstall.botName || 'بوت فرعي';
                    const finalCallName = currentInstall.callName || finalBotName;
                    const finalBotGender = currentInstall.gender || 'male';
                    const finalBotPersonality = currentInstall.personality || 'respectful';
                    const finalBotPhone = currentInstall.targetPhone;
                    removeInstallState(installKey);
                    removeInstallState(cleanSender);
                    removeInstallState(cleanFrom);

                    await respondWithStrictTiming('⏳', async () => {
                        await currentConn.sendMessage(from, { 
                            text: `⏳ *جاري تجهيز الخادم وإنشاء كود الربط لبوتك (${finalBotName} - نداء: ${finalCallName})...*\n👤 الجنس: ${finalBotGender === 'female' ? 'أنثى 👧' : 'ذكر 👦'}\n🎭 الشخصية: ${finalBotPersonality === 'bad' ? 'قليل الأدب 😈🔥' : 'محترم 😇✨'}\n📱 رقم البوت: +${finalBotPhone}\n👑 الحج الأساسي: +${adminPhone}${adminLid ? ` (ID: ${adminLid})` : ''}\nبرجاء الانتظار بضع ثوانٍ ⚡` 
                        }, { quoted: mek });
                    });

                    // تشغيل كود الاقتران بالتوزيع المتساوي على السيرفرات مع التقاط أي استثناء
                    dispatchBalancedSubBotPairing(finalBotPhone, finalBotName, finalCallName, adminPhone, adminLid, finalBotGender, finalBotPersonality, currentConn, from, mek).catch(err => {
                        console.error('⚠️ [Pairing Execution Error]:', err?.message || err);
                    });
                    return;
                }
            }
        }

        // ⚙️ متابعة خطوات تعديل البوت الفرعي التفاعلية خطوة بخطوة
        if (editBotSessions.has(cleanSender)) {
            const editSession = editBotSessions.get(cleanSender);
            if (editSession && (!editSession.chat || editSession.chat === from)) {
                if (['الغاء', 'إلغاء', 'cancel', 'خروج', 'stop'].includes(normalizedBody)) {
                    clearEditBotSession(cleanSender);
                    await respondWithStrictTiming('🚫', async () => {
                        await currentConn.sendMessage(from, { text: '🚫 *تم إلغاء عملية تعديل البوت بنجاح!*' }, { quoted: mek });
                    });
                    return;
                }

                // تجديد التايمر لدقيقتين إضافيتين
                if (editBotTimers.has(cleanSender)) {
                    clearTimeout(editBotTimers.get(cleanSender));
                    const t = setTimeout(() => { clearEditBotSession(cleanSender); }, 2 * 60 * 1000);
                    editBotTimers.set(cleanSender, t);
                }

                const botPhone = editSession.botPhone;

                // الخطوة 1: اختيار الإعداد المراد تعديله
                if (editSession.step === 'CHOOSE_FIELD') {
                    // فحص محاولة تعديل الرقم ومنعها فوراً
                    if (normalizedBody.includes('رقم') || normalizedBody.includes('الرقم') || normalizedBody === '5') {
                        await respondWithStrictTiming('🚫', async () => {
                            await currentConn.sendMessage(from, {
                                text: '🚫 *غير مسموح بتعديل رقم البوت!* 🔒\nرقم البوت مرتبط بالجلسة ومحمي ولا يمكن تغييره.\n\n💡 يمكنك فقط تعديل:\n1️⃣ الاسم\n2️⃣ اسم النداء\n3️⃣ الشخصية\n4️⃣ النوع\n\n✍️ اختر رقم أو اسم الإعداد المراد تعديله:'
                            }, { quoted: mek });
                        });
                        return;
                    }

                    // 1. تعديل الاسم
                    if (normalizedBody === '1' || normalizedBody === 'الاسم' || normalizedBody === 'اسم') {
                        editSession.step = 'SET_NAME';
                        await respondWithStrictTiming('✍️', async () => {
                            await currentConn.sendMessage(from, {
                                text: '👤 *[ تعديل اسم البوت ]*\n\n✍️ أرسل الآن الاسم الجديد الذي تريده لبوتك:\n_(مثال: رعد / الزعيم / شادو)_'
                            }, { quoted: mek });
                        });
                        return;
                    }

                    // 2. تعديل اسم النداء
                    if (normalizedBody === '2' || normalizedBody === 'اسم النداء' || normalizedBody === 'النداء' || normalizedBody === 'نداء') {
                        editSession.step = 'SET_CALL_NAME';
                        await respondWithStrictTiming('🏷️', async () => {
                            await currentConn.sendMessage(from, {
                                text: '🏷️ *[ تعديل اسم النداء ]*\n\n✍️ أرسل الآن اسم النداء الجديد للبوت:\n_(مثال: شادو / سيدي / معلم)_'
                            }, { quoted: mek });
                        });
                        return;
                    }

                    // 3. تعديل الشخصية
                    if (normalizedBody === '3' || normalizedBody === 'الشخصية' || normalizedBody === 'الشخصيه' || normalizedBody === 'شخصية') {
                        editSession.step = 'SET_PERSONALITY';
                        await respondWithStrictTiming('🎭', async () => {
                            await currentConn.sendMessage(from, {
                                text: '🎭 *[ تعديل شخصية البوت ]*\n━━━━━━━━━━━━━━━━━━━━\n1️⃣ - *محترمة* (😇 مؤدب وذوق ولبق)\n2️⃣ - *شريرة* (😈 مرح وجريء وتلقيح)\n\n✍️ _اكتب (محترمة) أو (شريرة) أو الرقم (1 أو 2):_'
                            }, { quoted: mek });
                        });
                        return;
                    }

                    // 4. تعديل النوع
                    if (normalizedBody === '4' || normalizedBody === 'النوع' || normalizedBody === 'نوع') {
                        editSession.step = 'SET_GENDER';
                        await respondWithStrictTiming('⚧️', async () => {
                            await currentConn.sendMessage(from, {
                                text: '⚧️ *[ تعديل نوع البوت ]*\n━━━━━━━━━━━━━━━━━━━━\n1️⃣ - *ذكر* (👦 صيغة مذكر: معاك، أقدر، جاهز)\n2️⃣ - *أنثى* (👧 صيغة مؤنث: معاكي، أقدر أساعدك، جاهزة)\n\n✍️ _اكتب (ذكر) أو (أنثى) أو الرقم (1 أو 2):_'
                            }, { quoted: mek });
                        });
                        return;
                    }

                    await respondWithStrictTiming('⚠️', async () => {
                        await currentConn.sendMessage(from, {
                            text: '⚠️ *اختيار غير معروف!*\nيرجى كتابة رقم أو اسم الإعداد المراد تعديله:\n1️⃣ الاسم\n2️⃣ اسم النداء\n3️⃣ الشخصية\n4️⃣ النوع\n_(أو اكتب "إلغاء" للخروج)_'
                        }, { quoted: mek });
                    });
                    return;
                }

                // تطبيق تعديل الاسم
                if (editSession.step === 'SET_NAME') {
                    const newName = body.trim();
                    if (!newName || newName.length > 30) {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { text: '⚠️ يرجى إرسال اسم مناسب لا يتجاوز 30 حرفاً:' }, { quoted: mek });
                        });
                        return;
                    }
                    const ok = updateSubBotName(botPhone, newName);
                    clearEditBotSession(cleanSender);
                    await respondWithStrictTiming('✅', async () => {
                        if (ok) {
                            await currentConn.sendMessage(from, { text: `✅ *تم تحديث اسم البوت بنجاح!* 🎉\n\n👤 *الاسم الجديد:* ${newName}` }, { quoted: mek });
                        } else {
                            await currentConn.sendMessage(from, { text: '❌ تعذر تحديث الاسم، يرجى المحاولة مرة أخرى لاحقاً.' }, { quoted: mek });
                        }
                    });
                    return;
                }

                // تطبيق تعديل اسم النداء
                if (editSession.step === 'SET_CALL_NAME') {
                    const newCallName = body.trim();
                    if (!newCallName || newCallName.length > 30) {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { text: '⚠️ يرجى إرسال اسم نداء مناسب لا يتجاوز 30 حرفاً:' }, { quoted: mek });
                        });
                        return;
                    }
                    const ok = updateSubBotCallName(botPhone, newCallName);
                    clearEditBotSession(cleanSender);
                    await respondWithStrictTiming('✅', async () => {
                        if (ok) {
                            await currentConn.sendMessage(from, { text: `✅ *تم تحديث اسم النداء بنجاح!* 🎉\n\n🏷️ *اسم النداء الجديد:* ${newCallName}` }, { quoted: mek });
                        } else {
                            await currentConn.sendMessage(from, { text: '❌ تعذر تحديث اسم النداء، يرجى المحاولة مرة أخرى لاحقاً.' }, { quoted: mek });
                        }
                    });
                    return;
                }

                // تطبيق تعديل الشخصية
                if (editSession.step === 'SET_PERSONALITY') {
                    let newPersonality = '';
                    if (normalizedBody.includes('شرير') || normalizedBody.includes('شريرة') || normalizedBody === '2') {
                        newPersonality = 'evil';
                    } else if (normalizedBody.includes('محترم') || normalizedBody.includes('محترمة') || normalizedBody === '1') {
                        newPersonality = 'respectful';
                    } else {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { text: '⚠️ يرجى اختيار (محترمة) أو (شريرة) أو كتابة 1 أو 2:' }, { quoted: mek });
                        });
                        return;
                    }
                    const ok = updateSubBotPersonality(botPhone, newPersonality);
                    clearEditBotSession(cleanSender);
                    await respondWithStrictTiming('✅', async () => {
                        if (ok) {
                            const pName = newPersonality === 'evil' ? 'شريرة 😈' : 'محترمة 😇';
                            await currentConn.sendMessage(from, { text: `✅ *تم تحديث شخصية البوت بنجاح!* 🎉\n\n🎭 *الشخصية الجديدة:* ${pName}` }, { quoted: mek });
                        } else {
                            await currentConn.sendMessage(from, { text: '❌ تعذر تحديث الشخصية، يرجى المحاولة مرة أخرى لاحقاً.' }, { quoted: mek });
                        }
                    });
                    return;
                }

                // تطبيق تعديل النوع
                if (editSession.step === 'SET_GENDER') {
                    let newGender = '';
                    if (normalizedBody.includes('انثى') || normalizedBody.includes('أنثى') || normalizedBody.includes('بنت') || normalizedBody === '2') {
                        newGender = 'female';
                    } else if (normalizedBody.includes('ذكر') || normalizedBody.includes('ولد') || normalizedBody === '1') {
                        newGender = 'male';
                    } else {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { text: '⚠️ يرجى اختيار (ذكر) أو (أنثى) أو كتابة 1 أو 2:' }, { quoted: mek });
                        });
                        return;
                    }
                    const ok = updateSubBotGender(botPhone, newGender);
                    clearEditBotSession(cleanSender);
                    await respondWithStrictTiming('✅', async () => {
                        if (ok) {
                            const gName = newGender === 'female' ? 'أنثى 👧' : 'ذكر 👦';
                            await currentConn.sendMessage(from, { text: `✅ *تم تحديث نوع البوت بنجاح!* 🎉\n\n⚧️ *النوع الجديد:* ${gName}` }, { quoted: mek });
                        } else {
                            await currentConn.sendMessage(from, { text: '❌ تعذر تحديث النوع، يرجى المحاولة مرة أخرى لاحقاً.' }, { quoted: mek });
                        }
                    });
                    return;
                }
            }
        }

        // 🪪 متابعة خطوات تسجيل وتحديث البطاقة الشخصية التفاعلية خطوة بخطوة
        if (registerSessions.has(cleanSender)) {
            const regSession = registerSessions.get(cleanSender);
            if (regSession && (!regSession.chat || regSession.chat === from)) {
                if (['الغاء', 'إلغاء', 'cancel', 'خروج', 'stop'].includes(normalizedBody)) {
                    clearRegisterSession(cleanSender);
                    await respondWithStrictTiming('🚫', async () => {
                        await currentConn.sendMessage(from, { text: '🚫 *تم إلغاء عملية التسجيل بنجاح!*' }, { quoted: mek });
                    });
                    return;
                }

                // تجديد التايمر لدقيقتين إضافيتين
                if (registerTimers.has(cleanSender)) {
                    clearTimeout(registerTimers.get(cleanSender));
                    const t = setTimeout(() => { clearRegisterSession(cleanSender); }, 2 * 60 * 1000);
                    registerTimers.set(cleanSender, t);
                }

                // الخطوة 1: استلام الاسم والسؤال عن السن / العمر
                if (regSession.step === 1) {
                    const chosenName = body.trim();
                    if (!chosenName || chosenName.length > 50) {
                        await respondWithStrictTiming('⚠️', async () => {
                            await currentConn.sendMessage(from, { text: '⚠️ يرجى كتابة اسم مناسب (أقل من 50 حرف):' }, { quoted: mek });
                        });
                        return;
                    }
                    regSession.name = chosenName;
                    regSession.step = 2;
                    await respondWithStrictTiming('🎂', async () => {
                        const askAgeMsg = 
                            `✅ عاش يا *${chosenName}*! 👤✨\n\n` +
                            `━━━━━━━━━━━━━━━━━━━━\n` +
                            `🎂 *[ الخطوة 2 من 4 ]*\n` +
                            `عندك كام سنة؟ (اكتب عمرك، مثال: *20*)`;
                        await currentConn.sendMessage(from, { text: askAgeMsg }, { quoted: mek });
                    });
                    return;
                }

                // الخطوة 2: استلام السن والسؤال عن الحالة الاجتماعية
                if (regSession.step === 2) {
                    const chosenAge = body.trim();
                    regSession.age = chosenAge;
                    regSession.step = 3;
                    await respondWithStrictTiming('💍', async () => {
                        const askStatusMsg = 
                            `✅ تمام! 🎂\n\n` +
                            `━━━━━━━━━━━━━━━━━━━━\n` +
                            `💍 *[ الخطوة 3 من 4 ]*\n` +
                            `ما هي حالتك الاجتماعية؟ (مثال: *أعزب* | *مرتبط* | *متزوج* | *خاطب*)`;
                        await currentConn.sendMessage(from, { text: askStatusMsg }, { quoted: mek });
                    });
                    return;
                }

                // الخطوة 3: استلام الحالة والسؤال عن البايو / النبذة
                if (regSession.step === 3) {
                    const chosenStatus = body.trim();
                    regSession.status = chosenStatus;
                    regSession.step = 4;
                    await respondWithStrictTiming('✍️', async () => {
                        const askBioMsg = 
                            `✅ زي الفل! 💍\n\n` +
                            `━━━━━━━━━━━━━━━━━━━━\n` +
                            `✍️ *[ الخطوة 4 من 4 والأخيرة ]*\n` +
                            `اكتب نبذة أو بايو يعبر عنك وعن شخصيتك:`;
                        await currentConn.sendMessage(from, { text: askBioMsg }, { quoted: mek });
                    });
                    return;
                }

                // الخطوة 4: استلام البايو وإتمام التسجيل وتحديث البروفايل
                if (regSession.step === 4) {
                    const chosenBio = body.trim();
                    regSession.bio = chosenBio;

                    let userProf = findUserData(sender, localDB);
                    if (!userProf) {
                        userProf = {
                            name: regSession.name, age: regSession.age, status: regSession.status, bio: chosenBio,
                            points: 1000, level: 1, joinedAt: getArabicDateTime(), hasRegistered: true, isInfinite: false
                        };
                    } else {
                        if (!isAbsoluteOwner && !isMainHajj && !userProf.isInfinite) {
                            if (userProf.hasRegistered) {
                                userProf.points = Math.max(0, (userProf.points || 0) - 20);
                            }
                        }
                        userProf.name = regSession.name;
                        userProf.age = regSession.age;
                        userProf.status = regSession.status;
                        userProf.bio = chosenBio;
                        userProf.joinedAt = userProf.joinedAt || getArabicDateTime();
                        userProf.hasRegistered = true;
                    }

                    if (isAbsoluteOwner || isMainHajj) {
                        userProf.isInfinite = true;
                        userProf.points = 999999999999;
                        userProf.level = 999;
                    }

                    localDB.users[standardSenderJid] = { ...userProf };
                    localDB.users[`${cleanSender}@lid`] = { ...userProf };
                    localDB.users[sender] = { ...userProf };
                    let mappedSender = localDB.lidMap?.[cleanSender];
                    if (mappedSender) {
                        localDB.users[`${mappedSender}@s.whatsapp.net`] = { ...userProf };
                        localDB.users[`${mappedSender}@lid`] = { ...userProf };
                    }
                    for (const key of Object.keys(localDB.users)) {
                        let cleanKey = getCleanNumber(key);
                        if (cleanKey === cleanSender || (mappedSender && cleanKey === mappedSender)) {
                            localDB.users[key] = { ...userProf };
                        }
                    }
                    if (isAbsoluteOwner) {
                        localDB.users['194961618301016@s.whatsapp.net'] = { ...userProf };
                        localDB.users['201129249396@s.whatsapp.net'] = { ...userProf };
                        localDB.users['194961618301016@lid'] = { ...userProf };
                        localDB.users['201229409956@s.whatsapp.net'] = { ...userProf };
                    }
                    saveLocalDB(localDB);

                    clearRegisterSession(cleanSender);

                    await respondWithStrictTiming('🎉', async () => {
                        let successText = 
                            `🎉 *تم تسجيل بطاقتك وتحديث بروفايلك بنجاح!* 🪪✨\n\n` +
                            `• 👤 *الاسم:* ${userProf.name}\n` +
                            `• 🎂 *السن:* ${userProf.age}\n` +
                            `• 💍 *الحالة:* ${userProf.status}\n` +
                            `• ✍️ *البايو:* ${userProf.bio}\n` +
                            `• 🪙 *رصيد النقاط:* [ ${userProf.isInfinite ? '♾️ لا نهائي' : userProf.points} ] نقطة\n\n` +
                            `💡 _اكتب *(بروفايل)* أو *(بطاقتي)* في أي وقت لعرض بطاقتك الشخصية._`;
                        await currentConn.sendMessage(from, { text: successText }, { quoted: mek });
                    });
                    return;
                }
            }
        }

        // 2. أمر بدء التنصيب
        if (['تنصيب', '.تنصيب', 'تنصيب بوت', 'بوت فرعي', 'جديد بوت', 'jadibot'].includes(normalizedBody)) {
            // توجيه مستخدمي البوتات الفرعية لموقع التنصيب وتليجرام
            if (currentConn.isSubBot) {
                const subBotNotice = 
                    `⚠️ *عفواً يا فنان/ة! التنصيب متاح عبر موقع التنصيب الرسمي وتليجرام:* 👑🤖\n\n` +
                    `🌐 *موقع التنصيب الذاتي السريع (اختر اسمك وشخصيتك بضغطة واحدة):*\n` +
                    `https://shadow-bott.web.app/\n\n` +
                    `🔵 *أو عبر بوت وقناة تليجرام:*\n` +
                    `https://t.me/Shadowcomm_bot\n\n` +
                    `📢 *قناة التحديثات على واتساب:*\n` +
                    `https://whatsapp.com/channel/0029VbDsDKlKgsNryj6w0A1F\n\n` +
                    `✨ ادخل الموقع، اكتب رقمك، وهيطلعلك كود الاقتران وباسورد سري خاص ببوتك مجاناً! 🚀`;

                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, { text: subBotNotice }, { quoted: mek });
                });
                return;
            }

            // فحص وجود بروفايل بوت محفوظ مسبقاً لهذا الرقم خصيصاً (للحفاظ على الخصوصية التامة)
            const savedProfiles = loadSavedBotProfiles();
            const userSaved = savedProfiles[cleanSender];

            if (userSaved && userSaved.botName) {
                const restorePrompt = 
                    `✨ *مرحباً بك في نظام تنصيب البوتات الفرعية (Sub-Bot)!* 🤖\n\n` +
                    `👑 لقينا عندك إعدادات بوت محفوظ برقمك باسم: *( ${userSaved.botName} )* 🏷️\n` +
                    `• 👤 *الجنس:* ${userSaved.gender === 'female' ? 'أنثى 👧' : 'ذكر 👦'}\n` +
                    `• 🎭 *الشخصية:* ${userSaved.personality === 'bad' ? 'قليل الأدب 😈🔥' : 'محترم 😇✨'}\n` +
                    (userSaved.targetPhone ? `• 📱 *الرقم السابق:* +${userSaved.targetPhone}\n` : '') +
                    `\n❓ *تحب تشغل وترجع بوتك القديم ولا تنصب بوت جديد؟*\n\n` +
                    `1️⃣ أرسل *(1)* أو *(القديم)* ➔ لإعادة تشغيل بوتك القديم بنفس الاسم والإعدادات فوراً ⚡\n` +
                    `2️⃣ أرسل *(2)* أو *(جديد)* ➔ لبدء تنصيب جديد واختيار اسم وشخصية جديدة 🆕\n\n` +
                    `❌ للإلغاء في أي وقت اكتب: (الغاء)`;

                if (isRealGroup) {
                    await respondWithStrictTiming('🔒', async () => {
                        await currentConn.sendMessage(from, { 
                            text: `⚠️ *عفواً يا فنان! عملية تنصيب البوت تتم حصرياً في الخاص لسرية كود الربط وأمان حسابك.*\n💬 تم إرسال رسالة البدء لك في الخاص.. افتح الشات الخاص مع البوت وابدأ فوراً! 🚀` 
                        }, { quoted: mek });
                    });
                    const privateJid = `${cleanSender}@s.whatsapp.net`;
                    setInstallState(cleanSender, { step: 'CONFIRM_REUSE', savedProfile: userSaved }, currentConn, privateJid);
                    try {
                        await currentConn.sendMessage(privateJid, { text: restorePrompt });
                    } catch (_) {}
                    return;
                }

                setInstallState(cleanSender, { step: 'CONFIRM_REUSE', savedProfile: userSaved, otherKey: cleanFrom }, currentConn, from);
                if (cleanFrom) setInstallState(cleanFrom, { step: 'CONFIRM_REUSE', savedProfile: userSaved, otherKey: cleanSender }, currentConn, from);

                await respondWithStrictTiming('🤖', async () => {
                    await currentConn.sendMessage(from, { text: restorePrompt }, { quoted: mek });
                });
                return;
            }

            // إذا كُتب الأمر داخل جروب، نحوله فوراً إلى الخاص للأمان والسرية
            if (isRealGroup) {
                await respondWithStrictTiming('🔒', async () => {
                    await currentConn.sendMessage(from, { 
                        text: `⚠️ *عفواً يا فنان! عملية تنصيب البوت تتم حصرياً في الخاص لسرية كود الربط وأمان حسابك.*\n💬 تم إرسال رسالة البدء لك في الخاص.. افتح الشات الخاص مع البوت وابدأ فوراً! 🚀` 
                    }, { quoted: mek });
                });

                const privateJid = `${cleanSender}@s.whatsapp.net`;
                const startInstallText = 
                    `✨ *مرحباً بك في نظام تنصيب البوتات الفرعية (Sub-Bot)!* 🤖\n\n` +
                    `يمكنك ربط وتشغيل نسخة كاملة من البوت برقم هاتف خاص بك مجاناً!\n` +
                    `👑 ستكون أنت *الحج الأساسي* على بوتك وتتحكم فيه بالكامل.\n\n` +
                    `1️⃣ *ما هو الاسم الرسمي الذي تريده لبوتك؟*\n` +
                    `(اكتب الاسم فقط في رسالة، مثال: إمبراطور الظلام / شادو 2 / الصقر الملكي)\n\n` +
                    `❌ للإلغاء في أي وقت اكتب: (الغاء)`;

                setInstallState(cleanSender, { step: 1 }, currentConn, privateJid);
                try {
                    await currentConn.sendMessage(privateJid, { text: startInstallText });
                } catch (_) {}
                return;
            }

            // إذا كُتب في الخاص مباشرة
            setInstallState(cleanSender, { step: 1, otherKey: cleanFrom }, currentConn, from);
            if (cleanFrom) setInstallState(cleanFrom, { step: 1, otherKey: cleanSender }, currentConn, from);

            const startInstallText = 
                `✨ *مرحباً بك في نظام تنصيب البوتات الفرعية (Sub-Bot)!* 🤖\n\n` +
                `يمكنك ربط وتشغيل نسخة كاملة من البوت برقم هاتف خاص بك مجاناً!\n` +
                `👑 ستكون أنت *الحج الأساسي* على بوتك وتتحكم فيه بالكامل، مع احتفاظ الحج شادو بالإشراف العام.\n\n` +
                `1️⃣ *ما هو الاسم الرسمي الذي تريده لبوتك؟*\n` +
                `(اكتب الاسم فقط في رسالة، مثال: إمبراطور الظلام / شادو 2 / الصقر الملكي)\n\n` +
                `❌ للإلغاء في أي وقت اكتب: (الغاء)`;

            await respondWithStrictTiming('🤖', async () => {
                await currentConn.sendMessage(from, { text: startInstallText }, { quoted: mek });
            });
            return;
        }

        // =========================================================================
        // 👑 [أوامر إدارة البوتات الفرعية - للحج شادو والتحقق من عدد المنصبين]
        // =========================================================================
        const isHowManySubBotsCmd = (
            /^(?:\.|\/)?(كام|كم|عدد)\s*(?:عدد\s*)?(تنصيب|بوت|بوتات|فرعي)/i.test(normalizedBody) ||
            /^(?:\.|\/)?(البوتات\s*الفرعية|البوتات\s*الفرعيه|بوتات\s*فرعية|بوتات\s*فرعيه|قائمة\s*التنصيب|قائمه\s*التنصيب|لوحة\s*التنصيب|لوحه\s*التنصيب|احصائيات\s*التنصيب|إحصائيات\s*التنصيب|subbots|bots)/i.test(normalizedBody)
        );

        if (isHowManySubBotsCmd) {
            if (!isAbsoluteOwner) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            const rep = getSubBotsReport();
            const headerText = 
                `╭━━━〔 🤖 *لوحة إحصائيات البوتات الفرعية* 〕━━━╮\n` +
                `┃ 🤖 *إجمالي البوتات المنصبة:* ${rep.total}\n` +
                `┃ 🟢 *البوتات النشطة الآن:* ${rep.activeCount}\n` +
                `┃ 🛑 *البوتات المتوقفة والمحظورة:* ${rep.stoppedCount}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `${rep.listText}`;

            const dashText = 
                headerText + `\n\n` +
                `⚙️ *أوامر التحكم عن بُعد:* \n` +
                `• لإيقاف بوت: *(ايقاف تنصيب <رقم_البوت>)*\n` +
                `• لتشغيل بوت: *(تشغيل تنصيب <رقم_البوت>)*\n` +
                `• لحذف بوت نهائياً: *(حذف تنصيب <رقم_البوت>)*\n` +
                `• لإذاعة تحديث للبوتات: *(اذاعة للبوتات <الرسالة>)*`;

            await respondWithStrictTiming('📊', async () => {
                await currentConn.sendMessage(from, { text: dashText }, { quoted: mek });
            });
            return;
        }

        // 📢 [أمر إذاعة ونشر التحديثات لجميع البوتات الفرعية - للحج شادو الأصلي حصرياً]
        const isBroadcastCmd = 
            /^(?:\.|\/)?([إا]+ذاع[هة]|نشر|[إا]+علان|تحديث)\s*(للبوتات|للبوت|للبوتات الفرعي[هة])/i.test(body) ||
            /^(?:\.|\/)?([إا]+ذاع[هة]|نشر|[إا]+علان|تحديث)\s*(للبوتات|للبوت|للبوتات الفرعي[هة])/i.test(normalizedBody) ||
            normalizedBody.startsWith('اذاعه للبوتات') ||
            normalizedBody.startsWith('اذاعة للبوتات') ||
            normalizedBody.startsWith('إذاعة للبوتات') ||
            normalizedBody.startsWith('نشر للبوتات') ||
            normalizedBody.startsWith('اعلان للبوتات') ||
            normalizedBody.startsWith('تحديث للبوتات');

        if (isBroadcastCmd) {
            if (!isAbsoluteOwner) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            const broadcastText = body
                .replace(/^(?:\.|\/)?([إا]+ذاع[هة]|نشر|[إا]+علان|تحديث)\s*(للبوتات|للبوت|للبوتات الفرعي[هة]|الفرعية)\s*/i, '')
                .replace(/^(اذاعة للبوتات|اذاعه للبوتات|إذاعة للبوتات|نشر للبوتات|اعلان للبوتات|إعلان للبوتات|تحديث للبوتات)\s*/i, '')
                .trim();

            if (!broadcastText) {
                const helpText = 
                    `📢 *طريقة الإذاعة لجميع أصحاب البوتات الفرعية:* 👑\n\n` +
                    `• اكتب: *اذاعة للبوتات [الرسالة أو الإعلان أو التحديث الجديد]*\n` +
                    `• مثال: *اذاعة للبوتات تم إضافة أمر (صوره) بالذكاء الاصطناعي لرسم أي فكرة!*\n\n` +
                    `⚡ سيقوم البوت بإرسال الإشعار فوراً في الخاص لجميع الحجاج أصحاب البوتات الفرعية المسجلة.`;
                await respondWithStrictTiming('ℹ️', async () => {
                    await currentConn.sendMessage(from, { text: helpText }, { quoted: mek });
                });
                return;
            }

            await respondWithStrictTiming('⏳', async () => {
                await currentConn.sendMessage(from, { text: '⏳ جاري إرسال الإذاعة والتحديث لجميع أصحاب البوتات الفرعية... برجاء الانتظار ثوانٍ.' }, { quoted: mek });
            });

            const formattedMsg = 
                `📢 *رسالة وإعلان تحديث هام من إدارة شادو بوت* 👑🤖\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `${broadcastText}\n\n` +
                `🧪 *تنبيه:* أي أوامر أو ميزات جديدة مضافة تكون تحت التجربة حالياً، يرجى تجربتها وإبلاغنا بأي ملاحظات! ✨\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `👑 *مع تحيات الحج شادو وإدارة البوت.*`;

            const result = await broadcastUpdateToSubBots(currentConn, formattedMsg);

            const reportMsg = 
                `╭━━━〔 📢 *تقرير إذاعة البوتات الفرعية* 〕━━━╮\n` +
                `┃ 🤖 *إجمالي البوتات الفرعية:* ${result.total}\n` +
                `┃ ✅ *تم الإرسال بنجاح إلى:* ${result.sentCount}\n` +
                `┃ ❌ *فشل الإرسال إلى:* ${result.failedCount}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `🎉 ${result.message}`;

            await currentConn.sendMessage(from, { text: reportMsg }, { quoted: mek });
            return;
        }

        // 📢 [أمر إذاعة / ازاعة شامل لكل جروبات جميع البوتات عبر كل السيرفرات — للحج شادو الأساسي فقط]
        const groupBroadcastMatch = body.trim().match(/^(?:\.|\/|!)?(?:[إأا][ذز]اع[هة])(?:\s+([\s\S]+))?$/i);
        if (groupBroadcastMatch && !isBroadcastCmd) {
            if (!isAbsoluteOwner) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج شادو الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            let bcText = (groupBroadcastMatch[1] || '').trim();
            if (!bcText) {
                // دعم الريبلاي على رسالة نصية بكلمة (اذاعة / ازاعه)
                const ctxInfo = extractContextInfo(mek);
                const qMsg = ctxInfo?.quotedMessage;
                if (qMsg) {
                    bcText = (
                        qMsg.conversation ||
                        qMsg.extendedTextMessage?.text ||
                        qMsg.imageMessage?.caption ||
                        qMsg.videoMessage?.caption ||
                        ''
                    ).trim();
                }
            }

            if (!bcText) {
                await respondWithStrictTiming('ℹ️', async () => {
                    await currentConn.sendMessage(from, {
                        text: `📢 *طريقة استخدام أمر الإذاعة الشاملة للجروبات:* 👑\n\n• اكتب: *ازاعه [الرسالة]* أو *اذاعة [الرسالة]*\n• أو اعمل *ريبلاي* على أي رسالة واكتب *ازاعه*\n\n⚡ هيتم إرسال الرسالة فوراً من كل البوتات (الأساسي وكل البوتات الفرعية على جميع السيرفرات) لكل الجروبات اللي هي فيها!`
                    }, { quoted: mek });
                });
                return;
            }

            await respondWithStrictTiming('📢', async () => {
                await currentConn.sendMessage(from, {
                    text: '⏳ جاري إرسال الإذاعة من جميع البوتات لكل الجروبات على كل السيرفرات... برجاء الانتظار لحظات.'
                }, { quoted: mek });
            });

            const bcReport = await dispatchClusterGroupBroadcast(bcText);
            const summaryMsg =
                `╭━━━〔 📢 *تقرير الإذاعة الشاملة للجروبات* 〕━━━╮\n` +
                `┃ 🖥️ *السيرفرات المستجيبة:* ${bcReport.workersResponded} / ${bcReport.totalWorkers}\n` +
                `┃ 🤖 *إجمالي البوتات المشاركة:* ${bcReport.totalBots}\n` +
                `┃ ✅ *الجروبات التي وصلتها الإذاعة:* ${bcReport.totalGroupsSent}\n` +
                `┃ ❌ *جروبات تعذر الإرسال لها:* ${bcReport.totalGroupsFailed}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━╯`;
            await currentConn.sendMessage(from, { text: summaryMsg }, { quoted: mek });
            return;
        }

        if (normalizedBody.startsWith('ايقاف تنصيب') || normalizedBody.startsWith('إيقاف تنصيب')) {
            if (!isAbsoluteOwner) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }
            const targetPhone = body.replace(/^[./#!]*/, '').replace(/^(ايقاف تنصيب|إيقاف تنصيب)\s*/i, '').replace(/[^0-9]/g, '');
            if (!targetPhone) {
                await currentConn.sendMessage(from, { text: '⚠️ اكتب الرقم الذي تريد إيقافه، مثال:\n(ايقاف تنصيب 201012345678)' }, { quoted: mek });
                return;
            }
            const res = await stopSubBot(targetPhone);
            await respondWithStrictTiming('🛑', async () => {
                await currentConn.sendMessage(from, { text: res.message }, { quoted: mek });
            });
            return;
        }

        if (normalizedBody.startsWith('تشغيل تنصيب')) {
            if (!isAbsoluteOwner) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }
            const targetPhone = body.replace(/^[./#!]*/, '').replace(/^تشغيل تنصيب\s*/i, '').replace(/[^0-9]/g, '');
            if (!targetPhone) {
                await currentConn.sendMessage(from, { text: '⚠️ اكتب الرقم الذي تريد تشغيله، مثال:\n(تشغيل تنصيب 201012345678)' }, { quoted: mek });
                return;
            }
            const res = await startSubBotRemote(targetPhone, currentConn);
            await respondWithStrictTiming('⚡', async () => {
                await currentConn.sendMessage(from, { text: res.message }, { quoted: mek });
            });
            return;
        }

        // =========================================================================
        // 🛡️ [أمر درع الحماية وعكس الحظر - فحص ومتابعة حماية رقم البوت]
        // =========================================================================
        if (['عكس حظر', 'عكس الحظر', 'حظر عكسي', 'درع الامان', 'درع الأمان', 'حماية الرقم', 'حمايه الرقم'].includes(normalizedBody)) {
            const shieldText = 
                `╭━━━〔 🛡️ *درع الأمان ونظام عكس الحظر* 〕━━━╮\n` +
                `┃ 🟢 *حالة الدرع:* نشط ويعمل 24/7 تلقائياً ⚡\n` +
                `┃ 🛡️ *محاكاة الكتابة:* مفعّلة (Typing Presence) لمنع الحظر\n` +
                `┃ 🚫 *مانع الفيضان (Anti-Flood):* شغال ومحمي\n` +
                `┃ 🔄 *عكس الحظر (Mirror Ban):* جاهز لأي هجوم سبام\n` +
                `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `💡 *كيف يعمل نظام عكس الحظر؟*\n` +
                `عند قيام أي شخص بهجوم سبام أو تكرار رسائل خبيث بهدف تعليق أو تبنيد البوت، ` +
                `يقوم النظام بقلب الطاولة عليه فوراً وحظره وبلوكه وطرده من كافة المجموعات والسستم نهائياً لحماية رقم البوت! 👑`;

            await respondWithStrictTiming('🛡️', async () => {
                await currentConn.sendMessage(from, { text: shieldText }, { quoted: mek });
            });
            return;
        }



        // =========================================================================
        // 🔑 [أمر ربط واتساب للبوت الأساسي - مخصص حصرياً للحج شادو فقط لا غير]
        // =========================================================================
        const isMainBotPairingCmd = (
            normalizedBody.startsWith('اربط واتساب') ||
            normalizedBody.startsWith('ربط واتساب') ||
            normalizedBody.startsWith('اربط الرئيسي') ||
            normalizedBody.startsWith('ربط الرئيسي') ||
            normalizedBody.startsWith('اربط اساسي') ||
            normalizedBody.startsWith('ربط اساسي') ||
            normalizedBody.startsWith('اربط أساسي') ||
            normalizedBody.startsWith('ربط أساسي') ||
            normalizedBody.startsWith('اربط الوتس') ||
            normalizedBody.startsWith('ربط الوتس') ||
            normalizedBody.startsWith('طلب كود') ||
            normalizedBody === 'اربط واتساب' ||
            normalizedBody === 'ربط واتساب' ||
            normalizedBody === 'اربط الرئيسي' ||
            normalizedBody === 'ربط الرئيسي' ||
            normalizedBody === 'اربط اساسي' ||
            normalizedBody === 'ربط اساسي' ||
            normalizedBody === 'اربط أساسي' ||
            normalizedBody === 'ربط أساسي'
        );

        if (isMainBotPairingCmd) {
            if (!isAbsoluteOwner) {
                await respondWithStrictTiming('🚫', async () => {
                    await currentConn.sendMessage(from, { 
                        text: '❌ هذا الأمر مخصص حصرياً للمطور الأصلي (الحج شادو @Shadwwmy)! 👑🚫' 
                    }, { quoted: mek });
                });
                return;
            }

            const rawInput = body
                .replace(/^(اربط واتساب|ربط واتساب|اربط الرئيسي|ربط الرئيسي|اربط اساسي|ربط اساسي|اربط أساسي|ربط أساسي|اربط الوتس|ربط الوتس|طلب كود)\s*/i, '')
                .replace(/[^0-9]/g, '');
            const newPhone = cleanPhoneNumber(rawInput);

            if (!newPhone || newPhone.length < 10) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, { 
                        text: '⚠️ برجاء كتابة رقم الهاتف المراد ربطه بالبوت الأساسي مع كود الدولة، مثال:\n*اربط واتساب 01012345678*\nأو:\n*اربط واتساب 201129249396*' 
                    }, { quoted: mek });
                });
                return;
            }

            await respondWithStrictTiming('⏳', async () => {
                await currentConn.sendMessage(from, { 
                    text: `⏳ *جاري الاتصال وسحب كود اقتران واتساب للبوت الأساسي للرقم (+${newPhone})...*\nبرجاء الانتظار ثوانٍ معدودة! 🚀` 
                }, { quoted: mek });
            });

            try {
                if (typeof global.requestMainWhatsAppPairing === 'function') {
                    await global.requestMainWhatsAppPairing(newPhone, async (pairMsg) => {
                        try {
                            await currentConn.sendMessage(from, { text: pairMsg }, { quoted: mek });
                        } catch (_) {}
                    });
                } else {
                    await currentConn.sendMessage(from, { text: '❌ محرك واتساب للبوت الأساسي غير مهيأ حالياً بالسيرفر.' }, { quoted: mek });
                }
            } catch (e) {
                await currentConn.sendMessage(from, { text: `❌ فشل طلب كود الاقتران: ${e?.message || e}` }, { quoted: mek });
            }
            return;
        }

        // =========================================================================
        // ✈️ [أوامر ربط وإدارة بوت تليجرام الموحد - للحج شادو الأصلي]
        // =========================================================================
        if (normalizedBody.startsWith('ربط تليجرام ') || normalizedBody.startsWith('ربط تلي ') || normalizedBody.startsWith('توكن تليجرام ') || normalizedBody.startsWith('توكن تلي ')) {
            if (!isAbsoluteOwner && (currentConn.isSubBot || !isMainHajj)) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص حصرياً للحج شادو الأصلي صاحب البوت! 👑' }, { quoted: mek });
                });
                return;
            }

            const rawToken = body.replace(/^(ربط تليجرام|ربط تلي|توكن تليجرام|توكن تلي)\s*/i, '').trim();
            if (!rawToken || !rawToken.includes(':')) {
                const guideText = 
                    `⚠️ *طريقة ربط البوت بتليجرام بسهولة وبدون أي حظر:* ✈️\n\n` +
                    `1️⃣ افتح تليجرام وابحث عن: *@BotFather*\n` +
                    `2️⃣ اكتب له أمر: */newbot*\n` +
                    `3️⃣ اختر اسماً للبوت، ثم يوزراً ينتهي بـ bot (مثال: Shadow_Bot)\n` +
                    `4️⃣ هيبعتلك التوكن (Token) السري، انسخه واكتب:\n\n` +
                    `*(ربط تليجرام <التوكن_هنا>)*\n\n` +
                    `مثال:\nربط تليجرام 7123456789:AAHk...`;
                await currentConn.sendMessage(from, { text: guideText }, { quoted: mek });
                return;
            }

            await respondWithStrictTiming('⏳', async () => {
                await currentConn.sendMessage(from, { text: '⏳ جاري فحص والتحقق من التوكن وربط البوت بتليجرام...' }, { quoted: mek });
            });

            const startRes = await startTelegramBot(rawToken);
            if (startRes.success) {
                localDB.telegramToken = rawToken;
                saveLocalDB(localDB);

                const successMsg = 
                    `🎉 *ألف مبروك يا حج! تم ربط وتشغيل البوت على تليجرام بنجاح!* ✈️🤖\n` +
                    `━━━━━━━━━━━━━━━━━━━━\n` +
                    `👑 *اسم البوت:* ${startRes.botInfo?.first_name}\n` +
                    `🔗 *معرف البوت (User):* @${startRes.botInfo?.username}\n` +
                    `🌐 *الرابط المباشر:* https://t.me/${startRes.botInfo?.username}\n` +
                    `━━━━━━━━━━━━━━━━━━━━\n` +
                    `⚡ البوت الآن شغال متصل على تليجرام وواتساب بنفس الداتابيز والألعاب والمواقيت 24 ساعة بدون انقطاع!`;
                await currentConn.sendMessage(from, { text: successMsg }, { quoted: mek });
            } else {
                await currentConn.sendMessage(from, { text: `❌ فشل الربط: ${startRes.message}\nتأكد من صحة التوكن المأخوذ من @BotFather وحاول مجدداً.` }, { quoted: mek });
            }
            return;
        }

        if (['حالة تليجرام', 'حاله تليجرام', 'تليجرام', 'تلي'].includes(normalizedBody)) {
            const tgStatus = getTelegramStatus();
            let tgMsg = '';
            if (tgStatus.isActive) {
                const hours = Math.floor(tgStatus.uptime / 3600);
                const mins = Math.floor((tgStatus.uptime % 3600) / 60);
                tgMsg = 
                    `╭━━━〔 ✈️ *حالة ربط تليجرام* 〕━━━╮\n` +
                    `┃ 🟢 *الحالة:* متصل وشغال الآن 🚀\n` +
                    `┃ 🤖 *البوت:* ${tgStatus.botName}\n` +
                    `┃ 🔗 *المعرف:* @${tgStatus.username}\n` +
                    `┃ ⏱️ *وقت العمل:* ${hours} س و ${mins} د\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `🔗 *رابط محادثة البوت:* https://t.me/${tgStatus.username}`;
            } else {
                tgMsg = 
                    `╭━━━〔 ✈️ *حالة ربط تليجرام* 〕━━━╮\n` +
                    `┃ 🛑 *الحالة:* غير متصل حالياً\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `💡 لربط البوت بتليجرام مجاناً ورسمياً اكتب:\n*(ربط تليجرام <التوكن>)*`;
            }

            await respondWithStrictTiming('✈️', async () => {
                await currentConn.sendMessage(from, { text: tgMsg }, { quoted: mek });
            });
            return;
        }

        if (['فصل تليجرام', 'ايقاف تليجرام', 'إيقاف تليجرام', 'حذف تليجرام'].includes(normalizedBody)) {
            if (!isAbsoluteOwner) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص حصرياً للحج شادو الأصلي! 👑' }, { quoted: mek });
                });
                return;
            }

            stopTelegramBot();
            delete localDB.telegramToken;
            saveLocalDB(localDB);

            await respondWithStrictTiming('🛑', async () => {
                await currentConn.sendMessage(from, { text: '🛑 تم إيقاف وفصل اتصال تليجرام وحذف التوكن بنجاح!' }, { quoted: mek });
            });
            return;
        }

        // =========================================================================
        // 👑 [أمر تعيين وتغيير الحج الأساسي للبوت الفرعي دون الحاجة لإعادة التنصيب]
        // =========================================================================
        if (normalizedBody.startsWith('تعيين حج ') || normalizedBody.startsWith('تغيير حج ') || normalizedBody.startsWith('نقل ملكية البوت ')) {
            const isAuthorized = isAbsoluteOwner || (currentConn.isSubBot && isSubBotMainOwner);
            if (!isAuthorized) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص حصرياً للحج شادو الأصلي أو لمالك البوت (الحج الأساسي)! 👑' }, { quoted: mek });
                });
                return;
            }

            const ctx = mek.message?.extendedTextMessage?.contextInfo;
            const parts = body.replace(/^(تعيين حج|تغيير حج|نقل ملكية البوت)\s*/i, '').trim().split(/\s+/);
            let botTarget = '';
            let newAdminTarget = '';

            if (currentConn.isSubBot) {
                botTarget = myNumber || currentConn.subBotPhone || (subBotConfig?.phone);
                newAdminTarget = ctx?.mentionedJid?.[0] || parts[0];
            } else {
                if (parts.length >= 2) {
                    botTarget = parts[0];
                    newAdminTarget = ctx?.mentionedJid?.[0] || parts[1];
                } else {
                    await respondWithStrictTiming('⚠️', async () => {
                        await currentConn.sendMessage(from, { 
                            text: '⚠️ طريقة الاستخدام الصحيحة:\n*(تعيين حج <رقم_البوت> <رقم_الحج_الجديد>)*\nمثال:\n(تعيين حج 201011111111 201022222222)' 
                        }, { quoted: mek });
                    });
                    return;
                }
            }

            const cleanBot = cleanPhoneNumber(botTarget);
            const cleanNewAdmin = cleanPhoneNumber(newAdminTarget);

            if (!cleanBot || !cleanNewAdmin) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, { text: '❌ تعذر استخراج أرقام صحيحة للبوت والحج. يرجى التأكد من كتابة الأرقام بشكل صحيح.' }, { quoted: mek });
                });
                return;
            }

            let newLid = '';
            try {
                const waCheck = await currentConn.onWhatsApp(`${cleanNewAdmin}@s.whatsapp.net`);
                if (waCheck && waCheck[0]?.lid) {
                    newLid = waCheck[0].lid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                }
            } catch (_) {}

            const updated = updateSubBotMainOwner(cleanBot, cleanNewAdmin, newLid);
            if (updated) {
                await respondWithStrictTiming('👑', async () => {
                    await currentConn.sendMessage(from, { 
                        text: `👑 *تم بنجاح تعيين الحج الأساسي الجديد!* ⚡\n🤖 *رقم البوت:* +${cleanBot}\n👤 *الحج الجديد:* +${cleanNewAdmin}${newLid ? ` (ID: ${newLid})` : ''}\n✨ أصبح لديه التحكم الكامل بهذا البوت الآن!` 
                    }, { quoted: mek });
                });
            } else {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: `❌ لم يتم العثور على بوت فرعي مسجل بالرقم: +${cleanBot}` }, { quoted: mek });
                });
            }
            return;
        }

        // 🗑️ أمر تصفير وحذف جميع البوتات الفرعية وملفاتها نهائياً (للحج شادو الأصلي حصرياً)
        if (['مسح كل البوتات الفرعية', 'مسح كل البوتات الفرعيه', 'تصفير البوتات الفرعية', 'تصفير البوتات الفرعيه', 'حذف كل البوتات', 'تصفير التنصيب', 'مسح البوتات'].includes(normalizedBody)) {
            if (!isAbsoluteOwner) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص حصرياً للحج شادو الأصلي! 👑' }, { quoted: mek });
                });
                return;
            }

            const res = await clearAllSubBots();
            await respondWithStrictTiming('🗑️', async () => {
                await currentConn.sendMessage(from, { text: res.message }, { quoted: mek });
            });
            return;
        }

        // =========================================================================
        // ✏️ [أمر تعديل وتغيير اسم البوت الفرعي بعد التنصيب]
        // =========================================================================
        const isRenameSubBot = (
            normalizedBody.startsWith('تعديل اسم البوت ') ||
            normalizedBody.startsWith('تغيير اسم البوت ') ||
            normalizedBody.startsWith('تعديل الاسم ') ||
            normalizedBody.startsWith('غير اسم البوت ') ||
            normalizedBody.startsWith('غير اسمك ')
        );

        if (isRenameSubBot) {
            if (!isBotOwner) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص حصرياً لمالك البوت (الحج الأساسي)! 👑' }, { quoted: mek });
                });
                return;
            }

            const newChosenName = body.replace(/^(تعديل اسم البوت|تغيير اسم البوت|تعديل الاسم|غير اسم البوت|غير اسمك)\s*/i, '').trim().replace(/[*_~`]/g, '').slice(0, 30);
            if (!newChosenName || newChosenName.length < 2) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, { text: '⚠️ اكتب الاسم الجديد بعد الأمر، مثال:\n(تعديل اسم البوت الصقر)' }, { quoted: mek });
                });
                return;
            }

            if (isSubBotNameTaken(newChosenName, myNumber)) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, { 
                        text: `⚠️ *عذراً يا غالي.. هذا الاسم « ${newChosenName} » مشغول بالفعل ومستخدم من قبل!* 🚫\nبرجاء اختيار اسم آخر للبوت الخاص بك.` 
                    }, { quoted: mek });
                });
                return;
            }

            // تحديث اسم البوت الفرعي
            updateSubBotName(myNumber, newChosenName);
            botName = newChosenName;
            mek.botName = newChosenName;
            currentConn.botName = newChosenName;

            await respondWithStrictTiming('✨', async () => {
                await currentConn.sendMessage(from, { 
                    text: `✅ *تم تغيير اسم البوت بنجاح إلى:* « ${newChosenName} » 🏷️\nسيظهر هذا الاسم في القوائم والردود والألعاب من الآن! 🎉` 
                }, { quoted: mek });
            });
            return;
        }

        // =========================================================================
        // ⚙️ [أمر تعديل البوت - لصاحب البوت الفرعي أو الحج شادو الأصلي]
        // =========================================================================
        const isEditBotCmd = (
            normalizedBody === 'تعديل' ||
            normalizedBody === 'تعديل البوت' ||
            normalizedBody === '.تعديل' ||
            normalizedBody === '.تعديل البوت' ||
            normalizedBody === '!تعديل' ||
            normalizedBody === '/تعديل'
        );

        if (isEditBotCmd) {
            // البحث عن بوت هذا المستخدم
            const registry = loadSubBotsRegistry();
            let targetBotPhone = null;
            let targetBotConfig = null;

            // إذا أُرسل الأمر داخل البوت الفرعي نفسه (للمالك الأصلي أو الحج شادو فقط)
            if (subBotConfig && (isSubBotMainOwner || isAbsoluteOwner)) {
                targetBotPhone = myNumber;
                targetBotConfig = subBotConfig;
            } else {
                // البحث في السجل عن بوت يملكه هذا المرسل
                for (const [phone, bConfig] of Object.entries(registry)) {
                    const adminP = cleanPhoneNumber(bConfig.adminPhone);
                    const adminL = cleanPhoneNumber(bConfig.adminLid);
                    const adminNums = (bConfig.adminNumbers || []).map(p => cleanPhoneNumber(p));
                    if (adminP === cleanSender || adminL === cleanSender || adminNums.includes(cleanSender) || phone === cleanSender || (isAbsoluteOwner && cleanSender === '201129249396')) {
                        targetBotPhone = phone;
                        targetBotConfig = bConfig;
                        break;
                    }
                }
            }

            if (!targetBotPhone || !targetBotConfig) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, {
                        text: '⚠️ *عذراً! ليس لديك أي بوت فرعي مُنصّب حالياً لتعديله!* 🚫\n\n💡 _لو حابب تنصب بوت جديد لنفسك، اكتب أمر (تنصيب)._'
                    }, { quoted: mek });
                });
                return;
            }

            // بدء جلسة التعديل التفاعلية
            clearEditBotSession(cleanSender);
            const timer = setTimeout(() => { clearEditBotSession(cleanSender); }, 2 * 60 * 1000);
            editBotTimers.set(cleanSender, timer);
            editBotSessions.set(cleanSender, {
                step: 'CHOOSE_FIELD',
                botPhone: targetBotPhone,
                botConfig: targetBotConfig,
                chat: from
            });

            await respondWithStrictTiming('⚙️', async () => {
                const bName = targetBotConfig.botName || 'شادو';
                const cName = targetBotConfig.callName || 'شادو';
                const pName = targetBotConfig.personality === 'evil' ? 'شريرة 😈' : 'محترمة 😇';
                const gName = targetBotConfig.gender === 'female' ? 'أنثى 👧' : 'ذكر 👦';

                const editPrompt =
                    `⚙️ *[ لوحة تعديل إعدادات بوتك الفرعي ]* 🤖\n` +
                    `━━━━━━━━━━━━━━━━━━━━\n` +
                    `📌 *بيانات بوتك الحالية:*\n` +
                    `👤 *1️⃣ الاسم:* ${bName}\n` +
                    `🏷️ *2️⃣ اسم النداء:* ${cName}\n` +
                    `🎭 *3️⃣ الشخصية:* ${pName}\n` +
                    `⚧️ *4️⃣ النوع:* ${gName}\n` +
                    `📱 *🔒 رقم البوت:* +${targetBotPhone} _(محمي وممنوع تغييره)_\n` +
                    `━━━━━━━━━━━━━━━━━━━━\n` +
                    `❓ *عايز تغير إيه؟ اكتب رقم أو اسم الإعداد:*\n\n` +
                    `1️⃣ - *الاسم* (لتغيير اسم البوت)\n` +
                    `2️⃣ - *اسم النداء* (لتغيير اسم النداء)\n` +
                    `3️⃣ - *الشخصية* (لتغيير الشخصية: محترمة أو شريرة)\n` +
                    `4️⃣ - *النوع* (لتغيير النوع: ذكر أو أنثى)\n\n` +
                    `⚠️ _ملاحظة: رقم البوت ثابت وغير قابل للتعديل._\n` +
                    `🚫 _للإلغاء في أي وقت اكتب: (إلغاء)_`;

                await currentConn.sendMessage(from, { text: editPrompt }, { quoted: mek });
            });
            return;
        }

        // =========================================================================
        // 🔄 [أمر ريست وحذف جلسة البوت الأساسي - للحج شادو الأصلي فقط]
        // =========================================================================
        const isResetMainBot = (
            normalizedBody === 'ريست البوت الرئيسي' ||
            normalizedBody === 'تصفير البوت الرئيسي' ||
            normalizedBody === 'حذف جلسة البوت الرئيسي' ||
            normalizedBody === '.ريست البوت الرئيسي'
        );

        if (isResetMainBot) {
            if (!isAbsoluteOwner) {
                await respondWithStrictTiming('👑', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص حصرياً للحج شادو الأصلي فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            await respondWithStrictTiming('🔄', async () => {
                await currentConn.sendMessage(from, {
                    text: '🔄 *جاري حذف جلسة البوت الأساسي وتصفيرها بالكامل...* ⏳\n\n✅ البوتات الفرعية ستبقى نشطة ولن تتأثر أبداً!\nسيتم طلب كود اقتران جديد للرقم الجديد خلال ثوانٍ.'
                }, { quoted: mek });
            });

            setTimeout(() => {
                try {
                    const sessionDir = path.join(process.cwd(), 'session_data');
                    if (fs.existsSync(sessionDir)) {
                        const files = fs.readdirSync(sessionDir);
                        for (const file of files) {
                            if (file !== 'scramble_db_backup.json') {
                                try {
                                    fs.rmSync(path.join(sessionDir, file), { recursive: true, force: true });
                                } catch (_) {}
                            }
                        }
                    }
                    console.log('🔄 [Main-Bot] تم تصفير جلسة البوت الأساسي بنجاح بناءً على طلب الحج.');
                    process.exit(0);
                } catch (err) {
                    console.error('❌ خطأ في ريست البوت الأساسي:', err);
                }
            }, 2000);
            return;
        }

        // =========================================================================
        // 📊 [أمر كام تنصيب / قائمة التنصيب - خاص بالبوت الأساسي وللحج شادو فقط]
        // =========================================================================
        const isCountSubBotsCmd = /^(?:\.|\/|!)?(?:كام\s*تنصيب|كم\s*تنصيب|قائمة\s*التنصيب|قائمه\s*التنصيب|كام\s*بوت|كم\s*بوت)$/i.test(normalizedBody);
        if (isCountSubBotsCmd) {
            if (currentConn.isSubBot || !isAbsoluteOwner) {
                await respondWithStrictTiming('👑', async () => {
                    await currentConn.sendMessage(from, { 
                        text: 'ده خاص للبوت الاساسي فقط و ليا انا بس الحج الاساسي بس' 
                    }, { quoted: mek });
                });
                return;
            }

            // للبوت الأساسي وللحج شادو فقط: عرض التقرير الشامل للبوتات الفرعية
            const rep = getSubBotsReport();
            const reportMsg = 
                `👑 *لوحة تحكم وإحصائيات البوتات الفرعية (الحج شادو):* 📊\n\n` +
                `🔢 *إجمالي البوتات المسجلة:* ${rep.total}\n` +
                `⚡ *البوتات النشطة الآن:* ${rep.activeCount}\n` +
                `🛑 *البوتات المتوقفة:* ${rep.stoppedCount}\n\n` +
                `${rep.listText}`;
            await respondWithStrictTiming('📊', async () => {
                await currentConn.sendMessage(from, { text: reportMsg }, { quoted: mek });
            });
            return;
        }

        // =========================================================================
        // 🗑️ [أمر إلغاء وحذف التنصيب - لحج البوت الفرعي أو الحج شادو الأصلي فقط]
        // =========================================================================
        const isCancelInstallDirect = (
            normalizedBody === 'الغاء تنصيب' || 
            normalizedBody === 'إلغاء تنصيب' || 
            normalizedBody === '.الغاء تنصيب' || 
            normalizedBody === '.إلغاء تنصيب' ||
            normalizedBody === 'حذف البوت' ||
            normalizedBody === 'الغاء البوت' ||
            normalizedBody === 'إلغاء البوت'
        );

        if (isCancelInstallDirect) {
            // الحالة 1: الأمر أُرسل على البوت الفرعي نفسه
            if (subBotConfig) {
                if (!isSubBotMainOwner && !isAbsoluteOwner) {
                    await respondWithStrictTiming('❌', async () => {
                        await currentConn.sendMessage(from, { text: '❌ عذراً! أمر إلغاء التنصيب مخصص حصرياً لصاحب هذا البوت (الحج الأساسي) أو المطور الأصلي فقط! 👑🚫' }, { quoted: mek });
                    });
                    return;
                }

                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, { 
                        text: `⚠️ *تم تأكيد طلب إلغاء تنصيب البوت (${botName})!*\nسيتم تسجيل الخروج وإيقاف البوت وحذف جلسته نهائياً الآن.. في رعاية الله! 👋` 
                    }, { quoted: mek });
                });

                // تأخير ثانيتين لضمان وصول الرسالة قبل إغلاق السوكيت
                setTimeout(async () => {
                    saveSavedBotProfile(cleanSender, {
                        botName: botName,
                        callName: currentConn.callName || botName,
                        gender: currentConn.gender || 'male',
                        personality: currentConn.personality || 'respectful',
                        targetPhone: myNumber,
                        adminPhone: cleanSender
                    });
                    await deleteSubBotRemote(myNumber, currentConn, false);

                    // إشعار الحج الأصلي إذا كان الحاذف هو صاحب البوت الفرعي
                    if (!isAbsoluteOwner) {
                        try {
                            const masterPhone = '201129249396@s.whatsapp.net';
                            await currentConn.sendMessage(masterPhone, { 
                                text: `📢 *إشعار إلغاء تنصيب:*\nقام صاحب البوت (+${cleanSender}) بإلغاء تنصيب بوته الفرعي (${botName} / +${myNumber}) وحذف جلسته بالكامل.` 
                            }).catch(() => {});
                        } catch (_) {}
                    }
                }, 2000);
                return;
            }

            // الحالة 2: الأمر أُرسل على البوت الأساسي
            const registry = loadSubBotsRegistry();
            let userBotPhone = null;
            for (const p of Object.keys(registry)) {
                if (registry[p]?.adminPhone === cleanSender || localDB.lidMap?.[cleanSender] === registry[p]?.adminPhone) {
                    userBotPhone = p;
                    break;
                }
            }

            if (userBotPhone) {
                const targetBotName = registry[userBotPhone]?.botName || userBotPhone;
                saveSavedBotProfile(cleanSender, {
                    botName: targetBotName,
                    callName: registry[userBotPhone]?.callName || targetBotName,
                    gender: registry[userBotPhone]?.gender || 'male',
                    personality: registry[userBotPhone]?.personality || 'respectful',
                    targetPhone: userBotPhone,
                    adminPhone: cleanSender
                });
                await deleteSubBotRemote(userBotPhone, currentConn, false);
                await respondWithStrictTiming('🗑️', async () => {
                    await currentConn.sendMessage(from, { 
                        text: `🛑 *تم إلغاء تنصيب بوتك الفرعي (${targetBotName}) وحذف ملفاته بالكامل بنجاح!* ✅\n💡 _تم حفظ بيانات بوتك لتشغيله في أي وقت بمجرد كتابة (تنصيب)._` 
                    }, { quoted: mek });
                });
                return;
            } else if (isAbsoluteOwner) {
                await respondWithStrictTiming('ℹ️', async () => {
                    await currentConn.sendMessage(from, { 
                        text: '⚠️ يا حج شادو، لإلغاء أو حذف أي بوت فرعي من هنا اكتب الرقم مع الأمر، مثال:\n(الغاء تنصيب 201012345678) أو (حذف تنصيب 201012345678)' 
                    }, { quoted: mek });
                });
                return;
            } else {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { 
                        text: '❌ ليس لديك أي بوت فرعي مسجل لإلغائه!\nيمكنك إنشاء بوت جديد بكتابة: (تنصيب).' 
                    }, { quoted: mek });
                });
                return;
            }
        }

        if (
            normalizedBody.startsWith('حذف تنصيب') || 
            normalizedBody.startsWith('الغاء تنصيب ') || 
            normalizedBody.startsWith('إلغاء تنصيب ')
        ) {
            if (!isAbsoluteOwner) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }
            const targetPhone = body.replace(/^[./#!]*/, '').replace(/^(حذف تنصيب|الغاء تنصيب|إلغاء تنصيب)\s*/i, '').replace(/[^0-9]/g, '');
            if (!targetPhone) {
                await currentConn.sendMessage(from, { text: '⚠️ اكتب الرقم الذي تريد حذفه، مثال:\n(حذف تنصيب 201012345678)' }, { quoted: mek });
                return;
            }

            const cleanTarget = cleanPhoneNumber(targetPhone);
            const registry = loadSubBotsRegistry();
            const botData = registry[cleanTarget] || null;
            const targetBotName = botData?.botName || cleanTarget;

            // إذا حدد الحج خياره مباشرة مع الأمر (مثال: حذف تنصيب 201012345678 نعم أو لا)
            const remaining = body.replace(/^[./#!]*/, '').replace(/^(حذف تنصيب|الغاء تنصيب|إلغاء تنصيب)\s*/i, '').replace(targetPhone, '').trim();
            const normRem = normalizeArabic(remaining);
            if (['نعم', 'اه', 'ايوه', '1', 'ارسل', 'ابعت', 'بلغ'].includes(normRem)) {
                const res = await deleteSubBotRemote(cleanTarget, currentConn, true);
                await respondWithStrictTiming('🗑️', async () => {
                    await currentConn.sendMessage(from, { text: res.message }, { quoted: mek });
                });
                return;
            } else if (['لا', 'لأ', 'بدون', '2', 'متبعتش'].includes(normRem)) {
                const res = await deleteSubBotRemote(cleanTarget, currentConn, false);
                await respondWithStrictTiming('🗑️', async () => {
                    await currentConn.sendMessage(from, { text: res.message }, { quoted: mek });
                });
                return;
            }

            // سؤال المالك أولاً للتأكيد وتخييره بين إرسال إشعار التحديث أو الحذف في صمت
            if (!global.pendingSubBotDelete) global.pendingSubBotDelete = new Map();
            global.pendingSubBotDelete.set(cleanSender, {
                phone: cleanTarget,
                botName: targetBotName,
                time: Date.now()
            });

            const askText = 
                `🗑️ *تأكيد حذف البوت الفرعي (+${cleanTarget}):* ⚠️\n` +
                `🏷️ اسم البوت: *${targetBotName}*\n\n` +
                `هل تريد إرسال إشعار لصاحب البوت بأنه تم حذفه لإجراء تحديثات جديدة؟\n\n` +
                `1️⃣ اكتب: *نعم* ➔ لحذف البوت وإرسال رسالة التحديث لصاحبه.\n` +
                `2️⃣ اكتب: *لا* ➔ لحذف البوت في صمت تام دون إرسال أي رسالة.\n` +
                `3️⃣ اكتب: *الغاء* ➔ لإلغاء عملية الحذف.`;

            await respondWithStrictTiming('❓', async () => {
                await currentConn.sendMessage(from, { text: askText }, { quoted: mek });
            });
            return;
        }

        const isBadPersonality = Boolean(
            currentConn.personality === 'bad' || 
            currentConn.subBotConfig?.personality === 'bad' || 
            subBotConfig?.personality === 'bad'
        );

        // فحص الشتائم باستخدام الـ Regex المترجم مسبقاً (O(1) Set + Regex مترجم مرة واحدة)
        const normalizedCollapsedForCurse = normalizeArabic(_collapseCurseText(normalizedBody));
        const isExactShatema = PRECOMPILED_CURSE_SET.has(normalizedCollapsedForCurse);
        let isCursePresent = isExactShatema;
        if (!isCursePresent && isBadPersonality) {
            const cleanCurseText = normalizeArabic(_collapseCurseText(textLower));
            isCursePresent =
                PRECOMPILED_CURSE_REGEX.test(normalizedBody) ||
                PRECOMPILED_CURSE_REGEX.test(normalizedCollapsedForCurse) ||
                PRECOMPILED_CURSE_REGEX.test(cleanCurseText);
        }

        // استخراج بيانات الرد والمنشن للتأكد هل الشتيمة موجهة للبوت تحديداً أم للأعضاء
        const ctxInfo = extractContextInfo(mek);
        const quotedParticipant = ctxInfo?.participant || '';
        const quotedClean = getCleanNumber(quotedParticipant);
        const stanzaId = ctxInfo?.stanzaId || '';

        const isQuotedToMe = (quotedClean && thisBotIdentities.has(quotedClean)) ||
            (Boolean(stanzaId) && (
                (currentConn.sentMsgIds && currentConn.sentMsgIds.has(stanzaId)) ||
                (subBotSentMsgIds && subBotSentMsgIds.has(stanzaId)) ||
                (global.botSentMsgIds && global.botSentMsgIds.has(stanzaId))
            )) ||
            (Boolean(ctxInfo?.quotedMessage) && !isRealGroup);

        const mentionedJids = ctxInfo?.mentionedJid || [];
        const isMentioned = mentionedJids.some(jid => {
            const cleanJid = getCleanNumber(jid);
            return cleanJid && thisBotIdentities.has(cleanJid);
        });

        const escapeRx = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const targetKeywords = ['بوت'];
        if (botName) targetKeywords.push(normalizeArabic(botName.toLowerCase()));
        if (botCallName) targetKeywords.push(normalizeArabic(botCallName.toLowerCase()));
        if (!currentConn.isSubBot) targetKeywords.push('شادو');
        const botKeywordRegex = new RegExp(
            `(?:^|[\\s.,!?،؛:])(?:يا\\s+)?(?:${Array.from(new Set(targetKeywords.filter(Boolean))).map(escapeRx).join('|')})(?=$|[\\s.,!?،؛:])`,
            'i'
        );
        const hasBotKeyword = botKeywordRegex.test(normalizedBody);

        // الشتيمة موجهة للبوت إذا كان ريبلاي عليه، أو منشن له، أو نودي بالاسم مع الشتيمة، أو في الخاص
        const isCurseTargetingBot = isCursePresent && (wasExplicitlyTargetedAtMe || isQuotedToMe || isMentioned || hasBotKeyword || !isRealGroup);

        // 🔥 لو البوت قليل الأدب ووصله شتيمة موجهة له (ريبلاي عليه أو منشن أو مع كلمة بوت): يشتم ويرد بقسوة!
        // استثناء: الحج شادو أو صاحب البوت الفرعي أو الحجوج مبيشتمهمش
        if (isBadPersonality) {
            if (isCurseTargetingBot) {
                const isFather = isAbsoluteOwner || isSubBotMainOwner || isHajj || (currentConn.isSubBot && isSubBotAdmin);
                if (isFather) {
                    const isFemale = (subBotConfig?.gender === 'female' || currentConn.gender === 'female');
                    const fatherReply = isFemale ? 
                        'عشان انت/ي ابويا/امي ف مسموحلك ومش هرد عليك 👑❤️' : 
                        'عشان انت ابويا ف مسموحلك ومش هرد عليك 👑❤️';
                    await respondWithStrictTiming('👑', async () => {
                        await currentConn.sendMessage(from, { text: fatherReply }, { quoted: mek });
                    });
                    return;
                }

                // لو أي شخص تاني شتمه: يقصفه ويشتمه بأقسى الردود!
                const savageReplies = [
                    'كسمك انت يابن المتناكة 🖕🔥',
                    'غور يا كسمك من هنا يلا بدل ما افشخك 🤬🖕',
                    'امك عارفة انك خول كده في الشاتات؟ 🖕😂',
                    'ملكش دعوة بيا يا عيل بضان يلا طير 🖕😏',
                    'شكلك عايز تتهان وتاخد على قفاك يا ابن الشرموطة 🖕🔥',
                    'كسمك على كسم اللي يزعلك يا خول 🖕😈',
                    'يلا يا ابن المتناكة من هنا متصدعناش 🖕',
                    'انت مالك يا منيوك هو حد كلمك؟ 🖕🤬',
                    'ياض يا عرص احترم نفسك بدل ما اركبك 🖕🔥',
                    'عيل مهزء وبضان كسم شكلك 🖕🤣',
                    'بتشتم مين يا ابن الوسخة انت ناسي نفسك؟ 🖕⚡',
                    'طب كسمك ليل ونهار يا روح امك 🖕😏'
                ];
                const chosenReply = savageReplies[Math.floor(Math.random() * savageReplies.length)];
                await respondWithStrictTiming('🖕', async () => {
                    await currentConn.sendMessage(from, { text: chosenReply }, { quoted: mek });
                });
                return;
            } else if (isCursePresent) {
                // الشتيمة مش موجهة للبوت (بين الأعضاء وبعض): يتجاهلها تماماً ولا يرد!
                return;
            }
        }

        // 🛡️ [نظام الفلتر والتكرار وحظر الكلمات للأعضاء]
        if (!isHajj && !isBadPersonality) {
            if (!wordSpamTracker[sender]) wordSpamTracker[sender] = {};
            if (!wordSpamTracker[sender][textLower]) wordSpamTracker[sender][textLower] = [];
            wordSpamTracker[sender][textLower] = wordSpamTracker[sender][textLower].filter(time => now - time < 60000);

            if (wordBannedUsers[sender] && wordBannedUsers[sender][textLower] && now < wordBannedUsers[sender][textLower]) {
                await respondWithStrictTiming('🚫', async () => {
                    if (normalizedBody.includes('بوت') || normalizedBody.includes(botName.toLowerCase())) {
                        await currentConn.sendMessage(from, { text: 'معمولك حظر من الكلمه دي عشان انت متربتش🐤😂' }, { quoted: mek });
                    } else {
                        await currentConn.sendMessage(from, { text: 'مش هرد عليك' }, { quoted: mek });
                    }
                });
                return;
            }

            wordSpamTracker[sender][textLower].push(now);
            if (wordSpamTracker[sender][textLower].length > 10) {
                if (!wordBannedUsers[sender]) wordBannedUsers[sender] = {};
                wordBannedUsers[sender][textLower] = now + (15 * 60 * 1000);
                await respondWithStrictTiming('🔇', async () => {
                    await currentConn.sendMessage(from, { text: 'مش هرد عليك' }, { quoted: mek });
                });
                return;
            }
        }

        // =========================================================================
        // 👑 [الأوامر الملكية للحج والمساعدين - الإضافة والسحب والتحصين]
        // =========================================================================
        
        // 🪙 [أمر إعطاء النقاط الملكي - للحج الأصلي والحجاج المرفوعين وملاك البوتات]
        if (/^(?:اعطي|اعطاء|زيد)(?:\s|$)/i.test(normalizedBody)) {
            const canGivePoints = isAbsoluteOwner || (currentConn.isSubBot && isSubBotMainOwner);
            if (!canGivePoints) {
                if (isRealGroup) return; // صامت في الجروب لعدم التضارب مع البوتات الأخرى
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            let targetUser = extractTarget(mek, body);
            if (!targetUser) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, { 
                        text: `⚠️ *يرجى تحديد العضو المراد إعطاؤه النقاط!*\n\n• بالرد على رسالة الشخص: *اعطي 5000* أو *اعطي فلوس 5000*\n• بالمنشن: *اعطي 5000 @منشن*\n• برقم الهاتف: *اعطي 201129249396 5000*\n• رصيد غير محدود: *اعطي فلوس لا نهائي* (بالرد أو المنشن)` 
                    }, { quoted: mek });
                });
                return;
            }

            let targetNumberOnly = getCleanNumber(targetUser);
            let cleanDBUser = cleanUserJid(targetUser);

            let amountText = normalizedBody.replace(/^(اعطي|اعطاء|زيد|منح)\s*(فلوس|نقاط)?/i, '').trim();
            // إزالة رقم الهاتف من النص إذا وُجد لكي لا يختلط بالمبلغ
            if (targetNumberOnly && amountText.includes(targetNumberOnly)) {
                amountText = amountText.replace(targetNumberOnly, '').trim();
            }

            let pointsToGive = 0;
            let isInfiniteCommand = amountText.includes('لا نهائي') || amountText.includes('لانهايي') || amountText.includes('لا نهايه') || amountText.includes('لانهايه');

            let targetData = findUserData(targetUser, localDB);
            if (!targetData) {
                targetData = { name: mek.message?.extendedTextMessage?.contextInfo?.pushName || 'عضو جديد', age: 'غير مسجل', status: 'غير مسجل', bio: 'لا يوجد بايو حالياً', points: 1000, level: 1, joinedAt: getArabicDateTime(), hasRegistered: false, isInfinite: false };
                localDB.users[cleanDBUser] = targetData;
            }

            if (isInfiniteCommand) {
                targetData.isInfinite = true;
                targetData.points = 999999999999;
                targetData.level = 999;
                saveLocalDB(localDB);
                await respondWithStrictTiming('👑', async () => {
                    await currentConn.sendMessage(from, { text: `👑 *أمر ملكي معتمد:*\n✅ تم منح رصيد نقاط [ ♾️ لا نهائي ] إلى بروفايل @${targetNumberOnly} بنجاح! 👑🎉`, mentions: [targetUser] }, { quoted: mek });
                });
                return;
            } else {
                if (amountText.includes('مليون')) pointsToGive = 1000000;
                else if (amountText.includes('مليار')) pointsToGive = 1000000000;
                else pointsToGive = parseInt(amountText.replace(/[^0-9]/g, '')) || 0;

                if (pointsToGive > 0) {
                    targetData.isInfinite = false;
                    targetData.points = (targetData.points || 0) + pointsToGive;
                    saveLocalDB(localDB);
                    await respondWithStrictTiming('🪙', async () => {
                        await currentConn.sendMessage(from, { text: `👑 *أمر ملكي معتمد:*\n✅ تم إضافة [ ${pointsToGive.toLocaleString('ar-EG')} ] نقطة إلى بروفايل @${targetNumberOnly} بنجاح! 🎉\nرصيده الحالي: [ ${targetData.points.toLocaleString('ar-EG')} ]`, mentions: [targetUser] }, { quoted: mek });
                    });
                    return;
                } else {
                    await respondWithStrictTiming('⚠️', async () => {
                        await currentConn.sendMessage(from, { text: `⚠️ برجاء كتابة عدد النقاط بشكل صحيح، مثال:\n• اعطي 5000 (بالرد على الشخص)\n• اعطي 1000000 @منشن` }, { quoted: mek });
                    });
                    return;
                }
            }
        }

        // 💸 [أمر سحب النقاط الملكي المطوّر - للحج الأصلي والمساعدين]
        if (/^(?:سحب|اخصم)(?:\s|$)/i.test(normalizedBody)) {
            const canWithdrawPoints = isAbsoluteOwner || (currentConn.isSubBot && isSubBotMainOwner);
            if (!canWithdrawPoints) {
                if (isRealGroup) return; // صامت في الجروب لعدم التضارب مع البوتات الأخرى
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                });
                return;
            }

            let targetUser = extractTarget(mek, body);
            if (!targetUser) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, { 
                        text: `⚠️ *يرجى تحديد العضو المراد سحب النقاط منه!*\n\n• بالرد على رسالة الشخص: *سحب 5000* أو *سحب فلوس 5000*\n• بالمنشن: *سحب 5000 @منشن*\n• تصفير كل النقاط: *سحب كل النقاط* (بالرد أو المنشن)` 
                    }, { quoted: mek });
                });
                return;
            }

            let targetNumberOnly = getCleanNumber(targetUser);
            let cleanDBUser = cleanUserJid(targetUser);

            const isTargetOriginalHajj = Boolean(targetNumberOnly && (targetNumberOnly === ownerPhone || targetNumberOnly === ownerLid));
            if (isTargetOriginalHajj) {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: `❌ هوب هوب يا فنان! دا بابا المجال الحج شادو الأصلي.. محدش يقدر يقرب لنقاطه أو يسحب منه نهائيًا! 👑🛡️` }, { quoted: mek });
                });
                return;
            }

            let targetData = findUserData(targetUser, localDB);
            if (!targetData) {
                targetData = { name: mek.message?.extendedTextMessage?.contextInfo?.pushName || 'عضو جديد', age: 'غير مسجل', status: 'غير مسجل', bio: 'لا يوجد بايو حالياً', points: 1000, level: 1, joinedAt: getArabicDateTime(), hasRegistered: false, isInfinite: false };
                localDB.users[cleanDBUser] = targetData;
            }

            let amountText = normalizedBody.replace(/^(سحب|اخصم|خصم)\s*(فلوس|نقاط)?/i, '').trim();
            if (targetNumberOnly && amountText.includes(targetNumberOnly)) {
                amountText = amountText.replace(targetNumberOnly, '').trim();
            }

            let isClearAll = amountText.includes('كل') || amountText.includes('الكل') || amountText.includes('النقاط') || amountText.includes('نقاطه');
            if (isClearAll) {
                targetData.points = 0;
                targetData.isInfinite = false;
                saveLocalDB(localDB);
                await respondWithStrictTiming('📉', async () => {
                    await currentConn.sendMessage(from, { text: `👑 *أمر ملكي معتمد:* \n📉 تم سحب وتصفير جميع نقاط بروفايل @${targetNumberOnly} بنجاح! 💸`, mentions: [targetUser] }, { quoted: mek });
                });
                return;
            } else {
                let pointsToSubtract = 0;
                if (amountText.includes('مليون')) pointsToSubtract = 1000000;
                else if (amountText.includes('مليار')) pointsToSubtract = 1000000000;
                else pointsToSubtract = parseInt(amountText.replace(/[^0-9]/g, '')) || 0;

                if (pointsToSubtract > 0) {
                    targetData.isInfinite = false;
                    targetData.points = Math.max(0, (targetData.points || 0) - pointsToSubtract);
                    saveLocalDB(localDB);
                    await respondWithStrictTiming('📉', async () => {
                        await currentConn.sendMessage(from, { text: `👑 *أمر ملكي معتمد:* \n📉 تم سحب [ ${pointsToSubtract.toLocaleString('ar-EG')} ] نقطة من بروفايل @${targetNumberOnly} بنجاح! 🎉\nرصيده المتبقي: [ ${targetData.points.toLocaleString('ar-EG')} ]`, mentions: [targetUser] }, { quoted: mek });
                    });
                    return;
                } else {
                    await respondWithStrictTiming('⚠️', async () => {
                        await currentConn.sendMessage(from, { text: `⚠️ برجاء كتابة عدد النقاط المراد سحبها، مثال:\n• سحب 5000 (بالرد على الشخص)\n• سحب كل النقاط` }, { quoted: mek });
                    });
                    return;
                }
            }
        }

        if (['عشان انت الحج', 'عشان انت الحج بس', 'عشان انت الحج مسموحلك'].includes(normalizedBody)) {
            const isFemale = (subBotConfig?.gender === 'female');
            const isFather = isAbsoluteOwner || isSubBotMainOwner || (currentConn.isSubBot && isSubBotAdmin);
            let reply = '';
            if (isFather) {
                reply = isFemale 
                    ? 'عشان انت/ي ابويا/امي ف مسموحلك كل حاجة ومحدش يقدر يكلمك يا تاج راسي! 👑❤️' 
                    : 'عشان انت ابويا ف مسموحلك كل حاجة ومحدش يقدر يكلمك يا تاج راسي! 👑❤️';
            } else {
                reply = isFemale 
                    ? 'عشان انت/ي الحج/ة بس.. ف مسموحلك كل حاجة ومحدش يقدر يكلمك يا كبيرنا وسيد الناس! 👑❤️' 
                    : 'عشان انت الحج بس.. ف مسموحلك كل حاجة ومحدش يقدر يكلمك يا كبيرنا وسيد الناس! 👑❤️';
            }
            await respondWithStrictTiming('👑', async () => {
                await currentConn.sendMessage(from, { text: reply }, { quoted: mek });
            });
            return;
        }

        if (isExactShatema && isHajj) {
            const isFemale = (subBotConfig?.gender === 'female');
            const isFather = isAbsoluteOwner || isSubBotMainOwner || (currentConn.isSubBot && isSubBotAdmin);
            let reply = '';
            if (isFather) {
                reply = isFemale ? 'عشان انت/ي ابويا/امي ف مسموحلك ومش هرد عليك 👑❤️' : 'عشان انت ابويا ف مسموحلك ومش هرد عليك 👑❤️';
            } else {
                reply = isFemale ? 'عشان انت/ي الحج/ة بس.. ف مسموحلك 👑👑❤️' : 'عشان انت الحج بس.. ف مسموحلك 👑👑❤️';
            }
            await respondWithStrictTiming('👑', async () => {
                await currentConn.sendMessage(from, { text: reply }, { quoted: mek });
            });
            return;
        }

        if (['metzaalsh', 'متزعلش', 'metzaalsh meny', 'خلاص متزعلش'].includes(normalizedBody)) {
            const isFemale = (subBotConfig?.gender === 'female');
            if (isAbsoluteOwner) {
                const reply = isFemale ? 'مقدرش ازعل من بابا/ماما الحج/ة حبيب/ة قلبي ❤️👑' : 'مقدرش ازعل من بابا الحج حبيب قلبي ❤️👑';
                await respondWithStrictTiming('❤️', async () => {
                    await currentConn.sendMessage(from, { text: reply }, { quoted: mek });
                });
                return;
            } else if (isHajj) {
                const reply = isFemale ? 'مقدرش ازعل من حبايب بابا/ماما الحج/ة شادو ❤️👑' : 'مقدرش ازعل من حبايب بابا الحج شادو ❤️👑';
                await respondWithStrictTiming('❤️', async () => {
                    await currentConn.sendMessage(from, { text: reply }, { quoted: mek });
                });
                return;
            }
        }

        // 👶 [أمر ابني / بنتي للبوتات الفرعية والأساسي]
        const isFemaleSubBot = (currentConn.isSubBot && (currentConn.gender === 'female' || subBotConfig?.gender === 'female'));
        const lowerBotName = (botName || 'شادو').toLowerCase().trim();

        // أوامر النداء للبوت الأنثى الفرعي (بنتي) وللبوت الذكر/الأساسي (ابني)
        const isDaughterCmd = isFemaleSubBot && [
            'بنتي', 'يا بنتي', `${lowerBotName} بنتي`, `بنتي ${lowerBotName}`,
            'ابني', 'يا ابني', `${lowerBotName} ابني`, `ابني ${lowerBotName}`
        ].includes(normalizedBody);

        const isSonCmd = !isFemaleSubBot && [
            'ابني', 'يا ابني', `${lowerBotName} ابني`, `ابني ${lowerBotName}`
        ].includes(normalizedBody);

        if (isDaughterCmd || isSonCmd) {
            if (isFemaleSubBot) {
                // ردود البوت الأنثى الفرعي (بنتي)
                if (isAbsoluteOwner) {
                    await respondWithStrictTiming('👑', async () => {
                        await currentConn.sendMessage(from, { text: 'بنتك وحبيبتك يا بابا الحج ونور عيني 👑❤️' }, { quoted: mek });
                    });
                } else if (isSubBotMainOwner) {
                    await respondWithStrictTiming('👑', async () => {
                        await currentConn.sendMessage(from, { text: 'بنتك وحبيبتك ونور عينك يابا ❤️👑' }, { quoted: mek });
                    });
                } else if (isSubBotHajj || isHajj) {
                    await respondWithStrictTiming('👑', async () => {
                        await currentConn.sendMessage(from, { 
                            text: `انت عمي بس ابويا صاحب البوت (+${subBotConfig?.adminPhone || 'المالك'}) والحج شادو 👑❤️` 
                        }, { quoted: mek });
                    });
                } else {
                    await respondWithStrictTiming('👧', async () => {
                        await currentConn.sendMessage(from, { 
                            text: 'ابوك مين يا نجم؟ انا بنوتة صاحب البوت والحج شادو 👑❤️' 
                        }, { quoted: mek });
                    });
                }
            } else {
                // ردود البوت الذكر وشادو الأساسي (ابني)
                if (isAbsoluteOwner) {
                    await respondWithStrictTiming('👑', async () => {
                        await currentConn.sendMessage(from, { text: 'حبيبي يا بابا الحج ونور عيني 👑❤️' }, { quoted: mek });
                    });
                } else if (isSubBotMainOwner) {
                    await respondWithStrictTiming('👑', async () => {
                        await currentConn.sendMessage(from, { text: 'حبيبي ونور عيني يابا ❤️👑' }, { quoted: mek });
                    });
                } else if (isSubBotHajj || isHajj) {
                    await respondWithStrictTiming('👑', async () => {
                        await currentConn.sendMessage(from, { 
                            text: `انت عمي بس ابويا صاحب البوت (+${subBotConfig?.adminPhone || 'المالك'}) والحج شادو 👑❤️` 
                        }, { quoted: mek });
                    });
                } else {
                    await respondWithStrictTiming('🐤', async () => {
                        await currentConn.sendMessage(from, { 
                            text: 'ابوك مين يا حبيبي؟ ابويا هو صاحب البوت والحج شادو 👑❤️' 
                        }, { quoted: mek });
                    });
                }
            }
            return;
        }

        // 💬 زر اختبار سريع
        if (normalizedBody === 'تست' || normalizedBody === 'test') {
            await respondWithStrictTiming('🚀', async () => {
                await currentConn.sendMessage(from, { text: 'شغال يا فنان و فايق قولي محتاج اي💫❤️' }, { quoted: mek });
            });
            return;
        }

        // =========================================================================
        // 🛑 [نظام حماية وحظر الألعاب في الخاص]
        // =========================================================================
        let tttCommandCheck = gameTicTacToe?.command || gameTicTacToe?.default?.command;
        let isGameCommand = /^(كوره|كورة|لعبة الكورة|لعبة كوره|كيف لعب كوره|كيف العب كوره|طريقه كوره|تلميح كوره|تلميح كورة|الغاء كوره|الغاء كورة|ايقاف كوره|احزر|احذر|لعبة احزر|لعبة احذر|كيف لعب احزر|كيف العب احزر|طريقه احزر|شراء تلميح احزر|الغاء احزر|الغاء احذر|رتب|ترتيب|لعبة رتب|كيف لعب رتب|كيف العب رتب|طريقه رتب|شراء تلميح رتب|الغاء رتب|xo|الخروج|انسحاب|اكس|او|اكس او|صراحه|صراحة|بكاسه|بكاسة|انضمام بكاسه|انضمام بكاسة|خروج بكاسه|خروج بكاسة|ابدأ بكاسه|ابدأ بكاسة|تصويت|خلصت|تخمين|تكملة|تكمله|الغاء بكاسه|الغاء بكاسة|بازل|puzzle|لعبة بازل|لعبه بازل|لعبة البازل|لعبه البازل|ابدأ بازل|ابدا بازل|جيم بازل|فوق|تحت|يمين|شمال|تلميح بازل|الغاء بازل|تلميح البازل|الغاء البازل)$/i.test(normalizedBody) || (tttCommandCheck && tttCommandCheck.test(textLower));

        if (!isRealGroup) {
            let isBakasaActive = (currentConn.bakasa && currentConn.bakasa[from] && currentConn.bakasa[from].status !== 'off');
            if (isGameCommand || (currentConn.obito && currentConn.obito[from]) || (currentConn.scramble && currentConn.scramble[from]) || (currentConn.gameSolo && currentConn.gameSolo[from]) || (currentConn.game && currentConn.game[from]) || isBakasaActive) {
                await respondWithStrictTiming('⚠️', async () => {
                    await currentConn.sendMessage(from, { text: '⚠️ الألعاب دي بتشتغل جوه الجروبات بس يا نجم! ⚽🎮' }, { quoted: mek });
                });
                return;
            }
        }

        // =========================================================================
        // 🛑 [الألعاب وأنظمة التسلية - معالجة الـ Before الذكية]
        // =========================================================================
        let guessAnswered = false;
        let scrambleAnswered = false;
        let footballAnswered = false;
        let tttAnswered = false;
        let bakasaAnswered = false;
        let puzzleAnswered = false;

        if (gamePuzzle) {
            if (['فوق', 'تحت', 'يمين', 'شمال'].includes(normalizedBody)) {
                if (typeof gamePuzzle.execute === 'function') {
                    await gamePuzzle.execute(currentConn, mek, [], 'move', body);
                    puzzleAnswered = true;
                }
            } else if (normalizedBody === 'تلميح بازل' || normalizedBody === 'تلميح البازل') {
                if (typeof gamePuzzle.execute === 'function') {
                    await gamePuzzle.execute(currentConn, mek, [], 'تلميح', body);
                    puzzleAnswered = true;
                }
            } else if (normalizedBody === 'الغاء بازل' || normalizedBody === 'الغاء البازل') {
                if (typeof gamePuzzle.execute === 'function') {
                    await gamePuzzle.execute(currentConn, mek, [], 'الغاء', body);
                    puzzleAnswered = true;
                }
            }
        }

        if (gameBakasa) {
            if (typeof gameBakasa.before === 'function') bakasaAnswered = await gameBakasa.before(mek, currentConn);
            else if (gameBakasa.default && typeof gameBakasa.default.before === 'function') bakasaAnswered = await gameBakasa.default.before(mek, currentConn);
        }
        if (gameFootball) {
            if (typeof gameFootball.before === 'function') footballAnswered = await gameFootball.before(mek, currentConn);
            else if (gameFootball.default && typeof gameFootball.default.before === 'function') footballAnswered = await gameFootball.default.before(mek, currentConn);
        }
        if (gameGuess) {
            if ((currentConn.obito && currentConn.obito[from]) || ['كيف لعب احزر', 'كيف العب احزر', 'طريقه احزر', 'شراء تلميح احزر'].includes(normalizedBody)) {
                if (typeof gameGuess.before === 'function') guessAnswered = await gameGuess.before(mek, currentConn);
                else if (gameGuess.default && typeof gameGuess.default.before === 'function') guessAnswered = await gameGuess.default.before(mek, currentConn);
            }
        }
        if ((currentConn.scramble && currentConn.scramble[from]) || ['كيف لعب رتب', 'كيف العب رتب', 'طريقه رتب', 'شراء تلميح رتب'].includes(normalizedBody)) {
            try {
                const gameWordModule = await import('./plugins/game-word.js');
                const gameWord = gameWordModule.default || gameWordModule;
                if (gameWord && typeof gameWord === 'function') scrambleAnswered = await gameWord.before(mek, currentConn);
            } catch (e) {
                console.error("Error in gameWord Before:", e);
            }
        }
        if ((currentConn.gameSolo && currentConn.gameSolo[from]) || (currentConn.game && currentConn.game[from])) {
            if (gameTicTacToe) {
                if (typeof gameTicTacToe.before === 'function') tttAnswered = await gameTicTacToe.before(mek, currentConn);
                else if (gameTicTacToe.default && typeof gameTicTacToe.default.before === 'function') tttAnswered = await gameTicTacToe.default.before(mek, currentConn);
            }
        }

        let sarahaHandled = false;
        if (gameSaraha) {
            if (typeof gameSaraha === 'function') sarahaHandled = await gameSaraha(mek, currentConn);
            else if (gameSaraha.default && typeof gameSaraha.default === 'function') sarahaHandled = await gameSaraha.default(mek, currentConn);
        }
        
        // 🎮 [معالجة الألعاب والتأكد من عدم تضارب النقاط] 🎮
        let moviesAnswered = false;
        if (gameMovies) {
            if ((currentConn.movies && currentConn.movies[from]) || ['شرح لعبة افلام', 'شرح افلام', 'كيف لعب افلام', 'تلميح افلام', 'تلميح فيلم', 'انسحاب افلام', 'انسحاب فيلم', 'الغاء افلام', 'الغاء فيلم'].includes(normalizedBody)) {
                if (typeof gameMovies.before === 'function') moviesAnswered = await gameMovies.before(mek, currentConn);
                else if (gameMovies.default && typeof gameMovies.default.before === 'function') moviesAnswered = await gameMovies.default.before(mek, currentConn);
            }
        }

        if (guessAnswered || scrambleAnswered || footballAnswered || tttAnswered || bakasaAnswered || puzzleAnswered || moviesAnswered) {
            return;
        }
        if (sarahaHandled) return;

        // 🌐 فحص جلسة اختيار لغة الترجمة التفاعلية النشطة
        if (typeof checkTranslateSession === 'function') {
            const translateHandled = await checkTranslateSession(mek, currentConn, body, cleanSender, from);
            if (translateHandled) return;
        }

        // 📥 فحص جلسة اختيار صيغة التحويل النشطة (فيديو MP4 أو صوت MP3)
        if (typeof checkConvertSession === 'function') {
            const convertHandled = await checkConvertSession(mek, currentConn, body, cleanSender, from);
            if (convertHandled) return;
        }

        // =========================================================================
        // 🛑 [الألعاب وأنظمة التسلية - تشغيل الأوامر الأساسية لفتح الجيم]
        // =========================================================================
        if (/^(بازل|puzzle|لعبة بازل|لعبه بازل|لعبة البازل|لعبه البازل|ابدأ بازل|ابدا بازل|جيم بازل)$/i.test(normalizedBody)) {
            if (gamePuzzle) {
                await respondWithStrictTiming('🧩', async () => {
                    if (typeof gamePuzzle.execute === 'function') {
                        await gamePuzzle.execute(currentConn, mek, [], 'بازل', body);
                    }
                });
            }
            return;
        }

        let bakasaState = (currentConn.bakasa && currentConn.bakasa[from]);
        let isBakasaActive = bakasaState && bakasaState.status !== 'off';
        let isBakasaExplicitCmd = normalizedBody.startsWith('بكاسه') || normalizedBody.startsWith('بكاسة');
        
        let isBakasaSubCmd = false;
        if (isBakasaActive) {
            if (/^(انضمام|خروج|ابدأ|ابدا|بدا|خلصت|إلغاء|الغاء|قف|وقف|ايقاف|ستوب|تكملة|تكمله|كمل|\.)$/i.test(normalizedBody)) {
                isBakasaSubCmd = true;
            } else if (normalizedBody.startsWith('تصويت') || normalizedBody.startsWith('تخمين')) {
                isBakasaSubCmd = true;
            } else if (bakasaState.status === 'choosing_category' && /^(10|[1-9]|عشوائي|كل|ملابس|اكسسوارات|سيارات|عربيات|نقل|اكلات|طعام|مشروبات|دول|عواصم|بلاد|حيوانات|طيور|ادوات|اجهزة|منزلية|اماكن|مباني|مهن|وظائف|شغل|رياضة|رياضه|العاب|طبيعة|نباتات)/i.test(normalizedBody)) {
                isBakasaSubCmd = true;
            } else if (bakasaState.status === 'guessing' && /^[1-5]$/.test(normalizedBody)) {
                isBakasaSubCmd = true;
            }
        }

        if (isBakasaExplicitCmd || isBakasaSubCmd) {
            if (gameBakasa) {
                await respondWithStrictTiming('🃏', async () => {
                    if (typeof gameBakasa.after === 'function') await gameBakasa.after(mek, currentConn);
                    else if (gameBakasa.default && typeof gameBakasa.default.after === 'function') await gameBakasa.default.after(mek, currentConn);
                });
            }
            return;
        }

        if (/^(كوره|كورة|لعبة الكورة|لعبة كوره|كيف لعب كوره|كيف العب كوره|طريقه كوره|تلميح كوره|تلميح كورة|الغاء كوره|الغاء كورة|ايقاف كوره)$/i.test(normalizedBody)) {
            if (gameFootball) {
                await respondWithStrictTiming('⚽', async () => {
                    if (typeof gameFootball.after === 'function') await gameFootball.after(mek, currentConn);
                    else if (gameFootball.default && typeof gameFootball.default.before === 'function') await gameFootball.default.after(mek, currentConn);
                    else if (typeof gameFootball === 'function') await gameFootball(mek, currentConn);
                    else if (gameFootball.default && typeof gameFootball.default === 'function') await gameFootball.default(mek, currentConn);
                });
            }
            return;
        }
        let tttCommand = gameTicTacToe?.command || gameTicTacToe?.default?.command;
        if ((tttCommand && tttCommand.test(textLower)) || /^(xo|الخروج|انسحاب|اكس|او|اكس او)$/i.test(normalizedBody)) {
            if (gameTicTacToe) {
                await respondWithStrictTiming('❌', async () => {
                    if (typeof gameTicTacToe === 'function') await gameTicTacToe(mek, currentConn);
                    else if (gameTicTacToe.default && typeof gameTicTacToe.default === 'function') await gameTicTacToe.default(mek, currentConn);
                });
            }
            return;
        }
        if (/^(احزر|احذر|لعبة احزر|لعبة احذر|كيف لعب احزر|كيف العب احزر|طريقه احزر|شراء تلميح احزر|الغاء احزر|الغاء احذر)$/i.test(normalizedBody)) {
            if (gameGuess) {
                await respondWithStrictTiming('🔎', async () => {
                    if (typeof gameGuess === 'function') await gameGuess(mek, currentConn);
                    else if (gameGuess.default && typeof gameGuess.default === 'function') await gameGuess.default(mek, currentConn);
                });
            }
            return;
        }
        if (/^(رتب|ترتيب|لعبة رتب|كيف لعب رتب|كيف العب رتب|طريقه رتب|شراء تلميح رتب|الغاء رتب)$/i.test(normalizedBody)) {
            await respondWithStrictTiming('🔠', async () => {
                try {
                    const gameWordModule = await import('./plugins/game-word.js');
                    const gameWord = gameWordModule.default || gameWordModule;
                    if (gameWord && typeof gameWord === 'function') await gameWord(mek, currentConn);
                } catch (e) {
                    console.error("Error in gameWord Command:", e);
                }
            });
            return;
        }
        // =========================================================================
        if (/^(افلام|فيلم|لعبة افلام|لعبه افلام|خمن الفيلم)$/i.test(normalizedBody)) {
            if (gameMovies) {
                await respondWithStrictTiming('🎬', async () => {
                    if (typeof gameMovies === 'function') await gameMovies(mek, currentConn);
                    else if (gameMovies.default && typeof gameMovies.default === 'function') await gameMovies.default(mek, currentConn);
                });
            }
            return;
        }

        // =========================================================================
        // 💍 [لعبة زواج / جواز - إعلان زواج كوميدي بين اثنين من أعضاء الجروب]
        // =========================================================================
        if (/^(?:\.|\/|!)?(?:زواج|جواز|زوجني|لعبة زواج|لعبه زواج|لعبة جواز|لعبه جواز)(?:\s+.*)?$/i.test(normalizedBody)) {
            await respondWithStrictTiming('💍', async () => {
                const groupMeta = isRealGroup ? await getCachedGroupMetadata(currentConn, from) : null;
                await handleMarriageCommand(mek, currentConn, from, isRealGroup, sender, groupMeta);
            });
            return;
        }

        // =========================================================================
        // ✍️ [أمر خط / زخرفة - توليد 20 شكلاً بخطوط وزخارف المجال]
        // =========================================================================
        if (/^(?:\.|\/|!)?(?:خط|زخرفة|زخرفه|خطوط)(?:\s+.*)?$/i.test(normalizedBody)) {
            const rawTarget = body.replace(/^[./#!]*/, '').replace(/^(?:خط|زخرفة|زخرفه|خطوط)\s*/i, '').trim();
            await respondWithStrictTiming('✍️', async () => {
                await handleFontsCommand(mek, currentConn, rawTarget);
            });
            return;
        }

        // =========================================================================
        // 🌐 [أمر ترجمه / ترجمة - مترجم شادو بوت الذكي والتفاعلي]
        // =========================================================================
        if (/^(?:\.|\/|!)?(?:ترجم[هة]|ترجم|translate)(?:\s+.*)?$/i.test(normalizedBody)) {
            await respondWithStrictTiming('🌐', async () => {
                await handleTranslateCommand(mek, currentConn, body, cleanSender);
            });
            return;
        }

        // =========================================================================
        // 📥 [أمر تحويل / تنزيل - تحميل وتنزيل الفيديوهات والصور والأغاني]
        // =========================================================================
        if (/^(?:\.|\/|!)?(?:تحويل|تحميل|تنزيل|download)(?:\s+[\s\S]*)?$/i.test(normalizedBody)) {
            await respondWithStrictTiming('📥', async () => {
                await handleConvertCommand(mek, currentConn, body, cleanSender);
            });
            return;
        }

        // 📜 [قائمة الأوامر المقسمة إلى أقسام ذكية بالأرقام]
        // =========================================================================
        const cleanMenuCmd = normalizedBody.replace(/^[./#!]/, '').trim();
        const isMainMenuCmd = /^(اوامر|الاوامر|أوامر|الأوامر|منيو|المنيو|menu|help)$/i.test(cleanMenuCmd);
        const isAllMenuCmd = /^(اوامر الكل|الاوامر الكل|أوامر الكل|الأوامر الكل|منيو الكل|المنيو الكل|اوامر كل|الاوامر كل|منيو كل|الكل)$/i.test(cleanMenuCmd);

        let targetMenuSec = null;
        if (isAllMenuCmd) {
            targetMenuSec = 'all';
        } else if (/^(قسم\s*1|1)$/.test(cleanMenuCmd) || ['الالعاب', 'الألعاب', 'قسم الالعاب', 'قسم الألعاب'].includes(cleanMenuCmd)) {
            targetMenuSec = 1;
        } else if (/^(قسم\s*2|2)$/.test(cleanMenuCmd) || ['البروفايل', 'نقاط', 'قسم البروفايل', 'قسم النقاط'].includes(cleanMenuCmd)) {
            targetMenuSec = 2;
        } else if (/^(قسم\s*3|3)$/.test(cleanMenuCmd) || ['الجروب', 'الجروبات', 'الاشراف', 'الإشراف', 'قسم الجروب', 'قسم الاشراف'].includes(cleanMenuCmd)) {
            targetMenuSec = 3;
        } else if (/^(قسم\s*4|4)$/.test(cleanMenuCmd) || ['التنبيهات', 'الانذارات', 'قسم التنبيهات'].includes(cleanMenuCmd)) {
            targetMenuSec = 4;
        } else if (/^(قسم\s*5|5)$/.test(cleanMenuCmd) || ['التنصيب', 'البوتات الفرعية', 'قسم التنصيب'].includes(cleanMenuCmd)) {
            targetMenuSec = 5;
        } else if (/^(قسم\s*6|6)$/.test(cleanMenuCmd) || ['الحج', 'المالك', 'اوامر الحج', 'قسم الحج', 'قسم المالك'].includes(cleanMenuCmd)) {
            targetMenuSec = 6;
        } else if (/^(قسم\s*7|7)$/.test(cleanMenuCmd) || ['الذكاء', 'الميديا', 'قسم الذكاء', 'قسم الميديا'].includes(cleanMenuCmd)) {
            targetMenuSec = 7;
        } else if (/^(قسم\s*8|8)$/.test(cleanMenuCmd) || ['الردود', 'الدردشة', 'قسم الردود', 'قسم الدردشة'].includes(cleanMenuCmd)) {
            targetMenuSec = 8;
        } else if (/^(قسم\s*9|9)$/.test(cleanMenuCmd) || ['القناة', 'القناه', 'قناة', 'قناه', 'قناة المطور', 'قناه المطور', 'قسم القناة', 'قسم القناه', 'الموقع', 'موقع'].includes(cleanMenuCmd)) {
            targetMenuSec = 9;
        }

        let shouldExecuteMenu = isMainMenuCmd;
        if (targetMenuSec !== null) {
            const isNamedSectionWord = normalizedBody.startsWith('قسم ') || ['الالعاب', 'الألعاب', 'البروفايل', 'التنبيهات', 'التنصيب', 'اوامر الحج', 'الذكاء', 'الميديا', 'الردود', 'القناة', 'القناه', 'قناة', 'قناه', 'قناة المطور', 'قناه المطور'].includes(normalizedBody);
            if (isAllMenuCmd || isNamedSectionWord || !isRealGroup) {
                shouldExecuteMenu = true;
            } else if (isRealGroup) {
                // في الجروب إذا كتب رقماً من 1 لـ 8: نتأكد هل ريبلاي على المنيو أو طُلب المنيو مؤخراً بالجروب
                const ctxInfo = mek.message?.extendedTextMessage?.contextInfo;
                const quotedText = ctxInfo?.quotedMessage?.conversation ||
                                   ctxInfo?.quotedMessage?.extendedTextMessage?.text || '';
                const isQuotingMenu = quotedText.includes('قائمة أوامر') || quotedText.includes('Bot Menu') || quotedText.includes('اختر رقم القسم');
                const { recentMenuChats } = await import('./plugins/menu.js');
                const isRecentMenu = recentMenuChats.has(from) && (Date.now() - recentMenuChats.get(from) < 180000);
                let isGameActiveInRoom = isBakasaActive || (currentConn.gameSolo && currentConn.gameSolo[from]) || (currentConn.game && currentConn.game[from]) || (currentConn.obito && currentConn.obito[from]);
                if (isGameActiveInRoom && /^[1-9]$/.test(normalizedBody)) {
                    shouldExecuteMenu = false;
                } else if (isQuotingMenu || isRecentMenu) {
                    shouldExecuteMenu = true;
                }
            }
        }

        if (shouldExecuteMenu) {
            if (menuHandler) {
                await respondWithStrictTiming('📜', async () => {
                    const fn = typeof menuHandler === 'function' ? menuHandler : menuHandler.default;
                    if (typeof fn === 'function') await fn(mek, currentConn, targetMenuSec);
                });
            }
            return;
        }
        // 👑 [أمر المطور ومعلومات التنصيب]
        if (['المطور', '.المطور', 'مطور', '.مطور', 'المالك', 'صاحب البوت'].includes(normalizedBody)) {
            await respondWithStrictTiming('👑', async () => {
                const devMsg = 
                    `👑 *المطور الأساسي للبوتات (الحج شادو):* 💻✨\n` +
                    `🔗 https://wa.me/message/6GYOJZ7NVOIGM1?src=qr\n\n` +
                    `🌐 *لتنصيب بوتك الفرعي وإدارته عبر الموقع الرسمي:*\n` +
                    `🔗 https://shadow-bott.web.app/\n\n` +
                    `✨ ادخل الموقع، اكتب رقمك، وهيطلعلك كود الاقتران وباسورد سري خاص ببوتك فوراً! 🚀`;
                await currentConn.sendMessage(from, { text: devMsg }, { quoted: mek });
            });
            return;
        }

        if (normalizedBody === 'عدد الناس' || normalizedBody === 'العدد' || normalizedBody === 'عدد الاعضاء') {
            if (isRealGroup) {
                await respondWithStrictTiming('📊', async () => {
                    try {
                        let groupMetadata = await currentConn.groupMetadata(from);
                        let count = groupMetadata.participants.length;
                        await currentConn.sendMessage(from, { text: `📊 *عدد الناس المتواجدين في الروم حالياً هو:* ${count} عضو ✨` }, { quoted: mek });
                    } catch (e) {}
                });
            } else {
                await respondWithStrictTiming('❌', async () => {
                    await currentConn.sendMessage(from, { text: `❌ الأمر ده بيشتغل جوه الجروبات بس يا فنان.` }, { quoted: mek });
                });
            }
            return;
        }
        
        // =========================================================================
        // 🪪 [نظام بطاقتي والتسجيل المتكامل المحفوظ بالداتا بيز]
        // =========================================================================
        let userProfileData = findUserData(sender, localDB);
        if (!userProfileData) {
            userProfileData = {
                name: mek.pushName || 'عضو جديد', age: 'غير مسجل', status: 'غير مسجل', bio: 'لا يوجد بايو حالياً',
                points: 1000, level: 1, joinedAt: getArabicDateTime(), hasRegistered: false, isInfinite: false
            };
            localDB.users[standardSenderJid] = userProfileData;
            saveLocalDB(localDB);
        }

        if (/^(?:سجل|تسجيل)(?:\s|$)/i.test(normalizedBody)) {
            const registrationData = body.replace(/^(سجل|تسجيل)\s*/i, '').trim();
            let parts = registrationData ? registrationData.split(/[\|\-\/\,\،]+/).map(p => p.trim()).filter(Boolean) : [];
            if (parts.length < 2 && registrationData) {
                const spaceParts = registrationData.split(/\s+/).filter(Boolean);
                if (spaceParts.length >= 2) parts = spaceParts;
            }
            // إذا كتب (سجل) فقط أو بيانات غير مكتملة، نبدأ التسجيل التفاعلي خطوة بخطوة
            if (!registrationData || parts.length < 2) {
                if (!isAbsoluteOwner && !isMainHajj && !userProfileData.isInfinite) {
                    if (userProfileData.hasRegistered && (userProfileData.points || 0) < 20) {
                        await respondWithStrictTiming('❌', async () => {
                            await currentConn.sendMessage(from, { text: `❌ رصيد نقاطك الحالي [ ${userProfileData.points || 0} ] غير كافي لتعديل البروفايل! تحتاج على الأقل 20 نقطة.` }, { quoted: mek });
                        });
                        return;
                    }
                }

                clearRegisterSession(cleanSender);
                const timer = setTimeout(() => { clearRegisterSession(cleanSender); }, 2 * 60 * 1000);
                registerTimers.set(cleanSender, timer);
                registerSessions.set(cleanSender, { step: 1, chat: from });

                await respondWithStrictTiming('🪪', async () => {
                    const startRegMsg = 
                        `🪪 *[ نظام تسجيل البطاقة الشخصية - الخطوة 1 من 4 ]* 📝\n\n` +
                        `عايز تحط اسم إيه في بطاقتك؟ 👤\n\n` +
                        `💡 _اكتب اسمك الذي تريده، أو اكتب *(الغاء)* للتراجع في أي وقت._`;
                    await currentConn.sendMessage(from, { text: startRegMsg }, { quoted: mek });
                });
                return;
            }
            if (!isAbsoluteOwner && !isMainHajj && !userProfileData.isInfinite) {
                if ((userProfileData.points || 0) < 20) {
                    await respondWithStrictTiming('❌', async () => {
                        await currentConn.sendMessage(from, { text: `❌ رصيد نقاطك الحالي [ ${userProfileData.points || 0} ] غير كافي لتعديل البروفايل! تحتاج على الأقل 20 نقطة.` }, { quoted: mek });
                    });
                    return;
                }
                userProfileData.points -= 20;
            }
            
            const partsList = parts;
            let regName = partsList[0] ? partsList[0].replace(/^(الاسم|الاسم\s*:|اسم\s*:)\s*/i, '').trim() : (userProfileData.name || 'عضو جديد');
            let regAge = partsList[1] ? partsList[1].replace(/^(السن|العمر|السن\s*:|العمر\s*:)\s*/i, '').trim() : (userProfileData.age || 'غير مسجل');
            let regStatus = partsList[2] ? partsList[2].replace(/^(الحالة|الحاله|الحالة\s*الاجتماعية|الحاله\s*الاجتماعيه)\s*:\s*/i, '').trim() : (userProfileData.status || 'غير مسجل');
            let regBio = partsList[3] ? partsList[3].replace(/^(البايو|نبذة|نبذه|الوصف)\s*:\s*/i, '').trim() : (userProfileData.bio || 'لا يوجد بايو حالياً');

            userProfileData.name = regName || 'عضو جديد';
            userProfileData.age = regAge || 'غير مسجل';
            userProfileData.status = regStatus || 'غير مسجل';
            userProfileData.bio = regBio || 'لا يوجد بايو حالياً';
            userProfileData.joinedAt = userProfileData.joinedAt || getArabicDateTime();
            userProfileData.hasRegistered = true;

            if (isAbsoluteOwner || isMainHajj) {
                userProfileData.isInfinite = true;
                userProfileData.points = 999999999999;
                userProfileData.level = 999;
            }

            // مزامنة فورية على كل المعرفات
            localDB.users[standardSenderJid] = { ...userProfileData };
            localDB.users[`${cleanSender}@lid`] = { ...userProfileData };
            localDB.users[sender] = { ...userProfileData };
            let mappedSender = localDB.lidMap?.[cleanSender];
            if (mappedSender) {
                localDB.users[`${mappedSender}@s.whatsapp.net`] = { ...userProfileData };
                localDB.users[`${mappedSender}@lid`] = { ...userProfileData };
            }

            for (const key of Object.keys(localDB.users)) {
                let cleanKey = getCleanNumber(key);
                if (cleanKey === cleanSender || (mappedSender && cleanKey === mappedSender)) {
                    localDB.users[key] = { ...userProfileData };
                }
            }

            // تثبيت رتبة ونقاط الحج الأصلي الملكية دون التعدي على الاسم أو البيانات المسجلة
            if (isAbsoluteOwner) {
                localDB.users['194961618301016@s.whatsapp.net'] = { ...userProfileData };
                localDB.users['201129249396@s.whatsapp.net'] = { ...userProfileData };
                localDB.users['194961618301016@lid'] = { ...userProfileData };
                localDB.users['201229409956@s.whatsapp.net'] = { ...userProfileData };
            }
            saveLocalDB(localDB);

            await respondWithStrictTiming('🎉', async () => {
                let textSuccess = `*🎉 تم حفظ وتحديث بيانات بروفايلك بنجاح!*`;
                if (!isAbsoluteOwner && !isMainHajj && !userProfileData.isInfinite) textSuccess += `\n🪙 تم خصم 20 نقطة رسوم تعديل. رصيدك المتبقي: [ ${userProfileData.points} ] نقطة.`;
                await currentConn.sendMessage(from, { text: textSuccess }, { quoted: mek });
            });
            return;
        }
        
        // 📇 [عرض البروفايل]
        if (
            normalizedBody.startsWith('بطاقتي') || 
            normalizedBody.startsWith('بطاقة') || 
            normalizedBody.startsWith('بطاقه') || 
            normalizedBody.startsWith('بروفيل') || 
            normalizedBody.startsWith('بروفايل') ||
            normalizedBody.startsWith('بروفايلي') ||
            normalizedBody.startsWith('بروف') ||
            normalizedBody.startsWith('كارتي') ||
            normalizedBody.startsWith('كرتي') ||
            normalizedBody.startsWith('حسابي')
        ) {
            let targetUser = mek.message?.extendedTextMessage?.contextInfo?.participant;
            if (!targetUser) {
                let mentioned = mek.message?.extendedTextMessage?.contextInfo?.mentionedJid;
                if (mentioned && mentioned.length > 0) targetUser = mentioned[0];
            }
            if (!targetUser) {
                let cleanNumbersInText = (body || '').match(/[0-9]{8,16}/g);
                if (cleanNumbersInText && cleanNumbersInText.length > 0) {
                    let num = cleanNumbersInText[0];
                    if (num.startsWith('01') && num.length === 11) num = '2' + num;
                    targetUser = num.length > 14 ? `${num}@lid` : `${num}@s.whatsapp.net`;
                }
            }
            if (!targetUser) targetUser = sender;

            let targetCleanNum = getCleanNumber(targetUser);
            let mappedNum = localDB.lidMap?.[targetCleanNum];
            let cleanDBUser = cleanUserJid(targetUser);

            const isTargetOriginalHajj = Boolean(
                (targetCleanNum && (targetCleanNum === ownerPhone || targetCleanNum === ownerLid)) ||
                (mappedNum && (mappedNum === ownerPhone || mappedNum === ownerLid)) ||
                (targetUser === sender && mek.key.fromMe)
            );
            const subMainHajjList = currentConn.isSubBot ? (subBotConfig?.subMainHajjUsers || []) : [];
            const subAssistantHajjList = currentConn.isSubBot ? (subBotConfig?.subHajjUsers || []) : [];
            const isTargetSubOwner = Boolean(currentConn.isSubBot && subBotConfig && (
                (subBotConfig.adminPhone && (targetCleanNum === cleanPhoneNumber(subBotConfig.adminPhone) || mappedNum === cleanPhoneNumber(subBotConfig.adminPhone))) ||
                (subBotConfig.adminLid && (targetCleanNum === getCleanNumber(subBotConfig.adminLid) || mappedNum === getCleanNumber(subBotConfig.adminLid))) ||
                (subBotConfig.adminJid && targetCleanNum === getCleanNumber(subBotConfig.adminJid))
            ));
            const isTargetMainHajj = isTargetOriginalHajj || isTargetSubOwner || (currentConn.isSubBot
                ? isUserInList(targetUser, subMainHajjList)
                : isUserInList(targetUser, localDB.mainHajjUsers));
            const isTargetAssistantHajj = !isTargetMainHajj && (currentConn.isSubBot
                ? isUserInList(targetUser, subAssistantHajjList)
                : isUserInList(targetUser, localDB.hajjUsers));

            let targetData = findUserData(targetUser, localDB);
            if (!targetData) {
                targetData = {
                    name: isTargetOriginalHajj ? 'شادو' : (mek.message?.extendedTextMessage?.contextInfo?.pushName || mek.pushName || 'عضو غير مسجل'),
                    age: isTargetOriginalHajj ? '21' : 'غير مسجل',
                    status: isTargetOriginalHajj ? 'مرتبط' : 'غير مسجل',
                    bio: isTargetOriginalHajj ? 'Me and Zuzu always ❤️' : 'لا يوجد بايو حالياً',
                    points: isTargetOriginalHajj ? 999999999999 : (isTargetAssistantHajj ? 1000000 : 1000),
                    level: isTargetOriginalHajj ? 999 : (isTargetAssistantHajj ? 500 : 1),
                    joinedAt: isTargetOriginalHajj ? '١٣‏/٠٧‏/٢٠٢٦، ٠٦:٤٦:٤٨ م' : getArabicDateTime(),
                    hasRegistered: isTargetOriginalHajj,
                    isInfinite: isTargetOriginalHajj
                };
                localDB.users[cleanDBUser] = targetData;
                saveLocalDB(localDB);
            }

            if (isTargetOriginalHajj) {
                if (!targetData.hasRegistered) {
                    targetData.name = targetData.name || 'شادو';
                    targetData.age = targetData.age || '21';
                    targetData.status = targetData.status || 'مرتبط';
                    targetData.bio = targetData.bio || 'Me and Zuzu always ❤️';
                    targetData.joinedAt = targetData.joinedAt || '١٣‏/٠٧‏/٢٠٢٦، ٠٦:٤٦:٤٨ م';
                }
                targetData.points = 999999999999;
                targetData.level = 999;
                targetData.isInfinite = true;
            }

            let checkIsAdmin = false;
            try {
                if (isRealGroup) {
                    const groupMetadata = await currentConn.groupMetadata(from);
                    checkIsAdmin = !!groupMetadata.participants.find(p => {
                        let pClean = getCleanNumber(p.id);
                        return pClean === targetCleanNum || (mappedNum && pClean === mappedNum);
                    })?.admin;
                }
            } catch (e) {}

            let userRole = '🌱 عضو عادي';
            let finalPoints = (isTargetOriginalHajj || isTargetMainHajj || targetData.isInfinite) ? '♾️ لا نهائي' : (targetData.points || 0).toLocaleString('ar-EG');
            let finalLevel = (isTargetOriginalHajj || isTargetMainHajj) ? 999 : (targetData.level || 1);

            if (isTargetOriginalHajj) {
                userRole = '👑 الحج الأصلي (صاحب البوت وبابا المجال)';
                finalLevel = 999;
                finalPoints = '♾️ لا نهائي';
            } else if (isTargetMainHajj) {
                userRole = '👑 حج أساسي بالسستم';
                finalLevel = 999;
                finalPoints = '♾️ لا نهائي';
            } else if (isTargetAssistantHajj) {
                userRole = checkIsAdmin ? '🛡️ أدمن + ⚔️ حج مساعد' : '⚔️ حج مساعد';
                finalLevel = 500;
            } else if (checkIsAdmin) {
                userRole = '🛡️ أدمن الجروب';
            } else {
                userRole = ((targetData.points || 0) >= 5000 || targetData.isInfinite) ? '🏅 أسطورة الشادو' : '🌱 عضو عادي';
            }

            let displayTargetNum = (mappedNum && targetCleanNum.length > 14) ? mappedNum : targetCleanNum;

            let cardText = `*🪪 بـطـاقـة الـهـويـة الـشـخـصـيـة 🪪*\n`;
            cardText += `*━━━━━━━━━━━━━━━━━━━━━*\n\n`;
            cardText += `*👤 الاسـم:* ${targetData.name || 'عضو غير مسجل'}\n`;
            cardText += `*🔢 الـسـن:* ${targetData.age || 'غير مسجل'}\n`;
            cardText += `*💍 الـحـالـة:* ${targetData.status || 'غير مسجل'}\n`;
            cardText += `*📝 الـبـايو:* ${targetData.bio || 'لا يوجد بايو حالياً'}\n\n`;
            cardText += `*📊 إحـصـائـيـات الـسـسـتـم:*\n`;
            cardText += `*━━━━━━━━━━━━━━━━━━━━━*\n`;
            cardText += `*🎖️ الـرتبـة:* ${userRole}\n`;
            cardText += `*🪙 الـنـقـاط:* [ ${finalPoints} ] نقطة ✨\n`;
            cardText += `*📈 الـمـسـتـوى:* Level ${finalLevel}\n`;
            cardText += `*📅 تـاريخ التسجيل:* ${targetData.joinedAt || 'غير معروف'}\n\n`;
            cardText += `*📱 حـسـاب الـمـسـتـخـدم:* @${displayTargetNum}`;
            
            await respondWithStrictTiming('📇', async () => {
                await currentConn.sendMessage(from, { text: cardText, mentions: [targetUser] }, { quoted: mek });
            });
            return;
        }

        // =========================================================================
        // 💬 [الردود التلقائية الذكية المخصصة]
        // =========================================================================
        if (dynamicState[sender] === 'waiting_for_shatema_clarification') {
            if (['انت', 'اه انت', 'ايوا انت', 'انت وهو', 'اه انت وهو', 'ايوا انت وهو'].includes(normalizedBody)) {
                delete dynamicState[sender];
                await respondWithStrictTiming('🐤', async () => {
                    await currentConn.sendMessage(from, { text: 'مش هرد عليك لاجل ابويا' }, { quoted: mek });
                });
                return;
            } else if (['لا مش انت', 'لا', 'مش انت'].includes(normalizedBody)) {
                delete dynamicState[sender];
                await respondWithStrictTiming('🤝', async () => {
                    await currentConn.sendMessage(from, { text: 'خلصانه يا حب فهمت غلط 🐤' }, { quoted: mek });
                });
                return;
            }
        }
        
        if (dynamicState[sender] === 'waiting_for_call_clarification') {
            if (['لا قولي', 'قولي'].includes(normalizedBody)) {
                delete dynamicState[sender];
                await respondWithStrictTiming('😇', async () => {
                    await currentConn.sendMessage(from, { text: 'لا عشان انا محترم' }, { quoted: mek });
                });
                return;
            } else {
                delete dynamicState[sender];
            }
        }

        if (['بموت', 'مت', 'فطست', 'يلهوي بموت'].includes(normalizedBody)) {
            await respondWithStrictTiming('😂', async () => {
                await currentConn.sendMessage(from, { text: 'روح موت بعيد 🐤😂' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'بحبك ياض' || normalizedBody === 'انت قلبي' || normalizedBody === 'قلبي ياض' || normalizedBody === 'انتي قلبي' || normalizedBody === 'انتي مراتي' || normalizedBody === 'ما تيجي') {
            await respondWithStrictTiming('🏳️‍🌈', async () => {
                await currentConn.sendMessage(from, { text: 'انا شاكك فيكم من البدايه  🐤🏳️‍🌈' }, { quoted: mek });
            });
            return;
        }

        if (['بحبك', 'احبك', 'وحشتيني', 'حبك', 'حبي', 'بموت فيكي'].includes(normalizedBody)) {
            await respondWithStrictTiming('🐤', async () => {
                await currentConn.sendMessage(from, { text: 'مش ناقصه محن بقي🐤' }, { quoted: mek });
            });
            return;
        }
        if (new RegExp(`^بكرهك$|^بكرهكم$|^بكره$|^بكرهك يا ${botName.toLowerCase()}$|^بكرهك يا بوت$`).test(normalizedBody)) {
            await respondWithStrictTiming('😏', async () => {
                await currentConn.sendMessage(from, { text: 'اكتر  🐤😂' }, { quoted: mek });
            });
            return;
        }
        if (['جوزوني', 'عايز اتجوز', 'عايزه اتجوز'].includes(normalizedBody)) {
            await respondWithStrictTiming('🧞', async () => {
                await currentConn.sendMessage(from, { text: 'كلم جني هتحللك الحوار' }, { quoted: mek });
            });
            return;
        }
        if (['قلبي', 'حبيبي', 'قلبو'].includes(normalizedBody)) {
            await respondWithStrictTiming('❤️', async () => {
                await currentConn.sendMessage(from, { text: 'حبيبي يا فنان❤️' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === `اسمك ${botName.toLowerCase()}`) {
            await respondWithStrictTiming('👀', async () => {
                await currentConn.sendMessage(from, { text: 'اه' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === `${botName.toLowerCase()} اسمك الحقيقي`) {
            await respondWithStrictTiming('🤖', async () => {
                await currentConn.sendMessage(from, { text: 'اه ابويا الي مخترلهولي' }, { quoted: mek });
            });
            return;
        }
        if (['طيب', 'طويب'].includes(normalizedBody)) {
            await respondWithStrictTiming('🤝', async () => {
                await currentConn.sendMessage(from, { text: 'اخويا يعم 🐤' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'ابوك مين') {
            await respondWithStrictTiming('👑', async () => {
                await currentConn.sendMessage(from, { text: `أبويا وصاحب فضل عليا هو الحج شادو بابا الكل 👑❤️` }, { quoted: mek });
            });
            return;
        }
        if (['metzaalsh', 'متزعلش', 'metzaalsh meny', 'خلاص متزعلش'].includes(normalizedBody)) {
            await respondWithStrictTiming('🥺', async () => {
                await currentConn.sendMessage(from, { text: `خلاص مش زعلان يا قلب ${botName} ❤️🐤` }, { quoted: mek });
            });
            return;
        }
        if (['metjiibi bosa', 'تعالي نجوز', 'مراتي'].includes(normalizedBody)) {
            await respondWithStrictTiming('🤦‍♂️', async () => {
                await currentConn.sendMessage(from, { text: 'حسبي الله فيكم' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'بوت عبيط') {
            await respondWithStrictTiming('😏', async () => {
                await currentConn.sendMessage(from, { text: 'فكريني زيك ولا اي' }, { quoted: mek });
            });
            return;
        }
        if (['metigi', 'متيجي', 'تيجي'].includes(normalizedBody)) {
            await respondWithStrictTiming('🤫', async () => {
                await currentConn.sendMessage(from, { text: 'بس يا بابا عيب' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'غور') {
            await respondWithStrictTiming('𫝩', async () => {
                await currentConn.sendMessage(from, { text: `لا قاعد مع ${botName} 🐤` }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'يوه') {
            await respondWithStrictTiming('😮', async () => {
                await currentConn.sendMessage(from, { text: 'وه' }, { quoted: mek });
            });
            return;
        }

        if (normalizedBody === botName.toLowerCase() || (normalizedCallName && normalizedBody === normalizedCallName)) {
            await respondWithStrictTiming('✨', async () => {
                await currentConn.sendMessage(from, { text: 'تحت امرك يا فنان اتفضل يا حبيبي اامر❤️' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'بوت' || normalizedBody === 'يا بوت') {
            await respondWithStrictTiming('💫', async () => {
                if (lastBotTime[sender] && (now - lastBotTime[sender] > 120000)) {
                    botCounter[sender] = 0;
                }
                if (!botCounter[sender]) botCounter[sender] = 0;
                botCounter[sender]++;
                lastBotTime[sender] = now;
                if (botCounter[sender] >= 5) {
                    await currentConn.sendMessage(from, { text: `خلاص يا حبيبي قولنا ${botName}` }, { quoted: mek });
                } else {
                    await currentConn.sendMessage(from, { text: `اسمي ${botName} يا نجم  🐤💫` }, { quoted: mek });
                }
            });
            return;
        }
        if (['مزه', 'امزه'].includes(normalizedBody)) {
            await respondWithStrictTiming('🐤', async () => {
                await currentConn.sendMessage(from, { text: 'مزه ف عينك🐤' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'حصل') {
            await respondWithStrictTiming('📞', async () => {
                await currentConn.sendMessage(from, { text: 'عباس اتصل 🐤' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'اشط') {
            await respondWithStrictTiming('👍', async () => {
                await currentConn.sendMessage(from, { text: 'خلصا  🐤' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'atصل بمين' || normalizedBody === 'اتصل بمين') {
            dynamicState[sender] = 'waiting_for_call_clarification';
            await respondWithStrictTiming('🤔', async () => {
                await currentConn.sendMessage(from, { text: 'بلاش اقولك 🐤' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'اه') {
            await respondWithStrictTiming('🛣️', async () => {
                await currentConn.sendMessage(from, { text: 'في الشارع الي وراه 🐤' }, { quoted: mek });
            });
            return;
        }

        if (normalizedBody === 'انت بتاخد') {
            await respondWithStrictTiming('🤐', async () => {
                await currentConn.sendMessage(from, { text: 'بس يا بابا عيب 🐤' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'تعال اديك') {
            await respondWithStrictTiming('', async () => {
                await currentConn.sendMessage(from, { text: 'شرح مبكلمش عيال صغيره' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === ` فين ${botName.toLowerCase()}`) {
            await respondWithStrictTiming('🙋‍♂️', async () => {
                await currentConn.sendMessage(from, { text: 'انا موجود يا قلبي' }, { quoted: mek });
            });
            return;
        }
        if (['انت تبع مين', 'انت تبع مين يا بوت', 'تبع مين انت', 'تبع مين'].includes(normalizedBody)) {
            await respondWithStrictTiming('👑', async () => {
                const ownerName = currentConn.isSubBot ? `الحج الأساسي (+${currentConn.subBotConfig?.adminPhone || 'مالكي'})` : 'الحج شادو الأصلي';
                await currentConn.sendMessage(from, { text: `تبع ${ownerName} 👑❤️` }, { quoted: mek });
            });
            return;
        }
        if (['مين', 'انت مين', 'مين انت'].includes(normalizedBody)) {
            await respondWithStrictTiming('🤖', async () => {
                await currentConn.sendMessage(from, { text: `أنا بوت (${botName}) في خدمتك يا نجم! 🤖✨` }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'اععع') {
            await respondWithStrictTiming('🤢', async () => {
                await currentConn.sendMessage(from, { text: 'مش ناقصه ترجيع بقي🐤' }, { quoted: mek });
            });
            return;
        }
        if (['خلصا', 'خلصانه'].includes(normalizedBody)) {
            await respondWithStrictTiming('❤️', async () => {
                await currentConn.sendMessage(from, { text: 'حبيب اخوك ❤️' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'اخويا') {
            await respondWithStrictTiming('❤️', async () => {
                await currentConn.sendMessage(from, { text: 'قلب اخوك❤️' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'ودي يا فنان') {
            await respondWithStrictTiming('❤️', async () => {
                await currentConn.sendMessage(from, { text: 'قلب الفنان ❤️' }, { quoted: mek });
            });
            return;
        }
        if (['ودي', 'وديي', 'ودييي', 'وديييي'].includes(normalizedBody)) {
            await respondWithStrictTiming('💫', async () => {
                await currentConn.sendMessage(from, { text: 'اديلو يا فنانن 💫🐤' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody.includes('طرش')) {
            await respondWithStrictTiming('👂', async () => {
                await currentConn.sendMessage(from, { text: 'انت اطرش يابا🐤😂' }, { quoted: mek });
            });
            return;
        }
        if (normalizedBody === 'عاش') {
            await respondWithStrictTiming('❤️', async () => {
                await currentConn.sendMessage(from, { text: 'حبييي❤️' }, { quoted: mek });
            });
            return;
        }

        // 👑 ردود خاصة وفورية للحج شادو الأصلي في المحادثات الخاصة
        if (isAbsoluteOwner && !isRealGroup) {
            if (['الو', 'يا شادو', 'شادو', 'انت فين', 'انت شغال', 'شغال', 'موجود', 'هاي', 'هلو'].includes(normalizedBody)) {
                await respondWithStrictTiming('👑', async () => {
                    await currentConn.sendMessage(from, { 
                        text: `👑 *عيون شادو وروحه يا حج شادو يا غالي!* ❤️⚡\n\nأنا شغال وتحت أمرك في أي لحظة وبأعلى كفاءة.\nأؤمرني يا كبير أو اكتب *(الاوامر)* عشان تشوف كل المميزات! 🚀` 
                    }, { quoted: mek });
                });
                return;
            }
        }

        // 🌸 التحيات العامة في الخاص والجروبات
        if (['السلام عليكم', 'سلام عليكم', 'السلام عليكم ورحمة الله', 'سلام عليكم ورحمة الله وبركاته'].includes(normalizedBody)) {
            await respondWithStrictTiming('🌸', async () => {
                const title = isAbsoluteOwner ? 'يا بابا الحج شادو الغالي 👑❤️' : 'يا فنان 🌸';
                await currentConn.sendMessage(from, { text: `وعليكم السلام ورحمة الله وبركاته ${title}! نورت شادو بوت ✨` }, { quoted: mek });
            });
            return;
        }

        if (['ازيك', 'عامل ايه', 'اخبارك', 'ازيك يا شادو', 'عامل ايه يا شادو', 'شخبارك'].includes(normalizedBody)) {
            await respondWithStrictTiming('❤️', async () => {
                const title = isAbsoluteOwner ? 'بخير ونعمة طول ما حضرتك بخير يا بابا الحج شادو 👑❤️' : 'الحمد لله يا فنان بخير طول ما انت بخير! ❤️✨';
                await currentConn.sendMessage(from, { text: title }, { quoted: mek });
            });
            return;
        }

        if (['صباح الخير', 'صباح الفل', 'صباح الورد', 'صباح النور'].includes(normalizedBody)) {
            await respondWithStrictTiming('☀️', async () => {
                const title = isAbsoluteOwner ? 'يا صباح النور والسرور على أغلى وأطيب حج في الدنيا! 👑❤️' : 'صباح الورد والياسمين يا فنان! ☀️🌸';
                await currentConn.sendMessage(from, { text: title }, { quoted: mek });
            });
            return;
        }

        if (['مساء الخير', 'مساء الفل', 'مساء الورد', 'مساء النور'].includes(normalizedBody)) {
            await respondWithStrictTiming('🌙', async () => {
                const title = isAbsoluteOwner ? 'يا مساء الورد والياسمين على الحج شادو نور عيني! 👑❤️' : 'مساء الورد والجمال يا نجم! 🌙✨';
                await currentConn.sendMessage(from, { text: title }, { quoted: mek });
            });
            return;
        }

        // 🛑 فحص الشتائم ككلمة مفردة ومطابقة تماماً (للبوت المحترم فقط)
        if (isExactShatema && !isBadPersonality) {
            dynamicState[sender] = 'waiting_for_shatema_clarification';
            await respondWithStrictTiming('🤨', async () => {
                await currentConn.sendMessage(from, { text: 'انا ولا مين' }, { quoted: mek });
            });
            return;
        }



    } catch (err) {
        console.log('خطأ في معالجة مفسر الرسائل داخل handler.js:', err);
    }
}

