import fs from 'fs';
import path from 'path';
import os from 'os';
import axios from 'axios';
import btchDownloader from 'btch-downloader';
import { ytmp3, ytmp4, search as ytdlSearch } from 'ytdl-lite';
import { spawn, spawnSync } from 'child_process';
import { createRequire } from 'module';
import { downloadContentFromMessage } from '@whiskeysockets/baileys';
import { loadSubBotsRegistry, saveSubBotsRegistry, updateSubBotHajj, activeSubBots, cleanPhoneNumber } from '../core/subbot.js';
import { loadLocalDB, saveLocalDB } from '../core/database.js';
import handleStickerCommand from './sticker.js';
import handleImageCommand from './image.js';
import { handleQuranCommand } from './quran.js';

const dbPath = path.join(process.cwd(), 'scramble_db.json');

// 🧹 تحرير أي بقايا كاش قديمة من الذاكرة
if (global.viewOnceCache instanceof Map) {
    try { global.viewOnceCache.clear(); } catch (_) {}
    delete global.viewOnceCache;
}

// ⏱️ فترات التأخير المضبوطة بالملي ثانية للحماية من الحظر (مخففة ثانية لسرعة الاستجابة)
const DELAYS = {
    commandReact: 1000,     // وقت الرياكت الطبيعي
    textReply: 1000,        // التأخير قبل التنفيذ والرد
    welcomeDelay: 2500,     // ترحيب الأعضاء الجدد
    actionExecute: 1500     // التأخير قبل الطرد أو الخروج
};

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const pendingGroupRequests = {};
const linkSpamCounter = {};
const stopRequestsControl = {};
const recentWelcomes = new Set();
const recentWatchDemotes = new Set();
const recentJoinRequesters = new Map(); // groupId -> Map<cleanId, timestamp>
const recentGroupBadMsgs = global.__shadowGroupBadMsgs || new Map(); // groupId -> Array<{ key, kind, ts }>
global.__shadowGroupBadMsgs = recentGroupBadMsgs;
const GROUP_BAD_MSGS_FILE = path.join(process.cwd(), 'sessions', 'group_bad_msgs.json');
const GROUP_BAD_MSGS_TTL_MS = 48 * 60 * 60 * 1000; // 48 ساعة (حد الحذف للجميع في واتساب)
let _badMsgsSaveTimer = null;

function loadGroupBadMsgsFromDisk() {
    try {
        if (!fs.existsSync(GROUP_BAD_MSGS_FILE)) return;
        const raw = JSON.parse(fs.readFileSync(GROUP_BAD_MSGS_FILE, 'utf8'));
        const now = Date.now();
        if (raw && typeof raw === 'object') {
            for (const [gid, arr] of Object.entries(raw)) {
                if (!Array.isArray(arr)) continue;
                const fresh = arr.filter(x => x?.key?.id && (now - (Number(x.ts) || 0)) <= GROUP_BAD_MSGS_TTL_MS).slice(-50);
                if (fresh.length > 0) recentGroupBadMsgs.set(gid, fresh);
            }
        }
    } catch (_) {}
}
loadGroupBadMsgsFromDisk();

function scheduleSaveGroupBadMsgs() {
    if (_badMsgsSaveTimer) return;
    _badMsgsSaveTimer = setTimeout(() => {
        _badMsgsSaveTimer = null;
        try {
            const dir = path.dirname(GROUP_BAD_MSGS_FILE);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const now = Date.now();
            const obj = {};
            for (const [gid, arr] of recentGroupBadMsgs.entries()) {
                const fresh = (arr || []).filter(x => x?.key?.id && (now - (Number(x.ts) || 0)) <= GROUP_BAD_MSGS_TTL_MS).slice(-50);
                if (fresh.length > 0) obj[gid] = fresh;
            }
            fs.writeFileSync(GROUP_BAD_MSGS_FILE, JSON.stringify(obj), 'utf8');
        } catch (_) {}
    }, 3000);
}

function recordGroupBadMsg(gid, key, kind) {
    if (!gid || !key?.id) return;
    let arr = recentGroupBadMsgs.get(gid);
    if (!arr) {
        arr = [];
        recentGroupBadMsgs.set(gid, arr);
        while (recentGroupBadMsgs.size > 40) {
            recentGroupBadMsgs.delete(recentGroupBadMsgs.keys().next().value);
        }
    }
    if (!arr.some(item => item.key?.id === key.id)) {
        arr.push({ key, kind, ts: Date.now() });
        if (arr.length > 50) arr.shift();
        scheduleSaveGroupBadMsgs();
    }
}
global.__shadowRecordGroupBadMsg = recordGroupBadMsg;
const pendingLastRequestRangePrompt = new Map(); // `${botKey}_${from}_${cleanSenderNum}` -> { startHour, startMin, endHour, endMin, startMeridiem, endMeridiem, expiresAt }
const pendingGroupProtectionPrompt = new Map(); // `${botKey}_${from}_${cleanSenderNum}` -> expiresAt

/**
 * 🕵️‍♂️ حل هوية المسؤول أو العضو (رقم الهاتف والـ LID) من بيانات الحدث أو أعضاء الجروب
 */
function resolveActorIdentity(jid, pn, groupMeta, localDB) {
    const cleanA = getCleanNumber(jid);
    const cleanPn = getCleanNumber(pn);
    let resolvedPhone = cleanPn || (jid?.endsWith('@s.whatsapp.net') ? cleanA : '') || localDB.lidMap?.[cleanA] || '';
    let resolvedLid = (jid?.endsWith('@lid') ? cleanA : '') || localDB.lidMap?.[cleanPn] || '';

    if ((!resolvedPhone || !resolvedLid) && Array.isArray(groupMeta?.participants)) {
        const found = groupMeta.participants.find(m => {
            const m1 = getCleanNumber(m.id);
            const m2 = getCleanNumber(m.lid);
            const m3 = getCleanNumber(m.phoneNumber);
            return (cleanA && (m1 === cleanA || m2 === cleanA || m3 === cleanA)) ||
                   (cleanPn && (m1 === cleanPn || m2 === cleanPn || m3 === cleanPn));
        });
        if (found) {
            if (!resolvedPhone) resolvedPhone = getCleanNumber(found.phoneNumber) || (found.id?.endsWith('@s.whatsapp.net') ? getCleanNumber(found.id) : '');
            if (!resolvedLid) resolvedLid = getCleanNumber(found.lid) || (found.id?.endsWith('@lid') ? getCleanNumber(found.id) : '');
        }
    }
    if (resolvedPhone && resolvedLid) {
        if (!localDB.lidMap) localDB.lidMap = {};
        localDB.lidMap[resolvedPhone] = resolvedLid;
        localDB.lidMap[resolvedLid] = resolvedPhone;
    }
    return {
        jid: resolvedPhone ? `${resolvedPhone}@s.whatsapp.net` : (pn || jid || ''),
        lid: resolvedLid ? `${resolvedLid}@lid` : (jid?.endsWith('@lid') ? jid : ''),
        displayNum: resolvedPhone || cleanPn || cleanA
    };
}

/**
 * 📝 حفظ سجل قبول/رفض طلبات الانضمام للجروب (أحدث 300 سجل / 7 أيام)
 */
function recordJoinRequestLog(localDB, groupId, entry) {
    if (!localDB.joinRequestLogs) localDB.joinRequestLogs = {};
    if (!Array.isArray(localDB.joinRequestLogs[groupId])) localDB.joinRequestLogs[groupId] = [];
    const now = Date.now();
    const retentionCutoff = now - 7 * 24 * 60 * 60 * 1000;
    localDB.joinRequestLogs[groupId] = localDB.joinRequestLogs[groupId]
        .filter(e => e && (e.timestamp || 0) >= retentionCutoff)
        .slice(-299);
    localDB.joinRequestLogs[groupId].push(entry);

    if (!localDB.lastJoinRequestAction) localDB.lastJoinRequestAction = {};
    localDB.lastJoinRequestAction[groupId] = entry;
    if (entry.type === 'approved') {
        if (!localDB.lastAcceptedRequest) localDB.lastAcceptedRequest = {};
        localDB.lastAcceptedRequest[groupId] = {
            ...entry,
            acceptedMembers: entry.members,
            acceptedAt: entry.timestamp,
            acceptedAtFormatted: entry.timeFormatted
        };
    }
    saveLocalDB(localDB);
}

function getCairoParts(ts = Date.now()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Africa/Cairo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).formatToParts(new Date(ts));
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    let h = parseInt(map.hour, 10);
    if (h === 24) h = 0;
    return {
        year: parseInt(map.year, 10),
        month: parseInt(map.month, 10),
        day: parseInt(map.day, 10),
        hour: h,
        minute: parseInt(map.minute, 10),
        second: parseInt(map.second, 10)
    };
}

function cairoWallClockToEpoch(year, month, day, hour, minute) {
    const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const cairoAtGuess = getCairoParts(utcGuess);
    const cairoGuessAsUtc = Date.UTC(cairoAtGuess.year, cairoAtGuess.month - 1, cairoAtGuess.day, cairoAtGuess.hour, cairoAtGuess.minute, 0, 0);
    const offsetMs = cairoGuessAsUtc - utcGuess;
    return utcGuess - offsetMs;
}

function formatCairoTime12h(ts) {
    const { hour, minute } = getCairoParts(ts);
    const isPm = hour >= 12;
    const h12 = (hour % 12) === 0 ? 12 : (hour % 12);
    const mStr = String(minute).padStart(2, '0');
    return `${h12}:${mStr} ${isPm ? 'مساءً (PM)' : 'صباحاً (AM)'}`;
}

function parseRelativeDurationMs(rawText) {
    const t = normalizeArabic(convertArabicNumbers(rawText || '')).replace(/\s+/g, ' ').trim();
    if (!t) return null;
    if (/نصف\s*ساع|نص\s*ساع/.test(t)) return { ms: 30 * 60 * 1000, label: 'نصف ساعة' };
    if (/ربع\s*ساع/.test(t)) return { ms: 15 * 60 * 1000, label: 'ربع ساعة' };
    if (/(?:تلت|ثلث)\s*ساع/.test(t)) return { ms: 20 * 60 * 1000, label: 'ثلث ساعة' };
    if (/ساعتين/.test(t)) return { ms: 2 * 3600 * 1000, label: 'ساعتين' };
    if (/دقيقتين/.test(t)) return { ms: 2 * 60 * 1000, label: 'دقيقتين' };
    if (/يومين/.test(t)) return { ms: 2 * 86400 * 1000, label: 'يومين' };

    const hrMatch = t.match(/(\d+)\s*(?:ساع[هة]|ساعات|س)(?=\s|$)/);
    if (hrMatch) {
        const n = Math.max(1, Math.min(168, parseInt(hrMatch[1], 10)));
        return { ms: n * 3600 * 1000, label: `${n} ساعة` };
    }
    const minMatch = t.match(/(\d+)\s*(?:دقيق[هة]|دقائق|دقايق|د)(?=\s|$)/);
    if (minMatch) {
        const n = Math.max(1, Math.min(10080, parseInt(minMatch[1], 10)));
        return { ms: n * 60 * 1000, label: `${n} دقيقة` };
    }
    const dayMatch = t.match(/(\d+)\s*(?:يوم|ايام)(?=\s|$)/);
    if (dayMatch) {
        const n = Math.max(1, Math.min(7, parseInt(dayMatch[1], 10)));
        return { ms: n * 86400 * 1000, label: `${n} يوم` };
    }
    if (/(?:^|\s)ساعه(?:\s|$)/.test(t)) return { ms: 3600 * 1000, label: 'ساعة' };
    if (/(?:^|\s)دقيقه(?:\s|$)/.test(t)) return { ms: 60 * 1000, label: 'دقيقة' };
    if (/(?:^|\s)يوم(?:\s|$)/.test(t)) return { ms: 86400 * 1000, label: 'يوم' };
    return null;
}

function parseMeridiemToken(txt) {
    const t = normalizeArabic(txt || '').replace(/[\u064B-\u065F]/g, '').toLowerCase();
    if (/(?:\bpm\b|(?:^|\s|\d)م(?:\s|$)|مساء|مسا|بليل|بالليل|عصر|العصر|مغرب|المغرب|عشاء|العشاء)/.test(t)) return 'pm';
    if (/(?:\bam\b|(?:^|\s|\d)ص(?:\s|$)|صباح|صبح|الصبح|فجر|الفجر|نهار|بالنهار)/.test(t)) return 'am';
    return null;
}

function parseClockToken(token) {
    const clean = normalizeArabic(convertArabicNumbers(token || '')).replace(/[\u064B-\u065F]/g, '').trim();
    const m = clean.match(/(\d{1,2})(?:[:.](\d{1,2}))?/);
    if (!m) return null;
    const hour = parseInt(m[1], 10);
    const min = m[2] ? parseInt(m[2], 10) : 0;
    if (hour < 0 || hour > 23 || min < 0 || min > 59) return null;
    let meridiem = parseMeridiemToken(clean);
    if (hour === 0 || hour >= 13) meridiem = '24h';
    return { hour, min, meridiem };
}

function applyMeridiemToHour(hour, meridiem) {
    if (meridiem === '24h') return hour;
    if (meridiem === 'pm') return hour === 12 ? 12 : (hour % 12) + 12;
    if (meridiem === 'am') return hour === 12 ? 0 : hour % 12;
    return hour;
}

function parseTimeRangeFromText(rawText) {
    const clean = normalizeArabic(convertArabicNumbers(rawText || '')).replace(/[\u064B-\u065F]/g, '').replace(/\s+/g, ' ').trim();
    const m = clean.match(/(?:^|\s)(?:من\s+)?(\d{1,2}(?:[:.]\d{1,2})?(?:\s*(?:am|pm|ص|م|صباحا|صباح|مساء|مسا|الصبح|بليل|بالليل))?)\s*(?:لي|لـ|ل|الى|الي|حتي|-)\s*(\d{1,2}(?:[:.]\d{1,2})?(?:\s*(?:am|pm|ص|م|صباحا|صباح|مساء|مسا|الصبح|بليل|بالليل))?)(?:\s|$)/i);
    if (!m) return null;
    const startTok = parseClockToken(m[1]);
    const endTok = parseClockToken(m[2]);
    if (!startTok || !endTok) return null;

    // إذا ذُكر صباحاً/مساءً في النهاية فقط (مثل: من 5 لي 7 pm) يُطبق على البداية أيضاً
    const finalStartMeridiem = startTok.meridiem || (endTok.meridiem !== '24h' ? endTok.meridiem : null);
    const finalEndMeridiem = endTok.meridiem || (startTok.meridiem !== '24h' ? startTok.meridiem : null);

    return {
        startHour: startTok.hour,
        startMin: startTok.min,
        startMeridiem: finalStartMeridiem,
        endHour: endTok.hour,
        endMin: endTok.min,
        endMeridiem: finalEndMeridiem
    };
}

function buildCairoRangeReport(logs, startHourRaw, startMin, startMer, endHourRaw, endMin, endMer) {
    const sH24 = applyMeridiemToHour(startHourRaw, startMer);
    const eH24 = applyMeridiemToHour(endHourRaw, endMer);
    const now = Date.now();
    const cNow = getCairoParts(now);

    let startEpoch = cairoWallClockToEpoch(cNow.year, cNow.month, cNow.day, sH24, startMin);
    let endEpoch = cairoWallClockToEpoch(cNow.year, cNow.month, cNow.day, eH24, endMin);
    if (endEpoch <= startEpoch) {
        endEpoch += 86400000;
    }
    if (startEpoch > now) {
        startEpoch -= 86400000;
        endEpoch -= 86400000;
    }

    const filtered = (Array.isArray(logs) ? logs : []).filter(e => (e.timestamp || 0) >= startEpoch && (e.timestamp || 0) <= endEpoch);
    const title = `سجل الركوستات من ${formatCairoTime12h(startEpoch)} إلى ${formatCairoTime12h(endEpoch)}`;
    return buildJoinRequestRangeMessage(filtered, title);
}

function buildJoinRequestRangeMessage(entries, headerTitle) {
    const mentions = [];
    if (!entries || entries.length === 0) {
        return {
            text: `📋 *${headerTitle}*\n\nلا توجد أي عمليات قبول أو رفض لطلبات الانضمام خلال هذه الفترة حتى الآن.`,
            mentions: []
        };
    }

    const approvedList = entries.filter(e => e.type !== 'rejected');
    const rejectedList = entries.filter(e => e.type === 'rejected');

    const shown = entries.slice(-25).reverse(); // الأحدث أولاً (بحد أقصى 25 سجل لعدم تجاوز طول الرسالة)
    const lines = [];
    for (const e of shown) {
        const icon = e.type === 'rejected' ? '❌ *رفض*' : '✅ *قبول*';
        const actorNum = e.authorDisplayNum || getCleanNumber(e.authorJid || e.authorLid) || 'غير معروف';
        if (e.authorJid) mentions.push(e.authorJid);
        if (e.authorLid && e.authorLid !== e.authorJid) mentions.push(e.authorLid);

        const mems = [];
        for (const m of (Array.isArray(e.members) ? e.members.slice(0, 5) : [])) {
            if (m?.num) mems.push(`@${m.num}`);
            if (m?.jid) mentions.push(m.jid);
            if (m?.lid && m.lid !== m.jid) mentions.push(m.lid);
        }
        const extraM = (Array.isArray(e.members) && e.members.length > 5) ? ` (+${e.members.length - 5})` : '';
        const timeStr = e.timestamp ? formatCairoTime12h(e.timestamp) : (e.timeFormatted || '');

        lines.push(
            `${icon} | ⏰ ${timeStr}\n` +
            `   🛡️ *المسؤول:* @${actorNum}${e.authorName ? ` (${e.authorName})` : ''}\n` +
            (mems.length > 0 ? `   👤 *العضو:* ${mems.join('، ')}${extraM}` : '')
        );
    }

    const extraEntriesNote = entries.length > 25 ? `\n📌 *(يتم عرض أحدث 25 عملية من أصل ${entries.length})*\n` : '';
    const text =
        `╭━━━〔 🕵️‍♂️ *${headerTitle}* 〕━━━╮\n\n` +
        `📊 *الملخص:* ✅ مقبول: [ ${approvedList.length} ]  |  ❌ مرفوض: [ ${rejectedList.length} ]\n\n` +
        lines.join('\n───────────────\n') +
        extraEntriesNote +
        `\n╰━━━━━━━━━━━━━━━━━━━━━━╯`;

    return { text, mentions: [...new Set(mentions.filter(Boolean))] };
}
let cronStarted = false;
let dynamicPrayers = {
    "04:52": "الفجر 🌌",
    "11:40": "الظهر ☀️",
    "14:39": "العصر 🌤️",
    "16:58": "المغرب 🌅",
    "18:19": "العشاء 🌃"
};


function normalizeArabic(text) {
    if (!text) return '';
    return text.trim().toLowerCase()
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي');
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

    const getCtx = (msg) => {
        if (!msg) return null;
        return msg.extendedTextMessage?.contextInfo ||
               msg.imageMessage?.contextInfo ||
               msg.videoMessage?.contextInfo ||
               msg.stickerMessage?.contextInfo ||
               msg.documentMessage?.contextInfo ||
               msg.audioMessage?.contextInfo ||
               msg.contactMessage?.contextInfo ||
               null;
    };

    if (checkCtx(getCtx(raw)) || checkCtx(getCtx(target))) return true;

    for (const key of Object.keys(target || {})) {
        if (target[key]?.contextInfo && checkCtx(target[key].contextInfo)) return true;
    }

    if (mek.key?.remoteJid === 'status@broadcast') return true;
    if (mek.broadcast && (raw?.protocolMessage?.type === 'STATUS_MENTION' || raw?.protocolMessage?.type === 25)) return true;

    return false;
}

function convertArabicNumbers(text) {
    if (!text) return '';
    const arabicNums = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
    return text.replace(/[٠-٩]/g, (w) => arabicNums.indexOf(w));
}

// 🗄️ ذاكرة التخزين المؤقت لبيانات الجروبات لسرعة الاستجابة ومنع الـ Rate-limit
const groupMetaCache = new Map();
const GROUP_META_CACHE_TTL = 300000; // 5 دقائق
const GROUP_META_CACHE_MAX = 40;

// ⏳ تأكيدات أمر الإضافة (.ضيفف) لحماية الأرقام من الحظر
const pendingAddConfirmations = new Map();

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

function cleanUserJid(jid) {
    if (!jid) return '';
    let clean = jid.split('@')[0].split(':')[0].trim();
    return clean + '@s.whatsapp.net';
}

function getCleanNumber(jid) {
    if (!jid) return '';
    return jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

/**
 * دالة مساعدة ذكية لاستخراج معرف JID الحقيقي للعضو بالجروب سواء كان LID أو رقم هاتف
 */
async function resolveGroupParticipantJid(conn, target, participants = []) {
    if (!target) return null;
    const targetClean = getCleanNumber(target);

    // 1. البحث الدقيق داخل قائمة أعضاء الجروب
    if (participants && Array.isArray(participants) && participants.length > 0) {
        const found = participants.find(p => {
            const pId = p.id;
            const pLid = p.lid;
            const pPhone = p.phoneNumber || p.phone_number;
            const cId = getCleanNumber(pId);
            const cLid = getCleanNumber(pLid);
            const cPhone = getCleanNumber(pPhone);

            return (pId && (pId === target || cId === targetClean)) ||
                   (pLid && (pLid === target || cLid === targetClean)) ||
                   (pPhone && (pPhone === target || cPhone === targetClean));
        });

        if (found) {
            // أ) إذا كان لديه رقم هاتف صريح
            if (found.phoneNumber) {
                const cleanPn = getCleanNumber(found.phoneNumber);
                if (cleanPn) return `${cleanPn}@s.whatsapp.net`;
            }
            // ب) إذا كان معرفه الأساسي رقم هاتف
            if (found.id && found.id.endsWith('@s.whatsapp.net')) {
                return found.id;
            }
            // ج) إذا كان معرفه الأساسي LID نحاول البحث عنه في Signal Repository
            if (found.id && found.id.endsWith('@lid')) {
                try {
                    if (conn?.signalRepository?.lidMapping?.getPNForLID) {
                        const pn = await conn.signalRepository.lidMapping.getPNForLID(found.id);
                        if (pn && typeof pn === 'string') {
                            const pnClean = getCleanNumber(pn);
                            if (pnClean && pnClean.length >= 10 && pnClean.length <= 13) {
                                return `${pnClean}@s.whatsapp.net`;
                            }
                        }
                    }
                } catch (_) {}
                return found.id;
            }
        }
    }

    // 2. فحص مخزن Baileys الرسمي للـ LID
    if (target.endsWith('@lid') || targetClean.length > 13) {
        try {
            if (conn?.signalRepository?.lidMapping?.getPNForLID) {
                const pn = await conn.signalRepository.lidMapping.getPNForLID(target.endsWith('@lid') ? target : `${targetClean}@lid`);
                if (pn && typeof pn === 'string') {
                    const pnClean = getCleanNumber(pn);
                    if (pnClean && pnClean.length >= 10 && pnClean.length <= 13) {
                        return `${pnClean}@s.whatsapp.net`;
                    }
                }
            }
        } catch (_) {}
    }

    // 3. إذا كان المعرف بالأساس رقم هاتف طبيعي (10 إلى 13 رقم)
    if (target.endsWith('@s.whatsapp.net')) return target;
    if (targetClean.length >= 10 && targetClean.length <= 13) {
        return `${targetClean}@s.whatsapp.net`;
    }

    // 4. كحل أخير إذا كان LID ولم نجد له رقماً، نعيد المعرف كما هو بالـ LID
    return target.endsWith('@lid') ? target : `${targetClean}@lid`;
}

/**
 * التحقق مما إذا كان المعرف أو الرقم مصرياً (+20 / 201...)
 */
export function isEgyptianNumber(numOrJid) {
    if (!numOrJid) return false;
    if (typeof numOrJid === 'object') {
        const candidates = [
            numOrJid.phone_number,
            numOrJid.phoneNumber,
            numOrJid.phone,
            numOrJid.user,
            numOrJid.id,
            numOrJid.jid
        ].filter(Boolean);
        for (const c of candidates) {
            if (isEgyptianNumber(c)) return true;
        }
        return false;
    }

    let clean = getCleanNumber(numOrJid);
    if (!clean) return false;

    // فحص أرقام الموبايل المصرية (تبدأ بـ 201 ومكونة من 11-12 رقماً)
    if (clean.startsWith('201') && (clean.length === 12 || clean.length === 11)) {
        return true;
    }
    // فحص الأرقام الأرضية أو كود مصر الدولي عامة
    if (clean.startsWith('20') && clean.length >= 10 && clean.length <= 13) {
        return true;
    }

    // فحص في خريطة الـ LID
    try {
        const localDB = loadLocalDB();
        const mapped = localDB?.lidMap?.[clean];
        if (mapped && mapped.startsWith('20')) {
            return true;
        }
    } catch (_) {}

    return false;
}

/**
 * فحص المتقدم لطلب الانضمام بالكامل مع كشف الـ LID عبر السوكيت وقاعدة البيانات
 */
export async function isEgyptianParticipant(req, currentConn) {
    if (!req) return false;
    if (isEgyptianNumber(req)) return true;

    const rawJid = req.jid || (typeof req === 'string' ? req : '');
    const cleanId = getCleanNumber(rawJid);

    // فحص خريطة الـ LID المخزنة محلياً
    try {
        const localDB = loadLocalDB();
        const mapped = localDB?.lidMap?.[cleanId];
        if (mapped && isEgyptianNumber(mapped)) return true;
    } catch (_) {}

    // فحص خريطة الـ LID في Baileys Signal Repository
    if (rawJid && (rawJid.includes('@lid') || cleanId.length > 13)) {
        try {
            if (currentConn?.signalRepository?.lidMapping?.getPNForLID) {
                const pn = await currentConn.signalRepository.lidMapping.getPNForLID(rawJid);
                if (pn && isEgyptianNumber(pn)) return true;
            }
        } catch (_) {}
    }

    return false;
}

function isUserInList(jid, list = []) {
    if (!jid || !Array.isArray(list)) return false;
    const cleanNum = getCleanNumber(jid);
    if (!cleanNum) return false;
    const localDB = loadLocalDB();
    const mapped = localDB.lidMap?.[cleanNum];
    return list.includes(jid) || list.some(item => {
        let cleanItem = getCleanNumber(item);
        return cleanItem === cleanNum || (mapped && cleanItem === mapped);
    });
}

function isUserBanned(jid, localDB, currentConn = null) {
    if (!jid) return false;
    const cleanNum = getCleanNumber(jid);
    if (!cleanNum) return false;
    const mapped = localDB?.lidMap?.[cleanNum];

    // إذا كان البوت فرعياً، نفحص قائمة المحظورين الخاصة بهذا البوت الفرعي
    if (currentConn?.isSubBot) {
        const subBanned = currentConn.subBotConfig?.bannedUsers || [];
        if (Array.isArray(subBanned) && subBanned.length > 0) {
            return isUserInList(jid, subBanned) || (mapped && isUserInList(mapped, subBanned));
        }
        return false;
    }

    // إذا كان البوت الأساسي، نفحص bannedUsers في قاعدة البيانات العامة
    if (!localDB || !localDB.bannedUsers) return false;
    return isUserInList(jid, localDB.bannedUsers) || (mapped && isUserInList(mapped, localDB.bannedUsers));
}

function containsBadWords(text) {
    if (!text) return false;

    // 1. تنظيف وتوحيد الأحرف العربية وإزالة التشكيل والتطويل
    const clean = text.toLowerCase()
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/[إأآا]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/[يىئ]/g, 'ي')
        .replace(/ؤ/g, 'و');

    // 2. فحص الأنماط المباشرة مع الفواصل أو النقاط أو المسافات البينية
    const badPatterns = [
        /(\b|\s|^)ك[\s\.\-_*]*س(\b|\s|$|م|ك|ها|هن|هم|[\s\.\-_*]*(امك|اختك|ابوك|دينك|اهلك|عرضك))/,
        /ش[\s\.\-_*]*ر[\s\.\-_*]*م[\s\.\-_*]*و[\s\.\-_*]*ط/,
        /ش[\s\.\-_*]*ر[\s\.\-_*]*م[\s\.\-_*]*ي[\s\.\-_*]*ط/,
        /م[\s\.\-_*]*ت[\s\.\-_*]*ن[\s\.\-_*]*ا[\s\.\-_*]*ك/,
        /م[\s\.\-_*]*ن[\s\.\-_*]*ي[\s\.\-_*]*و[\s\.\-_*]*ك/,
        /(\b|\s|^)[يبت]?ت?ن[\s\.\-_*]*ا[\s\.\-_*]*ك(\b|\s|$|ك|ه|هم|نا|وا)/,
        /(\b|\s|^)ع[\s\.\-_*]*ر[\s\.\-_*]*ص(\b|\s|$|ه|ات|ين)/,
        /(\b|\s|^)خ[\s\.\-_*]*و[\s\.\-_*]*ل(\b|\s|$|ه|ات|ين)/,
        /ق[\s\.\-_*]*ح[\s\.\-_*]*ب/,
        /د[\s\.\-_*]*ي[\s\.\-_*]*و[\s\.\-_*]*ث/,
        /(\b|\s|^)ل[\s\.\-_*]*ب[\s\.\-_*]*و[\s\.\-_*]*ه(\b|\s|$)/,
        /(\b|\s|^)ز[\s\.\-_*]*ب(\b|\s|$|ي|ك|ه|هم|هن)/,
        /ط[\s\.\-_*]*ي[\s\.\-_*]*ز/,
        /(\b|\s|^)[ايبت]?ن[\s\.\-_*]*ي[\s\.\-_*]*ك(\b|\s|$|ك|ه|هم|هن|وا|نا)/,
        /س[\s\.\-_*]*ك[\s\.\-_*]*س/,
        /ف[\s\.\-_*]*ش[\s\.\-_*]*خ/,
        /ي[\s\.\-_*]*ل[\s\.\-_*]*ع[\s\.\-_*]*ن[\s\.\-_*]*(د|ك|ا|ام|اب)/,
        /ا[\s\.\-_*]*ر[\s\.\-_*]*ك[\s\.\-_*]*ب[\s\.\-_*]*ك/,
        /ابن\s*(الاحبه|القحبه|المتناكه|الوسخه|الكلب|الزانيه|الشرموطه)/,
        /سكسي/, /بورن/
    ];

    if (badPatterns.some(pattern => pattern.test(clean))) return true;

    // 3. نظام منع التحايل الصارم (Anti-Evasion):
    // تجريد النص تماماً من كل المسافات والنقاط والفواصل والإيموجيات
    const lettersOnly = clean.replace(/[^a-zA-Z\u0621-\u064A]/g, '');
    const collapsed = lettersOnly.replace(/(.)\1+/g, (m, c) => c);

    // جذور محظورة حتى لو حاول المستخدم تقطيعها وتفريقها بنقاط أو مسافات
    const forbiddenStems = [
        'كسم', 'كسام', 'كسخت', 'كسابو', 'كسدين', 'كسامك', 'شرموط', 'شرميط', 'متناك', 'منيوك',
        'ديوث', 'قحبه', 'قحب', 'سكس', 'منيوكه', 'طيز', 'اركبك', 'يلعندين', 'يلعنك',
        'kosom', 'kosmk', 'sharmout', 'metnak', 'manyok', '3ars', 'fuck', 'bitch',
        'asshole', 'pussy', 'dick', 'porn'
    ];

    for (const stem of forbiddenStems) {
        if (lettersOnly.includes(stem) || collapsed.includes(stem)) return true;
    }

    // كلمات مفردة محظورة عند كتابتها متفرقة
    const singleEvasionWords = ['عرص', 'خول', 'لبوه', 'عنطز', 'شلق'];
    for (const w of singleEvasionWords) {
        if (lettersOnly === w || collapsed === w || lettersOnly.includes('يا' + w) || collapsed.includes('يا' + w)) return true;
        const spacedRegex = new RegExp(w.split('').join('[\\s\\.\\-_*]+'));
        if (spacedRegex.test(clean)) return true;
    }

    return false;
}

function isUserMuted(senderJid, fromGid, localDB, isBotAdmin = false) {
    if (!isBotAdmin) return false;
    if (!fromGid || !localDB?.mutedUsers?.[fromGid]) return false;
    const mutedList = localDB.mutedUsers[fromGid];
    if (!Array.isArray(mutedList) || mutedList.length === 0) return false;

    const senderClean = getCleanNumber(senderJid);
    if (!senderClean) return false;

    const mappedPhone = localDB.lidMap?.[senderClean] || '';

    for (let i = 0; i < mutedList.length; i++) {
        const u = mutedList[i];
        let targetU = u;
        if (u && typeof u === 'object') {
            targetU = u.user || u.id;
        }
        const cleanU = typeof targetU === 'string' ? (targetU.includes('@') ? getCleanNumber(targetU) : targetU) : String(targetU || '');
        if (cleanU === senderClean) return true;
        if (mappedPhone && cleanU === mappedPhone) return true;
        if (localDB.lidMap?.[cleanU] && localDB.lidMap[cleanU] === senderClean) return true;
        if (targetU === senderJid) return true;
    }
    return false;
}

export function extractTarget(mek, bodyText = '') {
    let msg = mek?.message;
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

    const ctx = msg?.extendedTextMessage?.contextInfo ||
                msg?.imageMessage?.contextInfo ||
                msg?.videoMessage?.contextInfo ||
                msg?.stickerMessage?.contextInfo ||
                msg?.documentMessage?.contextInfo ||
                msg?.audioMessage?.contextInfo ||
                msg?.contactMessage?.contextInfo ||
                mek?.message?.extendedTextMessage?.contextInfo ||
                null;

    // 1. Quoted participant (الرد على رسالة)
    const quoted = ctx?.participant || ctx?.quotedMessage?.participant;
    if (quoted) return quoted;

    // 2. Mentioned jids (المنشن)
    const mentioned = ctx?.mentionedJid;
    if (mentioned && Array.isArray(mentioned) && mentioned.length > 0) {
        return mentioned[0];
    }

    // 3. Extracted phone number or LID from text (يدعم الأرقام العربية والإنجليزية والمسافات)
    const converted = convertArabicNumbers(bodyText || '');
    const cleanNumbersInText = converted.match(/[0-9]{8,16}/g);
    if (cleanNumbersInText && cleanNumbersInText.length > 0) {
        let num = cleanNumbersInText[0];
        if (num.startsWith('01') && num.length === 11) {
            num = '2' + num;
        }
        return num.length > 14 ? `${num}@lid` : `${num}@s.whatsapp.net`;
    }

    // فحص إضافي للأرقام التي قد تحتوي على مسافات أو رموز
    const digitsOnly = converted.replace(/[^0-9]/g, '');
    if (digitsOnly.length >= 10 && digitsOnly.length <= 16) {
        let num = digitsOnly;
        if (num.startsWith('01') && num.length === 11) {
            num = '2' + num;
        }
        return num.length > 14 ? `${num}@lid` : `${num}@s.whatsapp.net`;
    }

    return null;
}

async function generateTTSBuffer(text, preferredVoice = 'ar-EG-ShakirNeural') {
    if (!text) return null;
    const cleanText = String(text).replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!cleanText) return null;

    // 1. الصوت الأساسي: صوت عصبي مصري طبيعي (شاكر للذكر / سلمى للأنثى) عبر nutq.online (مع إعادة محاولة واحدة سريعة)
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const res = await axios.post(
                'https://nutq.online/api/generate',
                {
                    text: cleanText,
                    voice: preferredVoice || 'ar-EG-ShakirNeural',
                    speed: 0,
                    pitch: 0
                },
                {
                    responseType: 'arraybuffer',
                    timeout: attempt === 1 ? 15000 : 18000,
                    maxContentLength: 5 * 1024 * 1024,
                    headers: {
                        'Content-Type': 'application/json',
                        'Accept': 'audio/mpeg, audio/*, */*',
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
                    }
                }
            );
            const ct = String(res.headers?.['content-type'] || '').toLowerCase();
            if (res.status >= 200 && res.status < 300 && res.data && (ct.includes('audio') || ct.includes('mpeg') || ct.includes('octet-stream'))) {
                const buf = Buffer.from(res.data);
                if (buf.length > 1000) {
                    return buf;
                }
            }
        } catch (e) {
            if (attempt === 2) {
                console.warn('⚠️ [TTS Egyptian Neural Error]:', e?.response?.status || e?.code || e?.message || e);
            } else {
                await delay(600);
            }
        }
    }

    // 2. بديل احتياطي فقط في حال تعذر الوصول لمحرك الصوت المصري
    const sentences = cleanText.match(/[^.!?،\n]+[.!?،\n]?/g) || [cleanText];
    const chunks = [];
    let current = '';
    for (const s of sentences) {
        if ((current + ' ' + s).trim().length <= 150) {
            current = (current + ' ' + s).trim();
        } else {
            if (current) chunks.push(current);
            current = s.trim();
        }
    }
    if (current) chunks.push(current);

    const buffers = [];
    for (const chunk of chunks) {
        if (!chunk.trim()) continue;
        try {
            const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk.trim())}&tl=ar&client=tw-ob`;
            const res = await fetch(url, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
                signal: AbortSignal.timeout(8000)
            });
            if (res.ok) {
                buffers.push(Buffer.from(await res.arrayBuffer()));
            }
        } catch (_) {}
    }
    return buffers.length > 0 ? Buffer.concat(buffers) : null;
}

function convertMp3ToOpus(mp3Buffer) {
    return new Promise((resolve) => {
        const randId = Math.random().toString(36).substring(2, 8);
        const tmpInput = path.join(os.tmpdir(), `tts_in_${Date.now()}_${randId}.mp3`);
        const tmpOutput = path.join(os.tmpdir(), `tts_out_${Date.now()}_${randId}.opus`);
        let settled = false;
        let killTimer = null;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            if (killTimer) clearTimeout(killTimer);
            try { if (fs.existsSync(tmpInput)) fs.unlinkSync(tmpInput); } catch (_) {}
            try { if (fs.existsSync(tmpOutput)) fs.unlinkSync(tmpOutput); } catch (_) {}
            resolve(res);
        };

        try {
            fs.writeFileSync(tmpInput, mp3Buffer);
            const ff = spawn(resolveFfmpegBinary() || 'ffmpeg', [
                '-y',
                '-threads', '1',
                '-i', tmpInput,
                '-vn',
                '-c:a', 'libopus',
                '-b:a', '32k',
                '-vbr', 'on',
                '-compression_level', '5',
                '-ar', '48000',
                '-ac', '1',
                '-f', 'ogg',
                tmpOutput
            ]);
            killTimer = setTimeout(() => {
                try { ff.kill('SIGKILL'); } catch (_) {}
                finish(null);
            }, 20000);

            ff.on('close', (code) => {
                if (code === 0 && fs.existsSync(tmpOutput)) {
                    try {
                        const outBuf = fs.readFileSync(tmpOutput);
                        if (outBuf && outBuf.length > 0) {
                            return finish(outBuf);
                        }
                    } catch (_) {}
                }
                finish(null);
            });

            ff.on('error', () => finish(null));
        } catch (e) {
            finish(null);
        }
    });
}


const songSearchCache = new Map();
const SONG_SEARCH_CACHE_MAX = 15;
const SONG_SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_QUEUED_SONGS = 3;
const MAX_SONG_STREAM_BYTES = 30 * 1024 * 1024;

function cleanupStaleSongTempFiles() {
    try {
        const tmpDir = os.tmpdir();
        const now = Date.now();
        for (const name of fs.readdirSync(tmpDir)) {
            if (!name.startsWith('shadow_song_')) continue;
            const fullPath = path.join(tmpDir, name);
            try {
                const st = fs.statSync(fullPath);
                if (now - st.mtimeMs > 5 * 60 * 1000) {
                    fs.unlinkSync(fullPath);
                }
            } catch (_) {}
        }
    } catch (_) {}
}

function enqueueSongDownload(taskFn) {
    global.__shadowSongPending = (global.__shadowSongPending || 0) + 1;
    const prev = global.__shadowSongQueue || Promise.resolve();
    const run = prev
        .catch(() => {})
        .then(() => taskFn())
        .finally(() => {
            global.__shadowSongPending = Math.max(0, (global.__shadowSongPending || 1) - 1);
            try { if (typeof global.gc === 'function') global.gc(); } catch (_) {}
        });
    global.__shadowSongQueue = run.catch(() => {});
    return run;
}

async function searchYouTubeSong(query) {
    if (!query) return null;
    const cacheKey = normalizeArabic(query).toLowerCase().replace(/\s+/g, ' ').trim();
    const cached = songSearchCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < SONG_SEARCH_CACHE_TTL_MS) {
        return cached.data;
    }

    const storeAndReturn = (data) => {
        if (data && data.videoId) {
            if (songSearchCache.size >= SONG_SEARCH_CACHE_MAX) {
                const oldest = songSearchCache.keys().next().value;
                if (oldest) songSearchCache.delete(oldest);
            }
            songSearchCache.set(cacheKey, { ts: Date.now(), data });
        }
        return data;
    };

    // 1. البحث الأخف والأسرع (ytdl-lite JSON ~650ms مع حد أقصى 4.5 ثواني)
    try {
        const results = await Promise.race([
            ytdlSearch(query, { limit: 2 }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('ytdlSearch timeout')), 4500))
        ]);
        const list = Array.isArray(results) ? results : (results?.videos || results?.results || []);
        const first = list.find(v => v?.videoId || v?.id);
        if (first) {
            const videoId = first.videoId || first.id;
            const durText = typeof first.duration === 'string'
                ? first.duration
                : (first.duration?.timestamp || 'غير محدد');
            const authorText = typeof first.author === 'string'
                ? first.author
                : (first.author?.name || first.channel || 'YouTube');
            return storeAndReturn({
                videoId,
                title: first.title || query,
                duration: durText,
                durationSec: Number(first.seconds || first.duration?.seconds || 0),
                channel: authorText,
                thumbnail: first.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
                url: `https://youtu.be/${videoId}`
            });
        }
    } catch (e) {
        console.error('ytdl-lite search error:', e?.message || e);
    }

    // 2. بديل: btch-downloader yts (JSON خفيف بمهلة 4.5 ثواني)
    try {
        const ytsRes = await Promise.race([
            btchDownloader.yts(query),
            new Promise((_, rej) => setTimeout(() => rej(new Error('btch yts timeout')), 4500))
        ]);
        const first = ytsRes?.result?.all?.find(v => v?.videoId);
        if (first?.videoId) {
            return storeAndReturn({
                videoId: first.videoId,
                title: first.title || query,
                duration: first.timestamp || 'غير محدد',
                durationSec: Number(first.seconds || 0),
                channel: first.author?.name || 'YouTube',
                thumbnail: first.thumbnail || `https://i.ytimg.com/vi/${first.videoId}/hqdefault.jpg`,
                url: `https://youtu.be/${first.videoId}`
            });
        }
    } catch (e) {
        console.error('btch yts fallback error:', e?.message || e);
    }

    // 3. بديل أخير: صفحة يوتيوب (إذا تعطل المصدران الخفيفان)
    try {
        const url = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(query);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);
        const res = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8'
            },
            signal: controller.signal
        });
        clearTimeout(timeout);
        const html = await res.text();
        const jsonMatch = html.match(/var ytInitialData = ({.*?});<\/script>/);
        if (jsonMatch) {
            const data = JSON.parse(jsonMatch[1]);
            const sections = data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
            for (const sec of sections) {
                const contents = sec?.itemSectionRenderer?.contents;
                if (!Array.isArray(contents)) continue;
                for (const item of contents) {
                    const v = item.videoRenderer || item.richItemRenderer?.content?.videoRenderer;
                    if (!v?.videoId) continue;
                    const videoId = v.videoId;
                    const title = v.title?.runs?.[0]?.text || query;
                    const duration = v.lengthText?.simpleText || 'غير محدد';
                    let durationSec = 0;
                    if (duration && duration !== 'غير محدد') {
                        const p = duration.split(':').map(Number);
                        if (p.length === 2) durationSec = p[0] * 60 + p[1];
                        else if (p.length === 3) durationSec = p[0] * 3600 + p[1] * 60 + p[2];
                    }
                    const channel = v.ownerText?.runs?.[0]?.text || 'YouTube';
                    const thumbnail = v.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
                    return storeAndReturn({ videoId, title, duration, durationSec, channel, thumbnail, url: 'https://youtu.be/' + videoId });
                }
            }
        }
    } catch (e) {
        console.error('YouTube search HTML fallback error:', e?.message || e);
    }

    return null;
}

export function pipeReadableToTempFile(readableStream, { ext = 'mp3', minBytes = 32 * 1024, maxBytes = MAX_SONG_STREAM_BYTES, idleTimeoutMs = 15000, abortCtrl = null, onCleanup = null } = {}) {
    if (!readableStream) return Promise.resolve(null);
    return new Promise((resolve) => {
        const randId = Math.random().toString(36).substring(2, 8);
        const tmpFile = path.join(os.tmpdir(), `shadow_song_${Date.now()}_${randId}.${ext}`);
        let settled = false;
        let hardTimer = null;
        let idleTimer = null;
        let writer = null;

        const cleanupAndResolve = (val) => {
            if (settled) return;
            settled = true;
            if (hardTimer) clearTimeout(hardTimer);
            if (idleTimer) clearTimeout(idleTimer);
            if (!val) {
                try { abortCtrl?.abort(); } catch (_) {}
                try { readableStream.destroy(); } catch (_) {}
                try { writer?.destroy(); } catch (_) {}
                try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) {}
            }
            try { onCleanup?.(); } catch (_) {}
            resolve(val);
        };

        const resetIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => cleanupAndResolve(null), idleTimeoutMs);
        };

        hardTimer = setTimeout(() => cleanupAndResolve(null), 180000);
        resetIdleTimer();

        try {
            writer = fs.createWriteStream(tmpFile);
            let totalBytes = 0;
            let checkedHeader = false;

            const abortStream = () => cleanupAndResolve(null);

            readableStream.on('data', (chunk) => {
                resetIdleTimer();
                totalBytes += chunk.length;
                if (!checkedHeader) {
                    checkedHeader = true;
                    const head = chunk.subarray(0, 200).toString('utf8').toLowerCase();
                    if (head.includes('<!doctype') || head.includes('<html')) {
                        abortStream();
                        return;
                    }
                }
                if (totalBytes > maxBytes) {
                    abortStream();
                }
            });

            readableStream.on('error', abortStream);
            writer.on('error', abortStream);
            writer.on('finish', () => {
                if (settled) return;
                if (totalBytes < minBytes) {
                    return cleanupAndResolve(null);
                }
                cleanupAndResolve({ filePath: tmpFile, size: totalBytes });
            });

            readableStream.pipe(writer);
        } catch (_) {
            cleanupAndResolve(null);
        }
    });
}

export async function streamUrlToTempFile(dlUrl, ext = 'mp3', minBytes = 32 * 1024, maxBytes = MAX_SONG_STREAM_BYTES, customHeaders = null) {
    if (!dlUrl) return null;
    const abortCtrl = new AbortController();
    try {
        let reqHeaders;
        if (customHeaders && typeof customHeaders === 'object') {
            reqHeaders = {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                ...customHeaders
            };
        } else {
            reqHeaders = {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
            };
            if (!String(dlUrl).includes('savenow.to')) {
                reqHeaders.Referer = 'https://y2down.cc/';
            }
        }
        if (String(dlUrl).includes('googlevideo.com') && !reqHeaders.Range && !reqHeaders.range) {
            reqHeaders.Range = 'bytes=0-';
        }
        const res = await axios.get(dlUrl, {
            responseType: 'stream',
            signal: abortCtrl.signal,
            timeout: 25000,
            maxRedirects: 8,
            headers: reqHeaders
        });
        const ct = String(res.headers?.['content-type'] || '').toLowerCase();
        if (ct.includes('text/html')) {
            try { res.data.destroy(); } catch (_) {}
            return null;
        }
        return await pipeReadableToTempFile(res.data, { ext, minBytes, maxBytes, abortCtrl });
    } catch (e) {
        try { abortCtrl.abort(); } catch (_) {}
        console.error('⚠️ [Song Stream Error]:', e?.message || e);
        return null;
    }
}

let _songYtdlClient = null;
let _visionOsCooldownUntil = 0;

export function isVisionOsBlocked() {
    return Date.now() < _visionOsCooldownUntil;
}

export function markVisionOsBlocked() {
    _visionOsCooldownUntil = Date.now() + (10 * 60 * 1000);
}

export async function getSongYtdlClient() {
    if (!_songYtdlClient) {
        const { Ytdl, Client } = await import('@distube/ytdl-core');
        // تقييد العملاء بـ VisionOS فقط لمنع تحميل player.js/meriyah الذي يرفع الرام إلى 427 MB
        _songYtdlClient = new Ytdl({ clients: [Client.VisionOS], timeoutMs: 9000 });
    }
    return _songYtdlClient;
}

async function fetchAudioViaYtdlCore(canonicalUrl, durationSec = 0) {
    if (Date.now() < _visionOsCooldownUntil) return null;
    const ytdl = await getSongYtdlClient();
    const abortCtrl = new AbortController();
    try {
        const audioStream = ytdl.download(canonicalUrl, {
            quality: durationSec > 210 ? 'lowestaudio' : 'highestaudio',
            filter: { hasAudio: true, hasVideo: false, container: 'mp4' },
            signal: abortCtrl.signal
        });
        const streamed = await pipeReadableToTempFile(audioStream, {
            ext: 'm4a',
            minBytes: 64 * 1024,
            abortCtrl
        });
        if (streamed) {
            return { ...streamed, mimetype: 'audio/mp4', ext: 'm4a', isFull: true };
        }
    } catch (e) {
        try { abortCtrl.abort(); } catch (_) {}
        const msg = String(e?.message || e);
        const code = String(e?.code || '');
        if (code === 'BOT_CHECK' || code === 'RATE_LIMITED' || msg.includes('Sign in') || msg.includes('403') || msg.includes('bot')) {
            _visionOsCooldownUntil = Date.now() + (10 * 60 * 1000);
        }
        console.error('⚠️ [Song VisionOS Error]:', msg);
    }
    return null;
}

const SC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
let _scClientIdCache = { value: null, ts: 0 };
let _soundCloudBlockedUntil = 0;
const SC_CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000;

async function getSoundCloudClientId(forceRefresh = false) {
    if (Date.now() < _soundCloudBlockedUntil) return null;
    if (!forceRefresh && _scClientIdCache.value && (Date.now() - _scClientIdCache.ts) < SC_CLIENT_ID_TTL_MS) {
        return _scClientIdCache.value;
    }
    try {
        const homeRes = await fetch('https://soundcloud.com', {
            headers: { 'User-Agent': SC_UA },
            signal: AbortSignal.timeout(4500)
        });
        if (!homeRes.ok) {
            if (homeRes.status === 403) _soundCloudBlockedUntil = Date.now() + (10 * 60 * 1000);
            return _scClientIdCache.value;
        }
        const html = await homeRes.text();
        const scripts = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)].map(m => m[0]).slice(-8);
        if (scripts.length > 0) {
            const foundId = await Promise.any(scripts.map(async (jsUrl) => {
                const jsRes = await fetch(jsUrl, { headers: { 'User-Agent': SC_UA }, signal: AbortSignal.timeout(5000) });
                if (!jsRes.ok) throw new Error('bad status');
                const js = await jsRes.text();
                const m = js.match(/client_id\s*[:=]\s*["']([A-Za-z0-9]{20,40})["']/);
                if (!m?.[1]) throw new Error('no id');
                return m[1];
            })).catch(() => null);
            if (foundId) {
                _scClientIdCache = { value: foundId, ts: Date.now() };
                return foundId;
            }
        }
    } catch (_) {}
    return _scClientIdCache.value;
}

function pickBestSoundCloudTrack(collection, query, targetDurationSec = 0) {
    if (!Array.isArray(collection) || collection.length === 0) return null;
    const words = normalizeArabic(query).toLowerCase().split(/\s+/).filter(w => w.length >= 2);
    let best = null;
    let bestScore = -Infinity;

    for (const track of collection) {
        if (!track || track.policy === 'SNIP') continue;
        const trans = track.media?.transcodings || [];
        const hasPlayable = trans.some(tr =>
            (tr.format?.protocol === 'progressive' && tr.format?.mime_type?.includes('mpeg')) ||
            (tr.format?.protocol === 'hls' && tr.format?.mime_type?.includes('audio/mp4'))
        );
        if (!hasPlayable) continue;

        const durSec = Math.round((track.duration || 0) / 1000);
        if (durSec < 45 && (!targetDurationSec || targetDurationSec >= 60)) continue;

        let score = 0;
        const hay = normalizeArabic(`${track.title || ''} ${track.user?.username || ''}`).toLowerCase();
        for (const w of words) {
            if (hay.includes(w)) score += 20;
        }
        if (targetDurationSec > 0 && durSec > 0) {
            const diff = Math.abs(durSec - targetDurationSec);
            if (diff <= 15) score += 35;
            else if (diff <= 45) score += 20;
            else score -= Math.min(40, Math.floor(diff / 15));
        }
        if (score > bestScore) {
            bestScore = score;
            best = track;
        }
    }
    return best;
}

async function streamHlsFmp4ToTempFile(m3u8Url) {
    const m3u8Res = await fetch(m3u8Url, {
        headers: { 'User-Agent': SC_UA },
        signal: AbortSignal.timeout(6000)
    });
    if (!m3u8Res.ok) return null;
    const m3u8 = await m3u8Res.text();
    if (m3u8.includes('#EXT-X-KEY')) return null;

    const mapMatch = m3u8.match(/#EXT-X-MAP:URI="([^"]+)"/);
    const segs = m3u8.split(/\r?\n/).filter(l => l && !l.startsWith('#'));
    const allUrls = [...(mapMatch?.[1] ? [mapMatch[1]] : []), ...segs];
    if (allUrls.length < 2) return null;

    const randId = Math.random().toString(36).substring(2, 8);
    const tmpFile = path.join(os.tmpdir(), `shadow_song_${Date.now()}_${randId}.m4a`);
    const writer = fs.createWriteStream(tmpFile);
    let totalBytes = 0;
    let ok = false;

    try {
        const BATCH = 8;
        for (let i = 0; i < allUrls.length; i += BATCH) {
            const batchUrls = allUrls.slice(i, i + BATCH);
            const bufs = await Promise.all(batchUrls.map(async (u) => {
                const segRes = await fetch(u, {
                    headers: { 'User-Agent': SC_UA },
                    signal: AbortSignal.timeout(4500)
                });
                if (!segRes.ok) throw new Error(`SC segment HTTP ${segRes.status}`);
                return Buffer.from(await segRes.arrayBuffer());
            }));
            for (const b of bufs) {
                totalBytes += b.length;
                if (totalBytes > MAX_SONG_STREAM_BYTES) {
                    throw new Error('SC stream exceeded max size');
                }
                if (!writer.write(b)) {
                    await new Promise((res, rej) => {
                        const onDrain = () => {
                            writer.off('error', onErr);
                            res();
                        };
                        const onErr = (err) => {
                            writer.off('drain', onDrain);
                            rej(err);
                        };
                        writer.once('drain', onDrain);
                        writer.once('error', onErr);
                    });
                }
            }
        }
        await new Promise((res, rej) => {
            writer.once('finish', res);
            writer.once('error', rej);
            writer.end();
        });
        if (totalBytes >= 64 * 1024) {
            ok = true;
            return { filePath: tmpFile, size: totalBytes, mimetype: 'audio/mp4', ext: 'm4a', isFull: true };
        }
    } catch (_) {
        try { writer.destroy(); } catch (_) {}
    } finally {
        if (!ok) {
            try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) {}
        }
    }
    return null;
}

async function fetchAudioViaSoundCloud(query, targetDurationSec = 0) {
    if (!query || Date.now() < _soundCloudBlockedUntil) return null;
    try {
        let clientId = await getSoundCloudClientId(false);
        if (!clientId) {
            console.error('⚠️ [Song SoundCloud Error]: failed to obtain client_id');
            return null;
        }

        let searchRes = await fetch(
            `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=6`,
            { headers: { 'User-Agent': SC_UA }, signal: AbortSignal.timeout(4500) }
        );
        if (searchRes.status === 401 || searchRes.status === 403) {
            clientId = await getSoundCloudClientId(true);
            if (!clientId) return null;
            searchRes = await fetch(
                `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=6`,
                { headers: { 'User-Agent': SC_UA }, signal: AbortSignal.timeout(4500) }
            );
        }
        if (!searchRes.ok) {
            if (searchRes.status === 403) _soundCloudBlockedUntil = Date.now() + (10 * 60 * 1000);
            console.error('⚠️ [Song SoundCloud Error]: search HTTP', searchRes.status);
            return null;
        }
        const searchJson = await searchRes.json();
        const track = pickBestSoundCloudTrack(searchJson?.collection, query, targetDurationSec);
        if (!track) return null;

        const trans = track.media?.transcodings || [];
        const progMp3 = trans.find(tr => tr.format?.protocol === 'progressive' && tr.format?.mime_type?.includes('mpeg'));
        const hlsAac = trans.find(tr => tr.format?.protocol === 'hls' && tr.format?.mime_type?.includes('audio/mp4'));
        const picked = progMp3 || hlsAac;
        if (!picked?.url) return null;

        const authParam = track.track_authorization ? `&track_authorization=${encodeURIComponent(track.track_authorization)}` : '';
        const resolveRes = await fetch(`${picked.url}?client_id=${clientId}${authParam}`, {
            headers: {
                'User-Agent': SC_UA,
                'Origin': 'https://soundcloud.com',
                'Referer': 'https://soundcloud.com/'
            },
            signal: AbortSignal.timeout(6000)
        });
        if (!resolveRes.ok) return null;
        const resolveJson = await resolveRes.json();
        if (!resolveJson?.url) return null;

        if (picked === progMp3) {
            const streamed = await streamUrlToTempFile(resolveJson.url, 'mp3', 64 * 1024);
            if (streamed) return { ...streamed, mimetype: 'audio/mpeg', ext: 'mp3', isFull: true };
        }
        return await streamHlsFmp4ToTempFile(resolveJson.url);
    } catch (e) {
        console.error('⚠️ [Song SoundCloud Error]:', e?.message || e);
        return null;
    }
}

let _resolvedFfmpegBinCache = undefined;
export function resolveFfmpegBinary() {
    if (_resolvedFfmpegBinCache !== undefined) return _resolvedFfmpegBinCache;
    try {
        const req = createRequire(import.meta.url);
        const installer = req('@ffmpeg-installer/ffmpeg');
        if (installer?.path && fs.existsSync(installer.path)) {
            try { fs.chmodSync(installer.path, 0o755); } catch (_) {}
            _resolvedFfmpegBinCache = installer.path;
            return _resolvedFfmpegBinCache;
        }
    } catch (_) {}
    try {
        const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 3000 });
        if (probe.status === 0) {
            _resolvedFfmpegBinCache = 'ffmpeg';
            return _resolvedFfmpegBinCache;
        }
    } catch (_) {}
    _resolvedFfmpegBinCache = null;
    return null;
}

export function convertMp4FileToMp3File(tmpInputPath) {
    return new Promise((resolve) => {
        if (!tmpInputPath || !fs.existsSync(tmpInputPath)) return resolve(null);
        const randId = Math.random().toString(36).substring(2, 8);
        const tmpOutput = path.join(os.tmpdir(), `shadow_song_${Date.now()}_${randId}.mp3`);
        const ffBin = resolveFfmpegBinary() || 'ffmpeg';
        let ffProc = null;
        let killTimer = null;
        const finish = (resObj) => {
            if (killTimer) clearTimeout(killTimer);
            try { if (fs.existsSync(tmpInputPath)) fs.unlinkSync(tmpInputPath); } catch (_) {}
            if (!resObj) {
                try { if (fs.existsSync(tmpOutput)) fs.unlinkSync(tmpOutput); } catch (_) {}
            }
            resolve(resObj);
        };
        try {
            ffProc = spawn(ffBin, [
                '-y',
                '-threads', '1',
                '-i', tmpInputPath,
                '-vn',
                '-c:a', 'libmp3lame',
                '-b:a', '96k',
                '-ac', '2',
                '-ar', '44100',
                tmpOutput
            ]);
            killTimer = setTimeout(() => {
                try { ffProc?.kill('SIGKILL'); } catch (_) {}
            }, 45000);

            ffProc.on('close', (code) => {
                if (code === 0 && fs.existsSync(tmpOutput)) {
                    try {
                        const st = fs.statSync(tmpOutput);
                        if (st.size > 32 * 1024) {
                            return finish({ filePath: tmpOutput, size: st.size });
                        }
                    } catch (_) {}
                }
                finish(null);
            });
            ffProc.on('error', () => finish(null));
        } catch (_) {
            finish(null);
        }
    });
}

let _savenowBlockedUntil = 0;

export async function fetchFullSongMp3File(youtubeUrl, songTitle, videoId = null, durationSec = 0, rawQuery = '') {
    cleanupStaleSongTempFiles();
    const canonicalUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : youtubeUrl;
    if (!canonicalUrl && !rawQuery && !songTitle) return null;

    // 1. المصدر الأسرع على اليوتيوب: VisionOS فقط (~70 MB RAM، بدون player.js أو meriyah)
    if (canonicalUrl) {
        try {
            const directYtdl = await fetchAudioViaYtdlCore(canonicalUrl, durationSec);
            if (directYtdl) return directYtdl;
        } catch (e) {
            console.error('⚠️ [Song VisionOS Error]:', e?.message || e);
        }
    }

    // 2. المصدر السريع المقاوم لحظر سيرفرات الاستضافة: SoundCloud AAC/MP3 مباشر بدون ffmpeg
    const scQuery = (rawQuery || songTitle || '').trim();
    if (scQuery) {
        const scRes = await fetchAudioViaSoundCloud(scQuery, durationSec);
        if (scRes) return scRes;
    }

    // 3. بديل ytdl-lite ytmp3 ('best') بالستريمنج للقرص بدون تكرار 403
    if (canonicalUrl && Date.now() >= _savenowBlockedUntil) {
        try {
            const res = await ytmp3(canonicalUrl, 'best', { timeout: 7000, maxWaitMs: 18000, retries: 0 });
            if (res && res.status && res.url) {
                const streamed = await streamUrlToTempFile(res.url, 'mp3', 64 * 1024);
                if (streamed) return { ...streamed, mimetype: 'audio/mpeg', ext: 'mp3', isFull: true };
            }
        } catch (e) {
            if (String(e?.message || '').includes('403')) _savenowBlockedUntil = Date.now() + (10 * 60 * 1000);
            console.error('⚠️ [Song ytmp3 Error]:', e?.message || e);
        }
    }

    // 4. بديل خفيف: btch-downloader youtube mp3 (بحد زمني 4.5 ثواني)
    let cachedBt = null;
    if (canonicalUrl) {
        try {
            cachedBt = await Promise.race([
                btchDownloader.youtube(canonicalUrl),
                new Promise((_, rej) => setTimeout(() => rej(new Error('btch timeout')), 4500))
            ]);
            if (cachedBt?.status && cachedBt.mp3) {
                const streamed = await streamUrlToTempFile(cachedBt.mp3, 'mp3', 64 * 1024);
                if (streamed) return { ...streamed, mimetype: 'audio/mpeg', ext: 'mp3', isFull: true };
            }
        } catch (_) {}
    }

    // 5. حل طوارئ فقط للأغاني القصيرة (<= 6 دقائق) وعند توفر ffmpeg والرام مريحة (< 185 MB)
    const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const hasFfmpegBin = Boolean(resolveFfmpegBinary());
    const canRunLightFfmpeg = canonicalUrl && hasFfmpegBin && rssMb < 185 && (global.__shadowSongPending || 0) <= 1 && (!durationSec || durationSec <= 360);
    if (canRunLightFfmpeg) {
        if (cachedBt?.status && cachedBt.mp4) {
            const mp4File = await streamUrlToTempFile(cachedBt.mp4, 'mp4', 64 * 1024);
            if (mp4File) {
                const mp3File = await convertMp4FileToMp3File(mp4File.filePath);
                if (mp3File) return { ...mp3File, mimetype: 'audio/mpeg', ext: 'mp3', isFull: true };
            }
        }
        if (Date.now() >= _savenowBlockedUntil) {
            try {
                const vRes = await ytmp4(canonicalUrl, '360', { timeout: 7000, maxWaitMs: 15000, retries: 0 });
                if (vRes && vRes.status && vRes.url) {
                    const mp4File = await streamUrlToTempFile(vRes.url, 'mp4', 64 * 1024);
                    if (mp4File) {
                        const mp3File = await convertMp4FileToMp3File(mp4File.filePath);
                        if (mp3File) return { ...mp3File, mimetype: 'audio/mpeg', ext: 'mp3', isFull: true };
                    }
                }
            } catch (e) {
                if (String(e?.message || '').includes('403')) _savenowBlockedUntil = Date.now() + (10 * 60 * 1000);
                console.error('⚠️ [Song ytmp4->mp3 fallback Error]:', e?.message || e);
            }
        }
    }

    return null;
}

export function extractMessageBody(mek) {
    if (!mek || !mek.message) return '';
    let msg = mek.message;
    while (msg.ephemeralMessage || msg.viewOnceMessage || msg.viewOnceMessageV2 || msg.documentWithCaptionMessage) {
        msg = msg.ephemeralMessage?.message ||
              msg.viewOnceMessage?.message ||
              msg.viewOnceMessageV2?.message ||
              msg.documentWithCaptionMessage?.message || msg;
    }
    return msg.conversation ||
           msg.extendedTextMessage?.text ||
           msg.imageMessage?.caption ||
           msg.videoMessage?.caption ||
           msg.buttonsResponseMessage?.selectedButtonId ||
           msg.listResponseMessage?.singleSelectReply?.selectedRowId ||
           msg.templateButtonReplyMessage?.selectedId ||
           msg.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson ||
           msg.text || '';
}

export function getCairoTimeParts() {
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Africa/Cairo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });
    const parts = formatter.formatToParts(new Date());
    const map = {};
    for (const p of parts) {
        map[p.type] = p.value;
    }
    let h = map.hour === '24' ? '00' : map.hour;
    const hours = String(h).padStart(2, '0');
    const minutes = String(map.minute).padStart(2, '0');
    const currentTimeStr = `${hours}:${minutes}`;
    const todayDateStr = `${map.year}-${map.month}-${map.day}`;
    return {
        hours,
        minutes,
        currentTimeStr,
        todayDateStr,
        hourNum: parseInt(hours, 10),
        minNum: parseInt(minutes, 10)
    };
}

async function fetchEgyptPrayerTimes() {
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000);
        const response = await fetch('https://api.aladhan.com/v1/timingsByCity?city=Cairo&country=Egypt&method=5', { signal: controller.signal });
        clearTimeout(timeoutId);
        const json = await response.json();
        if (json && json.code === 200 && json.data?.timings) {
            const timings = json.data.timings;
            const cleanTime = (timeStr) => timeStr.split(' ')[0].trim();

            dynamicPrayers = {
                [cleanTime(timings.Fajr)]: "الفجر 🌌",
                [cleanTime(timings.Dhuhr)]: "الظهر ☀️",
                [cleanTime(timings.Asr)]: "العصر 🌤️",
                [cleanTime(timings.Maghrib)]: "المغرب 🌅",
                [cleanTime(timings.Isha)]: "العشاء 🌃"
            };
            console.log("🕋 [Shadow Bot] تم تحديث مواعيد الصلاة بنجاح:", dynamicPrayers);
            return;
        }
    } catch (error) {
        // Fallback في حال تعذر الاتصال بـ API
    }
    dynamicPrayers = { 
        "04:52": "الفجر 🌌", 
        "11:40": "الظهر ☀️", 
        "14:39": "العصر 🌤️", 
        "16:58": "المغرب 🌅", 
        "18:19": "العشاء 🌃" 
    };
}

function getWelcomeMessage(userJid, groupName = '', groupDesc = '', botName = 'شادو', localDB = null) {
    if (!userJid) return '';
    const cleanNum = getCleanNumber(userJid);
    const mappedPhone = localDB?.lidMap?.[cleanNum] || '';
    const displayNum = mappedPhone || cleanNum || userJid.split('@')[0].split(':')[0];

    const gName = groupName && groupName.trim() ? groupName.trim() : 'الجروب';
    const gDesc = groupDesc && groupDesc.trim() ? groupDesc.trim() : 'لا يوجد وصف محدد للجروب حالياً.';

    return `✨ *أهلاً وسهلاً بك يا غالي نورتنا في الجروب!* 👋❤️\n\n` +
           `👤 *العضو الجديد:* @${displayNum}\n` +
           `🏷️ *اسم الجروب:* ${gName}\n\n` +
           `📝 *وصف الجروب:*\n${gDesc}\n\n` +
           `─── 𖤐 ──── 𖤐 ───\n` +
           `🤖 *معاك بوت (${botName}) المساعد والترفيهي:*\n` +
           `أنا هنا لمساعدتكم وتسلية الجروب! بقدم ألعاب تفاعلية (بكاسة، بازل، اكس او، احزر، رتب، كورة)، حماية الجروب من الروابط، تذكيرات الصلاة والأذكار، صانع الاستيكرات، وتحميل الميديا.\n\n` +
           `💡 *لعرض كافة الأوامر والبدء:* أرسل كلمة *(منيو)* أو *(أوامر)* في أي وقت!`;
}

function getLiveConnection() {
    if (global.conn && global.conn.user?.id && global.conn.ws?.isOpen !== false) {
        return global.conn;
    }
    if (activeRemindersConn && activeRemindersConn.user?.id && activeRemindersConn.ws?.isOpen !== false) {
        return activeRemindersConn;
    }
    return global.conn || activeRemindersConn || null;
}

// 🕌 فحص هل الأذان والأذكار معطلة لبوت محدد في جروب معين
export function isMuslimDisabledForBot(gid, botKey, localDB) {
    if (!gid || !localDB) return false;
    if (Array.isArray(localDB.disabledMuslimAllRoomsBots) && localDB.disabledMuslimAllRoomsBots.includes(botKey)) {
        if (Array.isArray(localDB.enabledMuslimOverrideBots?.[botKey]) && localDB.enabledMuslimOverrideBots[botKey].includes(gid)) {
            return false;
        }
        return true;
    }
    if (localDB.disabledMuslimBots && localDB.disabledMuslimBots[gid]) {
        if (localDB.disabledMuslimBots[gid].includes(botKey)) return true;
        return false;
    }
    // فحص التعطيل العام فقط إذا كان البوت هو البوت الأساسي
    if (botKey === 'main_bot' && Array.isArray(localDB.disabledMuslim)) {
        if (localDB.disabledMuslim.includes(gid)) return true;
    }
    return false;
}

// 👋 فحص هل الترحيبات معطلة لبوت محدد في جروب معين
export function isWelcomeDisabledForBot(gid, botKey, localDB) {
    if (!gid || !localDB) return false;
    if (Array.isArray(localDB.disabledWelcomeAllRoomsBots) && localDB.disabledWelcomeAllRoomsBots.includes(botKey)) {
        if (Array.isArray(localDB.enabledWelcomeOverrideBots?.[botKey]) && localDB.enabledWelcomeOverrideBots[botKey].includes(gid)) {
            return false;
        }
        return true;
    }
    if (localDB.disabledWelcomesBots && localDB.disabledWelcomesBots[gid]) {
        if (localDB.disabledWelcomesBots[gid].includes(botKey)) return true;
    }
    if ((!localDB.disabledWelcomesBots || !localDB.disabledWelcomesBots[gid]) && Array.isArray(localDB.disabledWelcomes)) {
        if (localDB.disabledWelcomes.includes(gid)) return true;
    }
    return false;
}

async function getParticipatingGroupIds(conn, localDB) {
    if (!conn) return [];
    const groupsSet = new Set();
    const botKey = conn.isSubBot 
        ? (cleanPhoneNumber(conn.subBotConfig?.phone || conn.user?.id) || 'sub') 
        : 'main_bot';

    // 1. تجميع المجموعات الخاصة بهذا السوكيت (الأساسي أو الفرعي)
    if (conn.isSubBot) {
        if (conn._knownGroupsCache && conn._knownGroupsCache instanceof Set) {
            for (const gid of conn._knownGroupsCache) {
                if (gid && gid.endsWith('@g.us') && !localDB.bannedGroups?.includes(gid) && !isMuslimDisabledForBot(gid, botKey, localDB)) {
                    groupsSet.add(gid);
                }
            }
        }
        if (conn.subBotConfig?.knownGroups && Array.isArray(conn.subBotConfig.knownGroups)) {
            for (const gid of conn.subBotConfig.knownGroups) {
                if (gid && gid.endsWith('@g.us') && !localDB.bannedGroups?.includes(gid) && !isMuslimDisabledForBot(gid, botKey, localDB)) {
                    groupsSet.add(gid);
                }
            }
        }
        try {
            const cleanBot = cleanPhoneNumber(conn.subBotConfig?.phone || conn.user?.id);
            if (cleanBot) {
                const reg = loadSubBotsRegistry();
                const subReg = reg[cleanBot];
                if (subReg?.knownGroups && Array.isArray(subReg.knownGroups)) {
                    for (const gid of subReg.knownGroups) {
                        if (gid && gid.endsWith('@g.us') && !localDB.bannedGroups?.includes(gid) && !isMuslimDisabledForBot(gid, botKey, localDB)) {
                            groupsSet.add(gid);
                        }
                    }
                }
            }
        } catch (_) {}
    } else {
        const dbSources = [
            localDB?.knownGroups,
            localDB?.warns ? Object.keys(localDB.warns) : [],
            localDB?.warnAdmins ? Object.keys(localDB.warnAdmins) : [],
            localDB?.timedGroupControls ? Object.keys(localDB.timedGroupControls) : [],
            localDB?.groupProtection ? Object.keys(localDB.groupProtection) : []
        ];

        for (const source of dbSources) {
            if (Array.isArray(source)) {
                for (const gid of source) {
                    if (gid && gid.endsWith('@g.us') && !localDB.bannedGroups?.includes(gid) && !isMuslimDisabledForBot(gid, botKey, localDB)) {
                        groupsSet.add(gid);
                    }
                }
            }
        }
    }

    // مزامنة المجموعات المكتشفة مع knownGroups فوراً للبوت الأساسي
    if (!conn.isSubBot && localDB) {
        let dbChanged = false;
        if (!localDB.knownGroups) localDB.knownGroups = [];
        for (const gid of groupsSet) {
            if (!localDB.knownGroups.includes(gid)) {
                localDB.knownGroups.push(gid);
                dbChanged = true;
            }
        }
        if (dbChanged) saveLocalDB(localDB);
    }

    // 2. جلب المجموعات الحية من السوكيت بمهلة سريعة 5 ثوانٍ
    try {
        if (typeof conn.groupFetchAllParticipating === 'function') {
            const groupsPromise = conn.groupFetchAllParticipating();
            const timeoutPromise = new Promise(resolve => setTimeout(() => resolve(null), 5000));
            const fetched = await Promise.race([groupsPromise, timeoutPromise]);
            if (fetched && typeof fetched === 'object') {
                for (const gid of Object.keys(fetched)) {
                    if (gid && gid.endsWith('@g.us') && !localDB.bannedGroups?.includes(gid) && !isMuslimDisabledForBot(gid, botKey, localDB)) {
                        groupsSet.add(gid);
                        if (!conn.isSubBot && localDB && !localDB.knownGroups.includes(gid)) {
                            localDB.knownGroups.push(gid);
                            saveLocalDB(localDB);
                        }
                    }
                }
            }
        }
    } catch (_) {}

    return Array.from(groupsSet);
}

async function sendRemindersWithDelay(conn, groupIds, messageToSend, localDB, sentGids = new Set()) {
    const botKey = conn?.isSubBot 
        ? (cleanPhoneNumber(conn.subBotConfig?.phone || conn.user?.id) || 'sub') 
        : 'main_bot';

    for (let gid of groupIds) {
        if (!gid || !gid.endsWith('@g.us') || localDB.bannedGroups?.includes(gid) || isMuslimDisabledForBot(gid, botKey, localDB)) continue;
        if (sentGids.has(gid)) continue;

        if (!conn || !conn.user?.id) break;

        try {
            // 👥 منشن خفي لجميع أعضاء الجروب مع فحص كاش سريع جداً (1.5 ثانية كحد أقصى) لعدم تأخير الأذان
            const cached = groupMetaCache.get(gid);
            let mentions = [];
            if (cached?.data?.participants && Array.isArray(cached.data.participants)) {
                mentions = cached.data.participants.map(p => p.id).filter(Boolean);
            } else {
                try {
                    const metaPromise = conn.groupMetadata(gid);
                    const fastTimeout = new Promise(resolve => setTimeout(() => resolve(null), 1500));
                    const meta = await Promise.race([metaPromise, fastTimeout]);
                    if (meta?.participants && Array.isArray(meta.participants)) {
                        groupMetaCache.set(gid, { data: meta, timestamp: Date.now() });
                        mentions = meta.participants.map(p => p.id).filter(Boolean);
                    }
                } catch (_) {}
            }

            const sentRes = await conn.sendMessage(gid, { 
                text: messageToSend,
                mentions
            }).catch(() => null);

            // لا نسجل الجروب إلا إذا تم الإرسال بنجاح فقط لمنع حرمان البوتات الأخرى من الإرسال
            if (sentRes) {
                sentGids.add(gid);
            }
        } catch (_) {}
        await delay(3000); // ⏱️ تأخير 3 ثوانٍ فقط بين كل جروب والتاني حسب طلب الحج شادو لسرعة وصول الأذان
    }
}

async function broadcastReminders(messageGeneratorOrText, localDB) {
    const sentGids = new Set();
    const mainConn = getLiveConnection();

    if (mainConn && mainConn.user?.id) {
        try {
            const mainGroups = await getParticipatingGroupIds(mainConn, localDB);
            const mainMsg = typeof messageGeneratorOrText === 'function' ? messageGeneratorOrText(mainConn) : messageGeneratorOrText;
            if (mainGroups.length > 0) {
                await sendRemindersWithDelay(mainConn, mainGroups, mainMsg, localDB, sentGids);
            }
        } catch (_) {}
    }

    // دعم بث الأذكار والصلوات في جروبات البوتات الفرعية النشطة أيضاً
    try {
        if (activeSubBots && activeSubBots.size > 0) {
            const now = Date.now();
            for (const [subPhone, subData] of activeSubBots.entries()) {
                const subSock = subData?.sock;
                if (!subSock || !subSock.user?.id || subSock.ws?.isOpen === false) continue;

                // 🛑 مهلة أمان بسيطة (30 ثانية) بعد اتصال البوت الفرعي لضمان اكتمال تحميل السوكيت
                const subStartTime = subData?.startTime || subSock.connectedAt || 0;
                if (subStartTime > 0 && (now - subStartTime) < 30 * 1000) {
                    continue; // تخطي البوت الفرعي في أول 30 ثانية فقط بعد الاتصال
                }

                subSock.isSubBot = true;
                if (!subSock.subBotConfig && subData.cfg) subSock.subBotConfig = subData.cfg;
                const subGroups = await getParticipatingGroupIds(subSock, localDB);
                const subMsg = typeof messageGeneratorOrText === 'function' ? messageGeneratorOrText(subSock) : messageGeneratorOrText;
                if (subGroups.length > 0) {
                    // مشاركة sentGids لمنع إرسال نفس التذكير مرتين لنفس الجروب إطلاقاً
                    await sendRemindersWithDelay(subSock, subGroups, subMsg, localDB, sentGids);
                }
            }
        }
    } catch (_) {}
}

let activeRemindersConn = null;
let isRemindingInProgress = false;
let lastExecutedMinute = '';

export async function startAutoReminders(currentConn) {
    if (currentConn && currentConn.user?.id) {
        activeRemindersConn = currentConn;
    }
    if (global.conn && global.conn.user?.id) {
        activeRemindersConn = global.conn;
    }
    if (cronStarted) return;
    cronStarted = true;

    // جلب مواعيد الصلاة فوراً في الخلفية
    fetchEgyptPrayerTimes().catch(() => {});

    setInterval(async () => {
        try {
            const mainConn = getLiveConnection();
            const hasMain = Boolean(mainConn && mainConn.user?.id);
            const hasSubs = Boolean(activeSubBots && activeSubBots.size > 0);
            if (!hasMain && !hasSubs) return;

            if (isRemindingInProgress) return;

            const { hours, minutes, currentTimeStr, todayDateStr, hourNum, minNum } = getCairoTimeParts();

            let localDB = loadLocalDB();

            // فحص اليوم الجديد لتجديد قائمة الصلوات والأذكار
            if (!localDB.sentRemindersLog || localDB.sentRemindersLog.date !== todayDateStr) {
                localDB.sentRemindersLog = { date: todayDateStr, list: [] };
                saveLocalDB(localDB);
                fetchEgyptPrayerTimes().catch(() => {});
            }

            // 1. أذكار ومواقيت الصلاة: فحص دقيق للصلوات بالدقائق
            const cTotalMin = hourNum * 60 + minNum;
            for (const [prayerTime, prayerName] of Object.entries(dynamicPrayers)) {
                const prayerLogKey = `prayer_${todayDateStr}_${prayerName}`;
                if (localDB.sentRemindersLog?.list?.includes(prayerLogKey)) continue;

                const [pHour, pMin] = prayerTime.split(':').map(v => parseInt(v, 10));
                const pTotalMin = pHour * 60 + pMin;
                const diffMin = cTotalMin - pTotalMin;

                // إرسال الأذان في موعده تماماً في دقيقة الأذان الفعلية فقط (0 إلى 2 دقيقة من وقته الفعلي)
                if (diffMin >= 0 && diffMin <= 2) {
                    isRemindingInProgress = true;
                    try {
                        let messageGenerator = (sock) => {
                            const bName = sock.subBotConfig?.botName || sock.botName || (sock.isSubBot ? 'بوت فرعي' : 'شادو');
                            return (
                                `╭━━━〔 🕌 *أذان ${prayerName}* 〕━━━╮\n` +
                                `الله أكبر، الله أكبر 🕋\n` +
                                `حان الآن موعد أذان ${prayerName} حسب توقيت مصر والقاهرة 🇪🇬\n\n` +
                                `«حَيَّ عَلَى الصَّلَاةِ، حَيَّ عَلَى الْفَلَاحِ» 🤍\n` +
                                `صلاتك حياتك يا غالي، لا تؤخرها.. اذكر الله وصَلِّ على النبي محمد ﷺ ❤️\n` +
                                `╰━━━━━━━━━━━━━━━━━━━━╯\n` +
                                `🤖 *${bName}*`
                            );
                        };
                        await broadcastReminders(messageGenerator, localDB);
                        if (!localDB.sentRemindersLog) localDB.sentRemindersLog = { date: todayDateStr, list: [] };
                        if (!localDB.sentRemindersLog.list.includes(prayerLogKey)) {
                            localDB.sentRemindersLog.list.push(prayerLogKey);
                        }
                        saveLocalDB(localDB);
                        console.log(`🕌 [Azan Broadcast] تم إرسال أذان ${prayerName} بنجاح إلى جميع المجموعات.`);
                    } catch (err) {
                        console.error(`❌ [Azan Error] خطأ في إرسال أذان ${prayerName}:`, err?.message || err);
                    } finally {
                        isRemindingInProgress = false;
                    }
                    break;
                }
            }

            // 2. تذكير الصلاة على النبي ﷺ التلقائي في جميع الجروبات كل 2 إلى 3 ساعات
            const now = Date.now();
            const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
            const lastSalawat = Number(localDB.lastSalawatBroadcastTime) || 0;

            // تحديد فترات التذكير بالصلاة على النبي (09:00، 12:00، 15:00، 18:00، 21:00، 00:00)
            const salawatSlotHour = Math.floor(hourNum / 3) * 3;
            const salawatLogKey = `salawat_${todayDateStr}_${salawatSlotHour}`;

            // إرسال التذكير فقط في أول 3 دقائق من الساعة المحددة لضمان عدم إرساله فور تشغيل أو ربط البوت
            const isSlotDue = (hourNum === salawatSlotHour && minNum <= 3 && !localDB.sentRemindersLog?.list?.includes(salawatLogKey));
            const hasEnoughTimePassed = (now - lastSalawat >= TWO_HOURS_MS);

            if (isSlotDue && hasEnoughTimePassed) {
                isRemindingInProgress = true;
                try {
                    const salawatMessages = [
                        `✨ *اللهم صلِّ وسلِّم وبارك على نبينا وحبيبنا محمد وعلى آله وصحبه أجمعين* ﷺ ❤️\n\nأكثروا من الصلاة والسلام على خير الأنام تُفرَج همومكم وتُغفَر ذنوبكم 🤲🤍`,
                        `🌸 *صلوا على الحبيب المصطفى* ﷺ 🌸\n\n«إنَّ أوْلى النَّاسِ بي يَومَ القيامةِ أَكْثَرُهُم عليَّ صَلاةً» 🌿\nاللهم صلِّ وسلم وبارك على محمد وآله وصحبه أجمعين ❤️`,
                        `🕊️ *تذكير بالصلاة على النبي محمد ﷺ* 🕊️\n\nاللهم صلّ على محمد وعلى آل محمد كما صليت على إبراهيم وعلى آل إبراهيم إنك حميد مجيد ✨\nلا تنس ذكر الله يا غالي 🤍`,
                        `🌟 *صلِّ على النبي وتبسم* ﷺ 🌟\n\n«من صلّى عليّ صلاة صلّى الله عليه بها عشراً» 🌿\nرطب لسانك وقلبك بالصلاة والسلام على رسول الله ﷺ 🤍`
                    ];
                    const randomSalawat = salawatMessages[Math.floor(Math.random() * salawatMessages.length)];
                    const salawatGenerator = (sock) => {
                        const bName = sock.subBotConfig?.botName || sock.botName || (sock.isSubBot ? 'بوت فرعي' : 'شادو');
                        return `${randomSalawat}\n\n🤖 *${bName}*`;
                    };
                    await broadcastReminders(salawatGenerator, localDB);
                    localDB.lastSalawatBroadcastTime = now;
                    if (!localDB.sentRemindersLog) localDB.sentRemindersLog = { date: todayDateStr, list: [] };
                    if (!localDB.sentRemindersLog.list.includes(salawatLogKey)) {
                        localDB.sentRemindersLog.list.push(salawatLogKey);
                    }
                    saveLocalDB(localDB);
                    console.log(`🌸 [Salawat Broadcast] تم إرسال تذكير الصلاة على النبي بنجاح إلى جميع المجموعات.`);
                } catch (err) {
                    console.error("❌ [Salawat Error] خطأ في إرسال الصلاة على النبي:", err?.message || err);
                } finally {
                    isRemindingInProgress = false;
                }
            }

            // 3. القفل والفتح المجدول للجروبات (Timed Group Controls)
            if (lastExecutedMinute !== currentTimeStr) {
                lastExecutedMinute = currentTimeStr;

                if (localDB.timedGroupControls && typeof localDB.timedGroupControls === 'object') {
                    for (const [gid, sched] of Object.entries(localDB.timedGroupControls)) {
                        if (!gid || !sched || localDB.bannedGroups?.includes(gid)) continue;

                        // تحديد السوكيت المتواجد بهذا الجروب
                        let targetSock = (mainConn && mainConn.user?.id) ? mainConn : null;
                        if (activeSubBots && activeSubBots.size > 0) {
                            for (const subData of activeSubBots.values()) {
                                const s = subData?.sock;
                                if (s?.user?.id && s.subBotConfig?.knownGroups?.includes(gid)) {
                                    targetSock = s;
                                    break;
                                }
                            }
                        }
                        if (!targetSock && activeSubBots && activeSubBots.size > 0) {
                            targetSock = activeSubBots.values().next().value?.sock || null;
                        }
                        if (!targetSock) continue;

                        // وقت القفل
                        if (sched.closeTime && sched.closeTime === currentTimeStr) {
                            try {
                                await targetSock.groupSettingUpdate(gid, 'announcement');
                                await targetSock.sendMessage(gid, {
                                    text: `🔒 *حان موعد قفل المجموعة التلقائي المجدول (${currentTimeStr})!* ⏱️\nتم قفل الشات الآن بواسطة شادو بوت للمشرفين فقط. تصبحون على خير 🌙✨`
                                }).catch(() => {});
                                console.log(`🔒 [Scheduled Lock] Closed group: ${gid} at ${currentTimeStr}`);
                            } catch (err) {
                                console.error(`Error closing group ${gid}:`, err?.message || err);
                            }
                        }

                        // وقت الفتح
                        if (sched.openTime && sched.openTime === currentTimeStr) {
                            try {
                                await targetSock.groupSettingUpdate(gid, 'not_announcement');
                                await targetSock.sendMessage(gid, {
                                    text: `🔓 *حان موعد فتح المجموعة التلقائي المجدول (${currentTimeStr})!* ⏱️\nتم فتح الشات الآن لجميع الأعضاء بواسطة شادو بوت. صباح الخير ويوم سعيد لكم جميعاً ☀️🎉`
                                }).catch(() => {});
                                console.log(`🔓 [Scheduled Open] Opened group: ${gid} at ${currentTimeStr}`);
                            } catch (err) {
                                console.error(`Error opening group ${gid}:`, err?.message || err);
                            }
                        }
                    }
                }
            }
        } catch (e) {
            console.error("Error in startAutoReminders loop:", e?.message || e);
            isRemindingInProgress = false;
        }
    }, 15000);
}

const datelsHandler = {
    joinRequestUpdate: async function (update, currentConn = null) {
        try {
            const { id, participant, participantPn, action, author, authorPn, authorUsername } = update || {};
            if (!id || !id.endsWith('@g.us')) return;
            if (!recentJoinRequesters.has(id)) recentJoinRequesters.set(id, new Map());
            const reqMap = recentJoinRequesters.get(id);
            const p1 = getCleanNumber(participant);
            const p2 = getCleanNumber(participantPn);

            if (action === 'created') {
                const now = Date.now();
                if (p1) reqMap.set(p1, now);
                if (p2) reqMap.set(p2, now);
                // تنظيف الطلبات الأقدم من 24 ساعة
                for (const [k, ts] of reqMap.entries()) {
                    if (now - ts > 86400000) reqMap.delete(k);
                }
            } else if (action === 'rejected' || action === 'revoked') {
                if (p1) reqMap.delete(p1);
                if (p2) reqMap.delete(p2);

                // تسجيل المسؤول اللي رفض الركوست عند action === 'rejected'
                if (action === 'rejected' && (author || authorPn)) {
                    const localDB = loadLocalDB();
                    let groupMeta = null;
                    try {
                        if (currentConn) groupMeta = await getCachedGroupMetadata(currentConn, id);
                    } catch (_) {}
                    const actor = resolveActorIdentity(author, authorPn, groupMeta, localDB);
                    const target = resolveActorIdentity(participant, participantPn, groupMeta, localDB);
                    recordJoinRequestLog(localDB, id, {
                        type: 'rejected',
                        authorJid: actor.jid,
                        authorLid: actor.lid,
                        authorDisplayNum: actor.displayNum,
                        authorName: authorUsername || '',
                        members: [{
                            jid: target.jid,
                            lid: target.lid,
                            num: target.displayNum
                        }],
                        timestamp: Date.now(),
                        timeFormatted: formatCairoTime12h(Date.now())
                    });
                }
            }
        } catch (_) {}
    },
    participantsUpdate: async function (update, currentConn) {
        const { id, participants, action, author, authorPn, authorUsername } = update;
        if (id && id.endsWith('@g.us')) {
            try {
                let localDB = loadLocalDB();
                if (!localDB.knownGroups) localDB.knownGroups = [];
                if (!localDB.knownGroups.includes(id)) {
                    localDB.knownGroups.push(id);
                    saveLocalDB(localDB);
                }
                if (currentConn?.subBotConfig) {
                    if (!currentConn.subBotConfig.knownGroups) currentConn.subBotConfig.knownGroups = [];
                    if (!currentConn.subBotConfig.knownGroups.includes(id)) {
                        currentConn.subBotConfig.knownGroups.push(id);
                    }
                }
            } catch (_) {}
        }
        if (action === 'demote' && id && id.endsWith('@g.us')) {
            try {
                const localDB = loadLocalDB();
                const watchedList = localDB.watchedAdmins?.[id];
                if (Array.isArray(watchedList) && watchedList.length > 0 && (author || authorPn)) {
                    const botKey = currentConn.isSubBot
                        ? (cleanPhoneNumber(currentConn.subBotConfig?.phone || currentConn.user?.id) || 'sub')
                        : 'main_bot';
                    const myBotNum = currentConn.user?.id?.split(':')[0]?.replace(/[^0-9]/g, '') || '';
                    const myBotLid = currentConn.user?.lid?.split(':')[0]?.replace(/[^0-9]/g, '') || '';

                    let groupMeta = null;
                    try { groupMeta = await currentConn.groupMetadata(id); } catch (_) {}

                    const actor = resolveActorIdentity(author, authorPn, groupMeta, localDB);
                    const actorTokens = new Set([
                        getCleanNumber(author),
                        getCleanNumber(authorPn),
                        getCleanNumber(actor?.jid),
                        getCleanNumber(actor?.lid),
                        actor?.displayNum
                    ].filter(Boolean));

                    // تجاهل لو الفاعل هو البوت نفسه أو الحج شادو الأصلي
                    const isSelfActor = (myBotNum && actorTokens.has(myBotNum)) || (myBotLid && actorTokens.has(myBotLid));
                    const isOwnerActor = actorTokens.has('201129249396') || actorTokens.has('194961618301016');

                    if (!isSelfActor && !isOwnerActor) {
                        const matchedWatch = watchedList.find(entry => {
                            if (!entry) return false;
                            const vals = typeof entry === 'object'
                                ? [entry.user, entry.phone, entry.lid, getCleanNumber(entry.jid)]
                                : [getCleanNumber(entry)];
                            return vals.some(v => v && actorTokens.has(v));
                        });

                        if (matchedWatch) {
                            // التأكد إنه نزل مشرف تاني مش نفسه
                            const victims = [];
                            for (const p of (participants || [])) {
                                const pJid = typeof p === 'string' ? p : (p.id || p.phoneNumber || '');
                                const pNum = getCleanNumber(typeof p === 'string' ? p : (p.phoneNumber || p.id || p.lid || ''));
                                if (pNum && !actorTokens.has(pNum)) {
                                    victims.push({
                                        num: pNum,
                                        jid: pJid || (pNum.length > 13 ? `${pNum}@lid` : `${pNum}@s.whatsapp.net`)
                                    });
                                }
                            }

                            if (victims.length > 0) {
                                const actorDisplay = actor?.displayNum || getCleanNumber(authorPn) || getCleanNumber(author);
                                const dedupKey = `${id}_${actorDisplay}_${botKey}`;
                                if (!recentWatchDemotes.has(dedupKey)) {
                                    recentWatchDemotes.add(dedupKey);
                                    setTimeout(() => recentWatchDemotes.delete(dedupKey), 6000);

                                    // تجهيز كل المرشحين لتنزيل المشرف المراقب فوراً
                                    const demoteCandidates = [];
                                    const pushCand = (j) => {
                                        if (j && typeof j === 'string' && !demoteCandidates.includes(j)) demoteCandidates.push(j);
                                    };
                                    if (groupMeta?.participants) {
                                        const foundP = groupMeta.participants.find(p => {
                                            const pId = getCleanNumber(p.id);
                                            const pLid = getCleanNumber(p.lid);
                                            const pPh = getCleanNumber(p.phoneNumber);
                                            return (pId && actorTokens.has(pId)) || (pLid && actorTokens.has(pLid)) || (pPh && actorTokens.has(pPh));
                                        });
                                        if (foundP?.id) pushCand(foundP.id);
                                        if (foundP?.lid) pushCand(foundP.lid);
                                        if (foundP?.phoneNumber) pushCand(foundP.phoneNumber);
                                    }
                                    if (typeof matchedWatch === 'object' && matchedWatch.jid) pushCand(matchedWatch.jid);
                                    pushCand(author);
                                    pushCand(authorPn);
                                    if (actor?.jid) pushCand(actor.jid);
                                    if (actor?.lid) pushCand(actor.lid);

                                    let demotedOk = false;
                                    for (const cand of demoteCandidates) {
                                        try {
                                            await currentConn.groupParticipantsUpdate(id, [cand], 'demote');
                                            demotedOk = true;
                                            break;
                                        } catch (_) {}
                                    }

                                    // إعادة رفع الأدمن الذي تم تنزيله تلقائياً فور تنزيل المشرف المراقب
                                    let restoredCount = 0;
                                    for (const v of victims) {
                                        const vCandidates = [];
                                        const pushV = (j) => {
                                            if (j && typeof j === 'string' && !vCandidates.includes(j)) vCandidates.push(j);
                                        };
                                        if (groupMeta?.participants) {
                                            const foundV = groupMeta.participants.find(p => {
                                                const pId = getCleanNumber(p.id);
                                                const pLid = getCleanNumber(p.lid);
                                                const pPh = getCleanNumber(p.phoneNumber);
                                                return (pId && pId === v.num) || (pLid && pLid === v.num) || (pPh && pPh === v.num);
                                            });
                                            if (foundV?.id) pushV(foundV.id);
                                            if (foundV?.lid) pushV(foundV.lid);
                                            if (foundV?.phoneNumber) pushV(foundV.phoneNumber);
                                        }
                                        pushV(v.jid);
                                        for (const vCand of vCandidates) {
                                            try {
                                                await currentConn.groupParticipantsUpdate(id, [vCand], 'promote');
                                                restoredCount++;
                                                break;
                                            } catch (_) {}
                                        }
                                    }

                                    const actorMentionJid = demoteCandidates[0] || (actorDisplay.length > 13 ? `${actorDisplay}@lid` : `${actorDisplay}@s.whatsapp.net`);
                                    const victimMentionsText = victims.map(v => `@${v.num}`).join(' ، ');
                                    const allMentions = Array.from(new Set([actorMentionJid, ...victims.map(v => v.jid)].filter(Boolean)));
                                    const restoredLine = restoredCount > 0
                                        ? `\n👑 *استعادة الإشراف:* تم إعادة رفع ${victimMentionsText} للأدمن تلقائياً!`
                                        : '';

                                    const alertText = demotedOk
                                        ? `🚨 *[نظام المراقبة التلقائي - راقب]* 🛡️\n━━━━━━━━━━━━━━━━━━━━\n⚠️ قام المشرف المراقب @${actorDisplay} بتنزيل الأدمن ${victimMentionsText} من الإشراف!\n📉 *الإجراء الفوري:* تم تنزيل @${actorDisplay} من الإشراف تلقائياً لحماية الجروب! 🔒${restoredLine}`
                                        : `🚨 *[تنبيه المراقبة - راقب]* 🛡️\n━━━━━━━━━━━━━━━━━━━━\n⚠️ قام المشرف المراقب @${actorDisplay} بتنزيل الأدمن ${victimMentionsText} من الإشراف!${restoredLine}\nℹ️ تعذر تنزيله تلقائياً (تأكد أن البوت مشرف وأن الشخص ليس منشئ الجروب).`;

                                    await currentConn.sendMessage(id, { text: alertText, mentions: allMentions }).catch(() => {});
                                }
                            }
                        }
                    }
                }
            } catch (watchErr) {
                console.error('⚠️ [Watch Admin Error]:', watchErr?.message || watchErr);
            }
        }
        if (action === 'add' && id.endsWith('@g.us')) {
            let localDB = loadLocalDB();
            const botKey = currentConn.isSubBot 
                ? (cleanPhoneNumber(currentConn.subBotConfig?.phone || currentConn.user?.id) || 'sub') 
                : 'main_bot';

            const myBotNum = currentConn.user?.id?.split(':')[0]?.replace(/[^0-9]/g, '') || '';
            const botName = currentConn.botName || (currentConn.subBotConfig?.botName) || 'شادو';

            // جلب معلومات الجروب (الاسم، الوصف، ووضع الموافقة على الطلبات)
            let groupName = '';
            let groupDesc = '';
            let groupMeta = null;
            try {
                groupMeta = await currentConn.groupMetadata(id);
                groupName = groupMeta?.subject || '';
                groupDesc = groupMeta?.desc?.toString() || '';
            } catch (_) {}

            // 📩 تسجيل آخر مسؤول قبل طلبات الانضمام (يعمل حتى لو الترحيب مقفول)
            try {
                if (author || authorPn) {
                    const cleanAuthor = getCleanNumber(author);
                    const cleanAuthorPn = getCleanNumber(authorPn);
                    const reqMap = recentJoinRequesters.get(id);
                    let wasJoinRequest = false;
                    let sameAsJoined = false;
                    const acceptedMembers = [];

                    for (const p of (participants || [])) {
                        const pJid = typeof p === 'string' ? p : (p.id || '');
                        const pPhone = typeof p === 'string' ? '' : (p.phoneNumber || '');
                        const pLid = typeof p === 'string' ? '' : (p.lid || '');
                        const c1 = getCleanNumber(pJid);
                        const c2 = getCleanNumber(pPhone);
                        const c3 = getCleanNumber(pLid);

                        if ((cleanAuthor && (cleanAuthor === c1 || cleanAuthor === c2 || cleanAuthor === c3)) ||
                            (cleanAuthorPn && (cleanAuthorPn === c1 || cleanAuthorPn === c2 || cleanAuthorPn === c3))) {
                            sameAsJoined = true;
                        }
                        if (reqMap && ((c1 && reqMap.has(c1)) || (c2 && reqMap.has(c2)) || (c3 && reqMap.has(c3)))) {
                            wasJoinRequest = true;
                            if (c1) reqMap.delete(c1);
                            if (c2) reqMap.delete(c2);
                            if (c3) reqMap.delete(c3);
                        }
                        acceptedMembers.push({
                            jid: pPhone || pJid || pLid,
                            lid: pLid || (pJid.endsWith('@lid') ? pJid : ''),
                            num: c2 || c1 || c3
                        });
                    }

                    if (!sameAsJoined && (wasJoinRequest || groupMeta?.joinApprovalMode)) {
                        const actor = resolveActorIdentity(author, authorPn, groupMeta, localDB);
                        const nowTs = Date.now();
                        recordJoinRequestLog(localDB, id, {
                            type: 'approved',
                            authorJid: actor.jid,
                            authorLid: actor.lid,
                            authorDisplayNum: actor.displayNum,
                            authorName: authorUsername || '',
                            members: acceptedMembers,
                            timestamp: nowTs,
                            timeFormatted: formatCairoTime12h(nowTs)
                        });
                    }
                }
            } catch (_) {}

            if (localDB.bannedGroups?.includes(id) || isWelcomeDisabledForBot(id, botKey, localDB)) return;

            for (let participant of participants) {
                let newUser = typeof participant === 'string' ? participant : (participant.id || '');
                if (!newUser) continue;

                const cleanUser = getCleanNumber(newUser);
                // لا يرحب البوت بنفسه إذا انضم للجروب
                if (cleanUser === myBotNum) continue;

                // مفتاح ترحيب خاص بكل بوت على حدة ليرحب كل بوت بهويته حتى لو تواجد مليون بوت في نفس الروم
                const welcomeKey = `${id}_${cleanUser}_${myBotNum}`;
                if (recentWelcomes.has(welcomeKey)) continue;

                recentWelcomes.add(welcomeKey);
                setTimeout(() => recentWelcomes.delete(welcomeKey), 15000);

                const botStagger = currentConn.isSubBot ? 1000 : 0;
                await delay(DELAYS.welcomeDelay + botStagger);
                let welcomeText = getWelcomeMessage(newUser, groupName, groupDesc, botName, localDB);

                const mappedPhone = localDB.lidMap?.[cleanUser];
                const mentions = [newUser];
                if (mappedPhone && `${mappedPhone}@s.whatsapp.net` !== newUser) {
                    mentions.push(`${mappedPhone}@s.whatsapp.net`);
                }

                await currentConn.sendMessage(id, { text: welcomeText, mentions }).catch(e => {
                    console.error("❌ خطأ أثناء إرسال رسالة الترحيب:", e?.message || e);
                });
            }
        }
        if (action === 'remove' && id.endsWith('@g.us')) {
            let localDB = loadLocalDB();
            const botKey = currentConn.isSubBot 
                ? (cleanPhoneNumber(currentConn.subBotConfig?.phone || currentConn.user?.id) || 'sub') 
                : 'main_bot';
            if (localDB.bannedGroups?.includes(id) || isWelcomeDisabledForBot(id, botKey, localDB)) return;

            const myBotNum = currentConn.user?.id?.split(':')[0]?.replace(/[^0-9]/g, '') || '';
            const botName = currentConn.botName || (currentConn.subBotConfig?.botName) || 'شادو';

            for (let participant of participants) {
                let userJid = typeof participant === 'string' ? participant : (participant.id || '');
                if (!userJid) continue;
                const cleanUser = getCleanNumber(userJid);
                if (cleanUser === myBotNum) continue;

                // مفتاح مغادرة خاص بكل بوت على حدة ليرسل كل بوت إشعار المغادرة بهويته حتى لو تواجد مليون بوت في نفس الروم
                const leaveKey = `leave_${id}_${cleanUser}_${myBotNum}`;
                if (recentWelcomes.has(leaveKey)) continue;
                recentWelcomes.add(leaveKey);
                setTimeout(() => recentWelcomes.delete(leaveKey), 15000);

                const mappedPhone = localDB.lidMap?.[cleanUser];
                const displayName = mappedPhone ? `@${mappedPhone}` : `@${cleanUser}`;
                const mentions = [userJid];
                if (mappedPhone && `${mappedPhone}@s.whatsapp.net` !== userJid) {
                    mentions.push(`${mappedPhone}@s.whatsapp.net`);
                }

                const botStagger = currentConn.isSubBot ? 1000 : 0;
                await delay(DELAYS.actionExecute + botStagger);

                const leaveText = `👋 *تم مغادرة المجموعة!*\n\nمع السلامة يا ${displayName}، نتمنى لك التوفيق دائماً! ✨\n\n🤖 *${botName}*`;
                await currentConn.sendMessage(id, { text: leaveText, mentions }).catch(() => {});
            }
        }
    },

    before: async function (mek, currentConn) {
        try {
            const from = mek.key?.remoteJid;
            if (!from) return false;

            if (from.endsWith('@g.us')) {
                try {
                    let localDB = loadLocalDB();
                    if (!localDB.knownGroups) localDB.knownGroups = [];
                    if (!localDB.knownGroups.includes(from)) {
                        localDB.knownGroups.push(from);
                        saveLocalDB(localDB);
                    }
                    if (currentConn?.subBotConfig) {
                        if (!currentConn.subBotConfig.knownGroups) currentConn.subBotConfig.knownGroups = [];
                        if (!currentConn.subBotConfig.knownGroups.includes(from)) {
                            currentConn.subBotConfig.knownGroups.push(from);
                            try {
                                const cleanBot = cleanPhoneNumber(currentConn.subBotConfig.phone || currentConn.user?.id);
                                if (cleanBot) {
                                    const reg = loadSubBotsRegistry();
                                    if (reg[cleanBot]) {
                                        reg[cleanBot].knownGroups = currentConn.subBotConfig.knownGroups;
                                        saveSubBotsRegistry(reg);
                                    }
                                }
                            } catch (_) {}
                        }
                    }
                } catch (_) {}
            }


            const isGroup = from.endsWith('@g.us');
            let sender = isGroup 
                ? (mek.key.participant || mek.participant || (mek.key?.fromMe ? currentConn.user?.id : '')) 
                : (mek.key?.fromMe ? (currentConn.user?.id || from) : from);
            if (!sender && mek.key?.fromMe) sender = currentConn.user?.id || '';
            if (!sender) return false;

            const cleanSenderNum = getCleanNumber(sender);

            // 👑 اسم ومعرفات البوت الحالية
            const botName = mek.botName || currentConn.botName || 'شادو';
            const botLower = (botName || 'شادو').toLowerCase().trim();
            const normalizedBotName = normalizeArabic(botLower);
            const myId = currentConn.user?.id || '';
            const myBotNum = myId.split(':')[0]?.replace(/[^0-9]/g, '');

            // 👑 التحقق من المطور الرئيسي والحجاج
            const ownerPhone = '201129249396';
            const ownerLid = '194961618301016';
            const ownerAltPhone = '';
            const ownerFullJid = `${ownerPhone}@s.whatsapp.net`;

            let localDB = loadLocalDB();

            // 👑 فحص صاحب البوت (سواء شادو الأصلي للبوت الرئيسي أو الحج صاحب البوت الفرعي)
            const isSubBot = Boolean(currentConn.isSubBot || currentConn.subBotConfig);
            const subCfg = currentConn.subBotConfig || {};
            const subAdminPhone = cleanPhoneNumber(subCfg.adminPhone) || subCfg.adminPhone || '';
            const subAdminLid = subCfg.adminLid ? String(subCfg.adminLid).replace(/[^0-9]/g, '') : '';
            const subAdminNumbers = Array.isArray(subCfg.adminNumbers) ? subCfg.adminNumbers : [];
            let mappedSender = localDB.lidMap?.[cleanSenderNum] || '';
            let senderCleanPhone = cleanPhoneNumber(cleanSenderNum);

            // استخراج وتوثيق معرفات بديلة من رسالة بايلز مباشرة
            if (!mappedSender && (sender.endsWith('@lid') || cleanSenderNum.length > 13)) {
                try {
                    if (currentConn?.signalRepository?.lidMapping?.getPNForLID) {
                        const pn = await currentConn.signalRepository.lidMapping.getPNForLID(sender);
                        if (pn) {
                            const p = cleanPhoneNumber(getCleanNumber(pn));
                            if (p && p.length >= 10 && p.length <= 13) {
                                mappedSender = p;
                                senderCleanPhone = p;
                                if (!localDB.lidMap) localDB.lidMap = {};
                                localDB.lidMap[cleanSenderNum] = p;
                                localDB.lidMap[p] = cleanSenderNum;
                                saveLocalDB(localDB);
                            }
                        }
                    }
                } catch (_) {}

                if (!mappedSender) {
                    const altJids = [
                        mek.key?.participantAlt,
                        (!isGroup ? mek.key?.remoteJidAlt : null)
                    ];
                    for (const alt of altJids) {
                        if (alt && typeof alt === 'string' && alt.endsWith('@s.whatsapp.net')) {
                            const p = cleanPhoneNumber(getCleanNumber(alt));
                            if (p && p.length >= 10 && p.length <= 13) {
                                mappedSender = p;
                                senderCleanPhone = p;
                                if (!localDB.lidMap) localDB.lidMap = {};
                                localDB.lidMap[cleanSenderNum] = p;
                                localDB.lidMap[p] = cleanSenderNum;
                                saveLocalDB(localDB);
                                break;
                            }
                        }
                    }
                }
            }

            const ownerPhoneList = ['201129249396', '01129249396', '194961618301016'];
            const isAbsoluteOwner = Boolean(
                cleanSenderNum && (
                    ownerPhoneList.includes(cleanSenderNum) ||
                    cleanSenderNum === ownerPhone ||
                    cleanSenderNum === ownerLid ||
                    (localDB.lidMap?.[cleanSenderNum] && ownerPhoneList.includes(localDB.lidMap[cleanSenderNum])) ||
                    (localDB.lidMap?.[cleanSenderNum] && (localDB.lidMap[cleanSenderNum] === ownerPhone || localDB.lidMap[cleanSenderNum] === ownerLid))
                ) ||
                (!isSubBot && ownerPhoneList.includes(myBotNum) && mek.key?.fromMe)
            );

            // 🤖 استخراج هويات البوتات الأخرى في النظام لمنع تداخل الأوامر في نفس الروم
            const thisBotIdentities = new Set([myBotNum]);
            if (currentConn.user?.id) thisBotIdentities.add(currentConn.user.id.split('@')[0].split(':')[0].replace(/[^0-9]/g, ''));
            if (currentConn.user?.lid) thisBotIdentities.add(currentConn.user.lid.split('@')[0].split(':')[0].replace(/[^0-9]/g, ''));
            if (currentConn.subBotConfig?.phone) thisBotIdentities.add(String(currentConn.subBotConfig.phone).replace(/[^0-9]/g, ''));

            let subBotsRegistry = {};
            try { subBotsRegistry = loadSubBotsRegistry(); } catch (_) {}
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

            // 0️⃣ إذا كانت الرسالة عبارة عن ريبلاي (اقتباس) لبوت آخر في النظام، يتجاهلها هذا البوت تماماً
            const quotedParticipant = mek.message?.extendedTextMessage?.contextInfo?.participant;
            if (quotedParticipant) {
                const cleanQuotedPart = quotedParticipant.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                if (cleanQuotedPart && allOtherBotNumbers.has(cleanQuotedPart) && !thisBotIdentities.has(cleanQuotedPart)) {
                    return false;
                }
            }

            const subAdminLocal = (subAdminPhone && subAdminPhone.startsWith('201') && subAdminPhone.length === 12) ? ('0' + subAdminPhone.slice(2)) : '';
            const subAdminJidClean = subCfg.adminJid ? getCleanNumber(subCfg.adminJid) : '';
            const subMainHajjList = Array.isArray(subCfg.subMainHajjUsers) ? subCfg.subMainHajjUsers : [];
            const subAssistantHajjList = Array.isArray(subCfg.subHajjUsers) ? subCfg.subHajjUsers : [];
            const matchesSubUserList = (list = []) => list.some(item => {
                const c = getCleanNumber(item);
                const cPn = cleanPhoneNumber(c);
                return (c && (c === cleanSenderNum || c === senderCleanPhone || (mappedSender && c === mappedSender))) ||
                       (cPn && (cPn === cleanSenderNum || cPn === senderCleanPhone || (mappedSender && cPn === mappedSender))) ||
                       item === sender;
            });

            // المالك الأصلي للبوت الفرعي (لا يشمل الحجاج المرفوعين، ولا يمكن تنزيله من أحد)
            const isSubBotOwner = isSubBot && (
                (subAdminPhone && (cleanSenderNum === subAdminPhone || senderCleanPhone === subAdminPhone)) ||
                (subAdminLocal && (cleanSenderNum === subAdminLocal || senderCleanPhone === subAdminLocal)) ||
                (subAdminLid && (cleanSenderNum === subAdminLid || sender.includes(subAdminLid))) ||
                (subAdminJidClean && (cleanSenderNum === subAdminJidClean || senderCleanPhone === subAdminJidClean)) ||
                (mappedSender && (mappedSender === subAdminPhone || mappedSender === subAdminLid || mappedSender === subAdminJidClean || cleanPhoneNumber(mappedSender) === subAdminPhone || mappedSender === subAdminLocal)) ||
                (subCfg.adminJid && (sender === subCfg.adminJid || cleanSenderNum === subAdminJidClean)) ||
                Boolean(mek.isSubBotMainOwner)
            );

            const isSubBotMainHajj = isSubBot && !isSubBotOwner && (matchesSubUserList(subMainHajjList) || Boolean(mek.isSubBotMainHajj));
            const isSubBotHajj = isSubBot && !isSubBotOwner && !isSubBotMainHajj && (matchesSubUserList(subAssistantHajjList) || Boolean(mek.isSubBotHajj));
            const isSubBotAdmin = isSubBotOwner || isSubBotMainHajj;

            let isMainHajj = false;
            let isAssistantHajj = false;
            let isHajj = false;
            if (isSubBot) {
                isMainHajj = isAbsoluteOwner || isSubBotOwner || isSubBotMainHajj;
                isAssistantHajj = !isMainHajj && isSubBotHajj;
                isHajj = isMainHajj || isAssistantHajj;
            } else {
                isMainHajj = isAbsoluteOwner || isUserInList(sender, localDB.mainHajjUsers);
                isAssistantHajj = !isMainHajj && isUserInList(sender, localDB.hajjUsers);
                isHajj = isMainHajj || isAssistantHajj;
            }
            const isBotOwner = isSubBot 
                ? (isAbsoluteOwner || isSubBotOwner || isSubBotMainHajj)
                : isAbsoluteOwner;

            // استخراج النص من الرسالة
            let body = extractMessageBody(mek);
            if (!body) return false;

            let textLower = body.toLowerCase().trim();
            let normalizedBody = normalizeArabic(textLower);
            // إزالة أي بادئة (. أو / أو # أو !) تلقائياً لضمان عمل كافة أوامر الإشراف والحج سواء بنقطة أو بدونها
            if (/^[./#!]/.test(normalizedBody)) {
                normalizedBody = normalizedBody.replace(/^[./#!]+/, '').trim();
            }

            // 🤖 [تحديد وفحص البوت المستهدف وعزل البوتات في الروم الواحد]
            // يدعم توجيه الأمر للبوت بوضع اسمه في أول الأمر (يا شادو اقفل ترحيبات) أو في آخر الأمر (اقفل ترحيبات شادو)
            const callName = currentConn.callName || currentConn.subBotConfig?.callName || '';
            const normalizedCallName = normalizeArabic((callName || '').toLowerCase().trim());
            const myNames = [normalizedBotName, normalizedCallName];
            if (!currentConn.isSubBot) myNames.push('شادو');
            const cleanMyNames = Array.from(new Set(myNames.filter(Boolean)));
            const otherNames = otherBotNames.concat(otherCallNames).filter(n => n && !cleanMyNames.includes(n));

            // 1. فحص هل الأمر موجه لبوت آخر في أول الرسالة أو في آخرها؟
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

            if (isTargetedToOther) {
                return false;
            }

            // 2. فحص هل الأمر موجه لهذا البوت تحديداً (في أول الرسالة أو في آخرها) وقص الاسم
            let matchedBotName = null;
            // فحص من البداية
            for (const my of cleanMyNames) {
                if (normalizedBody.startsWith(`يا ${my} `)) {
                    matchedBotName = { type: 'start', len: `يا ${my} `.length, rawPfx: `يا ${my} ` };
                    break;
                }
                if (normalizedBody.startsWith(`${my} `)) {
                    matchedBotName = { type: 'start', len: `${my} `.length, rawPfx: `${my} ` };
                    break;
                }
            }
            // فحص من النهاية (مثال: اقفل ترحيبات شادو / قفل الاذان يا شادو / قفل الروم شادو)
            // ملاحظة: استثناء الأوامر التي تأخذ نصوصاً ومدخلات بدون (يا) لمنع قص الاسم المطلوب
            if (!matchedBotName) {
                for (const my of cleanMyNames) {
                    if (normalizedBody.endsWith(' يا ' + my)) {
                        matchedBotName = { type: 'end', len: (' يا ' + my).length, name: my };
                        break;
                    }
                    if (!isContentTakingCmd && normalizedBody.endsWith(' ' + my)) {
                        matchedBotName = { type: 'end', len: (' ' + my).length, name: my };
                        break;
                    }
                }
            }

            if (matchedBotName) {
                if (matchedBotName.type === 'start') {
                    normalizedBody = normalizedBody.slice(matchedBotName.len).trim();
                    textLower = textLower.slice(matchedBotName.len).trim();
                    body = body.slice(matchedBotName.len).trim();
                } else if (matchedBotName.type === 'end') {
                    normalizedBody = normalizedBody.slice(0, -matchedBotName.len).trim();
                    textLower = textLower.slice(0, -matchedBotName.len).trim();
                    const endRegex = new RegExp(`\\s+(?:يا\\s+)?${matchedBotName.name}$`, 'i');
                    body = body.replace(endRegex, '').trim();
                }
            }

            // دالة التفاعل والمزامنة
            async function handleCommandTiming(emoji = '🕵️‍♂️') {
                await delay(DELAYS.commandReact);
                try {
                    await currentConn.sendMessage(from, { react: { text: emoji, key: mek.key } });
                } catch (e) {}
                await delay(DELAYS.textReply);
            }

            // فحص حظر المستخدم
            if (isUserBanned(sender, localDB, currentConn) && !isAbsoluteOwner) return true;

            // جلب معلومات الجروب والمشرفين
            let groupMetadata = isGroup ? await getCachedGroupMetadata(currentConn, from) : null;
            let participants = groupMetadata?.participants || [];

            // مزامنة وتعلم معرّفات الـ LID والأرقام تلقائياً
            if (participants && Array.isArray(participants) && participants.length > 0) {
                if (!localDB.lidMap) localDB.lidMap = {};
                let changed = false;
                for (const p of participants) {
                    let phone = '';
                    let lid = '';
                    if (p.id?.endsWith('@s.whatsapp.net')) phone = getCleanNumber(p.id);
                    else if (p.id?.endsWith('@lid')) lid = getCleanNumber(p.id);
                    if (p.lid?.endsWith('@lid')) lid = getCleanNumber(p.lid);
                    else if (p.lid?.endsWith('@s.whatsapp.net')) phone = getCleanNumber(p.lid);

                    if (phone && lid) {
                        if (localDB.lidMap[phone] !== lid || localDB.lidMap[lid] !== phone) {
                            localDB.lidMap[phone] = lid;
                            localDB.lidMap[lid] = phone;
                            changed = true;
                        }
                    }
                }
                if (changed) saveLocalDB(localDB);
            }

            const groupAdminsSet = new Set();
            for (const p of participants) {
                if (p.admin === 'admin' || p.admin === 'superadmin') {
                    const c1 = getCleanNumber(p.id);
                    const c2 = getCleanNumber(p.lid);
                    const c3 = getCleanNumber(p.phoneNumber || p.phone_number);
                    if (c1) groupAdminsSet.add(c1);
                    if (c2) groupAdminsSet.add(c2);
                    if (c3) groupAdminsSet.add(c3);
                }
            }
            const groupAdmins = Array.from(groupAdminsSet);

            const isBotAdmin = groupAdmins.includes(myBotNum) || 
                               (currentConn.user?.lid && groupAdmins.includes(getCleanNumber(currentConn.user.lid))) ||
                               (currentConn.subBotConfig?.phone && groupAdmins.includes(cleanPhoneNumber(currentConn.subBotConfig.phone)));

            let isSenderAdmin = Boolean(mek.isSenderAdmin) || 
                                (cleanSenderNum && groupAdminsSet.has(cleanSenderNum)) || 
                                (senderCleanPhone && groupAdminsSet.has(senderCleanPhone)) ||
                                (mappedSender && groupAdminsSet.has(mappedSender));
            const groupOwner = groupMetadata?.owner || groupMetadata?.subjectOwner || '';
            let creatorMember = participants.find(p => p.admin === 'superadmin');
            let groupCreatorRaw = groupOwner ? getCleanNumber(groupOwner) : (creatorMember ? getCleanNumber(creatorMember.id) : '');
            const isGroupCreator = Boolean(groupCreatorRaw && cleanSenderNum && cleanSenderNum === groupCreatorRaw);

            // أوامر الإشراف للمشرفين، مالك البوت، والحج الأساسي فقط (الحج الفرعي له أوامره المخصصة ولا يدخل صلاحيات إشراف الجروب إلا إن كان مشرفاً فعلياً)
            const isActualRoomAdminOrOwner = isAbsoluteOwner || isMainHajj || (isSubBot && isSubBotOwner) || isGroupCreator || isSenderAdmin;

            // فحص أدمن التنبيه المعين في هذا الجروب
            const groupWarnGivers = localDB.warnGivers?.[from] || {};
            const isWarnAdmin = isActualRoomAdminOrOwner || isBotOwner || Object.keys(groupWarnGivers).some(k => {
                let cleanK = getCleanNumber(k);
                return cleanK === cleanSenderNum || (localDB.lidMap?.[cleanSenderNum] && cleanK === localDB.lidMap[cleanSenderNum]);
            });

            // 🛡️ فحص تأكيد أمر الإضافة (.ضيفف)
            const confirmAddKey = `${from}_${cleanSenderNum}`;
            if (isGroup && pendingAddConfirmations.has(confirmAddKey)) {
                const conf = pendingAddConfirmations.get(confirmAddKey);
                const isAccept = /^(نعم|موافق|ايوه|أيوة|تمام|تاكيد|تأكيد|اضف|أضف|ضيف)$/i.test(normalizedBody);
                const isReject = /^(لا|الغاء|إلغاء|تراجع|رفض|ارفض)$/i.test(normalizedBody);

                if (isAccept || isReject) {
                    clearTimeout(conf.timer);
                    pendingAddConfirmations.delete(confirmAddKey);

                    if (isReject) {
                        await handleCommandTiming('🚫');
                        await currentConn.sendMessage(from, { text: '🚫 *تم إلغاء عملية الإضافة بنجاح!* حفاظاً على أمان الرقم.' }, { quoted: mek });
                        return true;
                    }

                    // إذا وافق: نقوم بتنفيذ الإضافة فوراً!
                    await handleCommandTiming('➕');
                    const targetJid = conf.targetJid;
                    const targetNum = conf.targetNum;
                    try {
                        const res = await currentConn.groupParticipantsUpdate(from, [targetJid], 'add');
                        const status = res?.[0]?.status;
                        if (status === '200' || status === 200) {
                            groupMetaCache.delete(from);
                            await currentConn.sendMessage(from, { text: `✅ *تم إضافة العضو بنجاح!* 🎉\nأهلاً بك يا @${targetNum} في المجموعة! ✨`, mentions: [targetJid] }, { quoted: mek });
                        } else if (status === '409' || status === 409) {
                            await currentConn.sendMessage(from, { text: `⚠️ العضو @${targetNum} موجود بالفعل داخل المجموعة!`, mentions: [targetJid] }, { quoted: mek });
                        } else {
                            throw new Error('privacy_or_failed');
                        }
                    } catch (err) {
                        try {
                            const inviteCode = await currentConn.groupInviteCode(from);
                            const inviteUrl = `https://chat.whatsapp.com/${inviteCode}`;
                            const groupMeta = await getCachedGroupMetadata(currentConn, from);
                            const groupSubject = groupMeta?.subject || 'المجموعة';

                            const pvMsg = `👋 *مرحباً بك!*\n\nقام أحد مشرفي مجموعة *[ ${groupSubject} ]* بطلب إضافتك، ولكن نظراً لإعدادات الخصوصية في حسابك، تعذرت الإضافة المباشرة.\n\n🔗 *رابط الانضمام للمجموعة:*\n${inviteUrl}\n\nنتشرف بوجودك معنا! ✨`;
                            await currentConn.sendMessage(targetJid, { text: pvMsg });

                            await currentConn.sendMessage(from, {
                                text: `⚠️ تعذر إضافة العضو @${targetNum} مباشرة بسبب إعدادات الخصوصية لديه.\n📩 *تم إرسال رابط دعوة الجروب له في الخاص بنجاح!* ✨`,
                                mentions: [targetJid]
                            }, { quoted: mek });
                        } catch (invErr) {
                            await currentConn.sendMessage(from, {
                                text: `❌ تعذر إضافة العضو @${targetNum} أو إرسال رابط الدعوة له. تأكد من صحة الرقم ومن إمكانية مراسلته!`,
                                mentions: [targetJid]
                            }, { quoted: mek });
                        }
                    }
                    return true;
                }
            }

            // 🔇 0️⃣ [حذف رسائل الأعضاء المكتومين بالجروب فوراً إذا كان هذا البوت مشرفاً]
            if (isGroup && isBotAdmin && isUserMuted(sender, from, localDB, isBotAdmin)) {
                currentConn.sendMessage(from, { delete: mek.key }).catch(() => {});
                return true;
            }

            // 🧹 تسجيل رسائل الكراش وجهات الاتصال والحالات في الجروب (خفيف جداً) لتمكين أمر (تنضيف الروم) من مسحها لاحقاً
            if (isGroup && mek?.key?.id && !mek.key.fromMe) {
                try {
                    let rawM = mek.message;
                    if (rawM?.ephemeralMessage) rawM = rawM.ephemeralMessage.message;
                    if (rawM?.viewOnceMessageV2) rawM = rawM.viewOnceMessageV2.message;
                    if (rawM?.viewOnceMessage) rawM = rawM.viewOnceMessage.message;
                    const isContactTrack = Boolean(rawM?.contactMessage || rawM?.contactsArrayMessage || (body && body.includes('BEGIN:VCARD')));
                    const isCrashTrack = Boolean((body && body.length > 4500) || /[\u200B-\u200D\uFEFF]{15,}/.test(body || '') || /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]{800,}/.test(body || ''));
                    const isStatusTrack = isStatusOrStatusMention(mek, rawM);
                    if (isContactTrack || isCrashTrack || isStatusTrack) {
                        recordGroupBadMsg(from, mek.key, isCrashTrack ? 'crash' : (isContactTrack ? 'contact' : 'status'));
                    }
                } catch (_) {}
            }

            // 🛡️ [حماية الجروب المفعلة لهذا البوت فقط: مسح جهات الاتصال + الحالات + مكافحة الكراش والفيروسات]
            const myGlobalBotKey = currentConn.isSubBot
                ? (cleanPhoneNumber(currentConn.subBotConfig?.phone || currentConn.user?.id) || 'sub')
                : 'main_bot';
            const botGroupProtKey = `${myGlobalBotKey}_${from}`;
            if (isGroup && localDB.groupProtection?.[botGroupProtKey] && !isActualRoomAdminOrOwner) {
                let mObj = mek.message;
                if (mObj?.ephemeralMessage) mObj = mObj.ephemeralMessage.message;
                if (mObj?.viewOnceMessageV2) mObj = mObj.viewOnceMessageV2.message;
                if (mObj?.viewOnceMessage) mObj = mObj.viewOnceMessage.message;

                // 1. مسح الحالات ومنشن الحالات فوراً
                if (isStatusOrStatusMention(mek, mObj)) {
                    try {
                        await currentConn.sendMessage(from, { delete: mek.key });
                        await currentConn.sendMessage(from, {
                            text: `⚠️ *درع الحماية نشط:* ممنوع مشاركة الحالات أو منشن الحالات في المجموعة! تم مسح الحالة من @${cleanSenderNum} بنجاح. 🛡️📵`,
                            mentions: [sender]
                        });
                    } catch (_) {}
                    return true;
                }

                // 2. مسح أي كارت جهة اتصال (Contact / vCard) فوراً لحماية خصوصية وأمان الجروب
                const isContactMsg = Boolean(mObj?.contactMessage || mObj?.contactsArrayMessage || (body && body.includes('BEGIN:VCARD')));
                if (isContactMsg) {
                    try {
                        await currentConn.sendMessage(from, { delete: mek.key });
                        await currentConn.sendMessage(from, {
                            text: `⚠️ *درع الحماية نشط:* ممنوع مشاركة جهات الاتصال في المجموعة! تم مسح كارت الاتصال من @${cleanSenderNum} بنجاح. 🛡️📵`,
                            mentions: [sender]
                        });
                    } catch (_) {}
                    return true;
                }

                // 3. مكافحة نصوص الكراش والفيروسات الضخمة لحماية الجروب من التبنيد
                const rawLen = (body || '').length;
                const hasCrash = rawLen > 7000 || /[\u200B-\u200D\uFEFF]{20,}/.test(body) || /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]{1000,}/.test(body);
                if (hasCrash) {
                    try {
                        await currentConn.sendMessage(from, { delete: mek.key });
                        await currentConn.groupParticipantsUpdate(from, [sender], 'remove');
                        await currentConn.sendMessage(from, {
                            text: `🚨 *تحذير أمني ضد التبنيد:* تم طرد @${cleanSenderNum} وحذف رسالته فوراً لإرساله نصوص فيروسات / كراش تهدد الجروب بالحظر! 🛡️`,
                            mentions: [sender]
                        });
                    } catch (_) {}
                    return true;
                }
            }

            // أوامر الإغلاق الكامل للسيرفر للمطور الأصلي فقط
            const shutdownCommands = ['قفل البوت', 'ايقاف البوت', 'طفي البوت', 'اطفاء البوت'];

            if (shutdownCommands.includes(normalizedBody)) {
                if (!isAbsoluteOwner) {
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص حصرياً للحج شادو الأصلي صاحب البوت! 👑🚫' }, { quoted: mek });
                    return true;
                }
                await handleCommandTiming('🛑');
                await currentConn.sendMessage(from, { text: '🛑 *بأمر من الحج شادو الأصلي.. جاري إيقاف البوت تماماً الآن! في رعاية الله.* 😴' }, { quoted: mek });
                setTimeout(() => process.exit(0), 2000);
                return true;
            }

            // 🕌 أوامر مواقيت الصلاة والأذان
            const isAdhanAudioCmd = /^(?:\.|\/|!)?(?:صوت\s*الاذان|صوت\s*الأذان|اذان\s*صوت|أذان\s*صوت|اسمع\s*الاذان|سماع\s*الاذان)$/i.test(normalizedBody);
            if (isAdhanAudioCmd) {
                await handleCommandTiming('🕌');
                try {
                    await currentConn.sendMessage(from, {
                        audio: { url: 'https://cdn.islamic.network/adhan/makkah.mp3' },
                        mimetype: 'audio/mp4',
                        ptt: true
                    }, { quoted: mek });
                } catch (_) {
                    await currentConn.sendMessage(from, { text: '🕌 «الله أكبر، الله أكبر.. أشهد أن لا إله إلا الله، وأشهد أن محمداً رسول الله» 🕋\n(حان الآن وقت الصلاة، تقبل الله منا ومنكم صالح الأعمال) ❤️' }, { quoted: mek });
                }
                return true;
            }

            // 📖 أمر القرآن الكريم (نص السورة كتابة + فويس تلاوة الشيخ المنشاوي)
            const isQuranCmd = /^(?:\.|\/|!)?(?:قران|قرآن|سورة|سوره)(?:\s|$)/i.test(normalizedBody);
            if (isQuranCmd) {
                const handled = await handleQuranCommand(normalizedBody, body, currentConn, from, mek, handleCommandTiming);
                if (handled) return true;
            }

            const isAdhanTimesCmd = /^(?:\.|\/|!)?(?:مواقيت\s*الصلاة|مواعيد\s*الصلاة|مواقيت\s*الصلاه|مواعيد\s*الصلاه|الاذان|الأذان|اذان|أذان|الصلوات)$/i.test(normalizedBody);
            if (isAdhanTimesCmd) {
                await handleCommandTiming('🕌');
                const { todayDateStr, currentTimeStr } = getCairoTimeParts();
                let prayerList = '';
                for (const [time, name] of Object.entries(dynamicPrayers)) {
                    prayerList += `• ${name}: *${time}*\n`;
                }
                const msg = 
                    `╭━━━〔 🕌 *مواقيت الصلاة في مصر* 〕━━━╮\n` +
                    `📅 التاريخ: ${todayDateStr}\n` +
                    `⏰ الوقت الحالي بمصر: ${currentTimeStr}\n\n` +
                    (prayerList || '• جاري تحديث المواعيد...\n') +
                    `\n📢 *تنبيه:* يقوم البوت بالتنبيه تلقائياً في جميع الرومات عند حلول موعد كل صلاة.\n` +
                    `🎧 *لسماع صوت الأذان:* اكتب (صوت الاذان)\n` +
                    `🤍 *صلاتك حياتك فلا تؤخرها.. صَلِّ على النبي ﷺ*` +
                    `\n╰━━━━━━━━━━━━━━━━━━━━╯`;
                await currentConn.sendMessage(from, { text: msg }, { quoted: mek });
                return true;
            }

            // 🌸 أمر الصلاة على النبي
            if (['صلي علي النبي', 'صلي على النبي', 'صلوا على النبي', 'الصلاة على النبي', 'الصلاه علي النبي'].includes(normalizedBody)) {
                await handleCommandTiming('🌸');
                const salawatList = [
                    `✨ *اللهم صلِّ وسلِّم وبارك على نبينا وحبيبنا محمد وعلى آله وصحبه أجمعين* ﷺ ❤️\n\nأكثروا من الصلاة والسلام على خير الأنام تُفرَج همومكم وتُغفَر ذنوبكم 🤲🤍`,
                    `🌸 *صلوا على الحبيب المصطفى* ﷺ 🌸\n\n«إنَّ أوْلى النَّاسِ بي يَومَ القيامةِ أَكْثَرُهُم عليَّ صَلاةً» 🌿\nاللهم صلِّ وسلم وبارك على محمد وآله وصحبه أجمعين ❤️`,
                    `🕊️ *اللهم صلّ على محمد وعلى آل محمد كما صليت على إبراهيم وعلى آل إبراهيم إنك حميد مجيد* ✨\nرطب لسانك وقلبك بذكر الحبيب ﷺ 🤍`
                ];
                const chosen = salawatList[Math.floor(Math.random() * salawatList.length)];
                await currentConn.sendMessage(from, { text: chosen }, { quoted: mek });
                return true;
            }

            // 🧪 أوامر تجربة الأذان والصلاة على النبي فوراً لجميع الجروبات
            const isTestAdhanCmd = /^(?:\.|\/|!)?(?:ارسل\s*الاذان|أرسل\s*الأذان|تست\s*الاذان|تجربة\s*الاذان|تجربه\s*الاذان|تذكير\s*الصلاة\s*الان|تذكير\s*الصلاه\s*الان)$/i.test(normalizedBody);
            if (isTestAdhanCmd) {
                if (!isHajj && !isBotOwner) {
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحجاج فقط لاختبار نظام الأذان والتذكيرات!' }, { quoted: mek });
                    return true;
                }
                await handleCommandTiming('🕌');
                const testAdhan = `🕌 *حان الآن موعد أذان العصر حسب توقيت مصر المحلي* 🕌\nصلاتك حياتك يا غالي، لا تؤخرها.. اذكر الله وصَلِّ على النبي محمد ﷺ ❤️`;
                await broadcastReminders(testAdhan, localDB);
                await currentConn.sendMessage(from, { text: '✅ تم إرسال تذكير الأذان الآن لجميع الرومات بنجاح وبسرعة فائقة! 🚀' }, { quoted: mek });
                return true;
            }

            if (['ارسل الصلاة على النبي', 'ارسل الصلاه علي النبي', 'تذكير الصلاة على النبي الان'].includes(normalizedBody)) {
                if (!isHajj && !isBotOwner) {
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحجاج فقط!' }, { quoted: mek });
                    return true;
                }
                await handleCommandTiming('🌸');
                const testSalawat = `✨ *اللهم صلِّ وسلِّم وبارك على نبينا وحبيبنا محمد وعلى آله وصحبه أجمعين* ﷺ ❤️\n\nأكثروا من الصلاة والسلام على خير الأنام تُفرَج همومكم وتُغفَر ذنوبكم 🤲🤍`;
                await broadcastReminders(testSalawat, localDB);
                await currentConn.sendMessage(from, { text: '✅ تم إرسال تذكير الصلاة على النبي الآن لجميع الرومات بنجاح! 🌸' }, { quoted: mek });
                return true;
            }

            const waGroupRegex = /(?:https?:\/\/)?chat\.whatsapp\.com\/([a-zA-Z0-9]{20,26})/i;

            // تحديد جهة إرسال طلب الموافقة على الدخول (مالك البوت الفرعي للبوت الفرعي، أو الحج شادو للبوت الرئيسي)
            let approvalTargetJid = ownerFullJid;
            if (isSubBot && subAdminPhone) {
                approvalTargetJid = `${subAdminPhone}@s.whatsapp.net`;
            } else if (isSubBot && subCfg.adminJid) {
                approvalTargetJid = subCfg.adminJid;
            } else if (isSubBot && subAdminLid) {
                approvalTargetJid = `${subAdminLid}@lid`;
            }

            // =========================================================================
            // 📥 1️⃣ [أمر ادخل جروب / انضمام للحج الأساسي حصرياً]
            // =========================================================================
            const isJoinGroupExplicit = /^(?:ادخل\s+جروب|ادخل\s+الجروب|ادخل\s+روم|ادخل\s+الروم|انضم\s+جروب|انضم\s+لجروب|انضم\s+لروم)(?:\s+.*)?$/i.test(normalizedBody);
            const isJoinWithLink = (/^(?:ادخل|انضم|انضمام)(?:\s+.*)$/i.test(normalizedBody) && body.match(waGroupRegex));
            const isJoinCommand = isJoinGroupExplicit || isJoinWithLink;

            if (isJoinCommand) {
                if (!isBotOwner) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                    return true;
                }

                let codeMatch = body.match(waGroupRegex);
                if (codeMatch && codeMatch[1]) {

                    let inviteCode = codeMatch[1];
                    await handleCommandTiming('🚀');
                    try {
                        let res = await currentConn.groupAcceptInvite(inviteCode);
                        await currentConn.sendMessage(from, { text: `✅ *أبشر يا حج.. تم دخول الجروب بنجاح وبأمان كامل!* 🎉\n📌 ID الجروب: ${res}` }, { quoted: mek });
                    } catch (e) {
                        try {
                            await currentConn.groupRequestJoinCode(inviteCode);
                            await currentConn.sendMessage(from, { text: `📩 *الجروب يتطلب موافقة الأدمن!* \nتم إرسال طلب انضمام بنجاح وفي انتظار القبول.` }, { quoted: mek });
                        } catch (err) {
                            await currentConn.sendMessage(from, { text: `❌ تعذر الانضمام للجروب: ${err.message || 'تأكد من صلاحية الرابط'}` }, { quoted: mek });
                        }
                    }
                    return true;
                } else if (!isGroup && isBotOwner) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: '❌ يرجى إرسال الأمر متبوعاً برابط الجروب، مثال:\n(ادخل جروب https://chat.whatsapp.com/...)' }, { quoted: mek });
                    return true;
                }
            }

            // إرسال رابط فقط في الشات الخاص بدون كلمة أمر
            if (!isGroup && waGroupRegex.test(body)) {
                let matched = body.match(waGroupRegex);
                let inviteCode = matched[1];
                let fullLink = `https://chat.whatsapp.com/${inviteCode}`;

                await handleCommandTiming('⏳');

                if (isBotOwner) {
                    try {
                        let res = await currentConn.groupAcceptInvite(inviteCode);
                        await currentConn.sendMessage(from, { text: `✅ *أبشر يا حج.. تم دخول الجروب بنجاح!* 🎉\n📌 ID الجروب: ${res}` }, { quoted: mek });
                    } catch (e) {
                        try {
                            await currentConn.groupRequestJoinCode(inviteCode);
                            await currentConn.sendMessage(from, { text: `📩 *الجروب يتطلب موافقة الأدمن!* \nتم إرسال طلب انضمام وفي انتظار القبول.` }, { quoted: mek });
                        } catch (err) {
                            await currentConn.sendMessage(from, { text: `❌ تعذر الانضمام للجروب!` }, { quoted: mek });
                        }
                    }
                } else {
                    const ownerNameDisplay = (isSubBot && subAdminPhone) ? `الحج المالك (+${subAdminPhone})` : 'الحج شادو';
                    await currentConn.sendMessage(from, { text: `⏳ *لحظة يا غالي..* \nأستأذن *${ownerNameDisplay}* 👑 الأول أدخل ولا لأ!` }, { quoted: mek });
                    pendingGroupRequests[cleanSenderNum] = { sender: sender, link: fullLink, subBotPhone: currentConn.subBotPhone };

                    let textToOwner = `📩 *طلب انضمام لجروب جديد وصل لبوتك (${botName})!* 🤖\n\n` +
                                     `👤 *من العضو:* @${cleanSenderNum}\n` +
                                     `🔗 *رابط الجروب:* ${fullLink}\n\n` +
                                     `👇 *للموافقة أرسل:* \n` +
                                     `ادخل ${fullLink}\n\n` +
                                     `👇 *للرفض أرسل:* \n` +
                                     `رفض ${cleanSenderNum}`;

                    await currentConn.sendMessage(approvalTargetJid, { text: textToOwner, mentions: [sender] }).catch(() => {});
                }
                return true;
            }

            // أمر رفض طلب الانضمام لمالك البوت
            if (normalizedBody.startsWith('رفض ') || normalizedBody.startsWith('ارفض ')) {
                if (isBotOwner) {
                    const targetUser = body.replace(/^(رفض|ارفض)\s*/i, '').replace(/[^0-9]/g, '');
                    if (targetUser && pendingGroupRequests[targetUser]) {
                        const req = pendingGroupRequests[targetUser];
                        delete pendingGroupRequests[targetUser];
                        await handleCommandTiming('🚫');
                        await currentConn.sendMessage(from, { text: `🚫 تم رفض طلب الانضمام للرقم (+${targetUser}) بنجاح.` }, { quoted: mek });
                        if (req.sender) {
                            await currentConn.sendMessage(req.sender, { text: `❌ اعتذر الحج المالك عن انضمام البوت لهذا الجروب حالياً يا غالي.` }).catch(() => {});
                        }
                        return true;
                    }
                }
            }



            // =========================================================================
            // 🛡️ 2️⃣ [مسح الروابط بالجروبات ومكافحة السبام]
            // =========================================================================
            if (isGroup && !isSenderAdmin && !isMainHajj && !isAbsoluteOwner) {
                const isSupportedMediaUrl = /(?:tiktok\.com|douyin\.com|instagram\.com|instagr\.am|facebook\.com|fb\.watch|fb\.com|fb\.me|youtube\.com|youtu\.be)/i.test(body)
                    && !/chat\.whatsapp\.com/i.test(body);
                const awaitingConvertUrl = Boolean(global.__shadowConvertAwaitingUrl?.has(`${from}_${cleanSenderNum}`));
                const isSafeDownloadCmd = isSupportedMediaUrl && (awaitingConvertUrl || /^(?:\.|\/|!)?(?:تحويل|تحميل|تنزيل|download)\s+/i.test(normalizedBody));
                const linkRegex = /(?:https?:\/\/)?chat\.whatsapp\.com\/[a-zA-Z0-9]{20,26}|(https?:\/\/)?(www\.)?[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,256}\b([-a-zA-Z0-9()@:%_+.~#?&//=]*)/gi;
                if (!isSafeDownloadCmd && linkRegex.test(body) && !/sarhne\.com/i.test(body)) {
                    if (!linkSpamCounter[from]) linkSpamCounter[from] = {};
                    if (!linkSpamCounter[from][cleanSenderNum]) linkSpamCounter[from][cleanSenderNum] = 0;
                    linkSpamCounter[from][cleanSenderNum]++;

                    await handleCommandTiming('⚠️');
                    try {
                        await currentConn.sendMessage(from, { delete: mek.key });
                    } catch (e) {}

                    if (linkSpamCounter[from][cleanSenderNum] >= 10) {
                        delete linkSpamCounter[from][cleanSenderNum];
                        try {
                            await currentConn.groupParticipantsUpdate(from, [sender], 'remove');
                            await currentConn.sendMessage(from, { text: `🚨 تم طرد @${cleanSenderNum} تلقائياً لإرسال الروابط المتكررة (10 مرات)!`, mentions: [sender] });
                        } catch (e) {}
                    } else {
                        await currentConn.sendMessage(from, { text: `⚠️ ممنوع إرسال اللينكات بالجروب يا حب 🐤❤️ @${cleanSenderNum}`, mentions: [sender] });
                    }
                    return true;
                }
            }

            // =========================================================================
            // 🗣️ 3️⃣ [أمر قول - جعل البوت يتحدث مع فلترة الألفاظ والرد]
            // =========================================================================
            if (normalizedBody.startsWith('قول ') || normalizedBody === 'قول') {
                let textToSay = body.replace(/^قول\s*/i, '').trim();
                if (!textToSay) {
                    await handleCommandTiming('💬');
                    await currentConn.sendMessage(from, { text: '⚠️ اكتب الكلام اللي عايزني أقوله، مثال:\n(قول مرحباً بكم جميعاً)' }, { quoted: mek });
                    return true;
                }

                const isBadPersonality = (currentConn.personality === 'bad' || currentConn.subBotConfig?.personality === 'bad');
                if (!isBadPersonality && containsBadWords(textToSay)) {
                    await handleCommandTiming('🐤');
                    await currentConn.sendMessage(from, { text: '❌ لا مقدرش اقول الكلام ده 🐤🚫' }, { quoted: mek });
                    return true;
                }

                await handleCommandTiming('🗣️');
                const ctxInfo = mek.message?.extendedTextMessage?.contextInfo;
                if (ctxInfo && ctxInfo.stanzaId && ctxInfo.quotedMessage) {
                    const targetQuotedMek = {
                        key: {
                            remoteJid: from,
                            id: ctxInfo.stanzaId,
                            participant: ctxInfo.participant,
                            fromMe: ctxInfo.participant ? (getCleanNumber(ctxInfo.participant) === getCleanNumber(currentConn.user?.id)) : false
                        },
                        message: ctxInfo.quotedMessage
                    };
                    let mentions = ctxInfo.participant ? [ctxInfo.participant] : [];
                    await currentConn.sendMessage(from, { text: textToSay, mentions: mentions }, { quoted: targetQuotedMek });
                } else {
                    await currentConn.sendMessage(from, { text: textToSay });
                }
                return true;
            }

            // =========================================================================
            // 🎙️ [أمر انطق - تحويل النص إلى فويس عصبي مصري طبيعي PTT (شاكر / سلمى)]
            // =========================================================================
            if (normalizedBody.startsWith('انطق ') || normalizedBody === 'انطق' || normalizedBody.startsWith('فويس ') || normalizedBody === 'فويس') {
                const isFemaleBot = (currentConn.gender === 'female' || currentConn.subBotConfig?.gender === 'female');
                let selectedVoice = isFemaleBot ? 'ar-EG-SalmaNeural' : 'ar-EG-ShakirNeural';
                let textToSpeak = body.replace(/^(?:\.|\/|!)?(انطق|فويس)\s*/i, '').trim();

                // دعم اختيار الصوت يدوياً بأي صيغة: (انطق بنت ...) أو (انطق ... بصوت البنت) أو (انطق بصوت راجل ...)
                const femaleStartRx = /^(?:(?:ب)?صوت\s+)?(?:ال)?(?:بنت|سلمي|سلمى|انثى|أنثى|ست|بنوته|بنوتة)\s+/i;
                const femaleInlineRx = /(?:^|\s)(?:ب)?صوت\s+(?:ال)?(?:بنت|سلمي|سلمى|انثى|أنثى|ست|بنوته|بنوتة|واحد[هة])(?=$|\s)/i;
                const maleStartRx = /^(?:(?:ب)?صوت\s+)?(?:ال)?(?:ولد|شاب|راجل|رجل|شاكر|ذكر)\s+/i;
                const maleInlineRx = /(?:^|\s)(?:ب)?صوت\s+(?:ال)?(?:ولد|شاب|راجل|رجل|شاكر|ذكر)(?=$|\s)/i;

                if (femaleStartRx.test(textToSpeak)) {
                    selectedVoice = 'ar-EG-SalmaNeural';
                    textToSpeak = textToSpeak.replace(femaleStartRx, '').trim();
                } else if (femaleInlineRx.test(textToSpeak)) {
                    selectedVoice = 'ar-EG-SalmaNeural';
                    textToSpeak = textToSpeak.replace(femaleInlineRx, ' ').replace(/\s+/g, ' ').trim();
                } else if (maleStartRx.test(textToSpeak)) {
                    selectedVoice = 'ar-EG-ShakirNeural';
                    textToSpeak = textToSpeak.replace(maleStartRx, '').trim();
                } else if (maleInlineRx.test(textToSpeak)) {
                    selectedVoice = 'ar-EG-ShakirNeural';
                    textToSpeak = textToSpeak.replace(maleInlineRx, ' ').replace(/\s+/g, ' ').trim();
                }

                if (!textToSpeak) {
                    const ctx = mek.message?.extendedTextMessage?.contextInfo;
                    textToSpeak = ctx?.quotedMessage?.conversation ||
                                  ctx?.quotedMessage?.extendedTextMessage?.text ||
                                  ctx?.quotedMessage?.imageMessage?.caption ||
                                  ctx?.quotedMessage?.videoMessage?.caption || '';
                }

                if (!textToSpeak) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, {
                        text: '⚠️ اكتب الكلام اللي عايزني أنطقه بالصوت المصري الطبيعي:\n• *انطق ازيك يا صاحبي عامل ايه*\n• *انطق بنت ازيك يا قمر*\n• *انطق ولد منورين الدنيا*\nأو اعمل ريبلاي على أي رسالة واكتب *انطق*!'
                    }, { quoted: mek });
                    return true;
                }

                const isBadPersonality = (currentConn.personality === 'bad' || currentConn.subBotConfig?.personality === 'bad');
                if (!isBadPersonality && containsBadWords(textToSpeak)) {
                    await handleCommandTiming('🐤');
                    await currentConn.sendMessage(from, { text: '❌ لا مقدرش أنطق الكلام ده عيب يا حب 🐤🚫' }, { quoted: mek });
                    return true;
                }

                await handleCommandTiming('🎙️');
                try {
                    const audioBuffer = await generateTTSBuffer(textToSpeak, selectedVoice);
                    if (audioBuffer && audioBuffer.length > 0) {
                        const opusBuffer = await convertMp3ToOpus(audioBuffer);
                        if (opusBuffer && opusBuffer.length > 0) {
                            await currentConn.sendMessage(from, {
                                audio: opusBuffer,
                                mimetype: 'audio/ogg; codecs=opus',
                                ptt: true
                            }, { quoted: mek });
                        } else {
                            await currentConn.sendMessage(from, {
                                audio: audioBuffer,
                                mimetype: 'audio/mpeg'
                            }, { quoted: mek });
                        }
                    } else {
                        await currentConn.sendMessage(from, { text: '❌ تعذر تحويل النص إلى صوت حالياً، جرب مرة أخرى.' }, { quoted: mek });
                    }
                } catch (err) {
                    console.error("Error in TTS command:", err);
                    await currentConn.sendMessage(from, { text: '❌ حدث خطأ أثناء إنشاء الفويس، حاول لاحقاً.' }, { quoted: mek });
                }
                return true;
            }

            // =========================================================================
            // 📸 [أمر الاستيكر والملصقات - تحويل الصور والريبلاي لستيكر بحقوق شادو بوت]
            // =========================================================================
            const isStickerHandled = await handleStickerCommand(mek, currentConn, body);
            if (isStickerHandled) return true;

            // =========================================================================
            // 🖼️ [أمر الصور الشامل والذكاء الاصطناعي - جلب ورسم أي صورة مع توقيع البوت]
            // =========================================================================
            const isImageHandled = await handleImageCommand(mek, currentConn, body);
            if (isImageHandled) return true;

            // =========================================================================
            // 👤 [أمر بروف / صورة البروفايل لأي شخص بجودة عالية]
            // =========================================================================
            const isPfpCommand = /^(?:\.|\/|!)?(?:بروف|البروف|صوره بروفايل|صورة بروفايل|صوره البروفايل|صورة البروفايل|صورة الشخص|صوره الشخص)(?:\s|$)/i.test(normalizedBody);
            if (isPfpCommand) {
                await handleCommandTiming('👤');
                let target = extractTarget(mek, body);
                if (!target) {
                    target = sender;
                }

                let cleanTarget = getCleanNumber(target);
                let candidates = [];

                // 1. فحص وجود رقم هاتف حقيقي مطابق في lidMap
                const mappedNum = localDB.lidMap?.[cleanTarget];
                if (mappedNum) {
                    if (mappedNum.length <= 13) candidates.push(`${mappedNum}@s.whatsapp.net`);
                    else candidates.push(`${mappedNum}@lid`);
                }

                // 2. إذا كان المعرف الأصلي به رقم هاتف عادي
                if (target.endsWith('@s.whatsapp.net') || cleanTarget.length <= 13) {
                    candidates.push(`${cleanTarget}@s.whatsapp.net`);
                }

                // 3. كـ LID
                if (target.endsWith('@lid') || cleanTarget.length > 13) {
                    candidates.push(`${cleanTarget}@lid`);
                }

                // 4. المعرف الأصلي منقى من أي معرف أجهزة
                const rawJidClean = target.split('@')[0].split(':')[0] + (target.endsWith('@lid') ? '@lid' : '@s.whatsapp.net');
                if (!candidates.includes(rawJidClean)) candidates.push(rawJidClean);

                let pfpUrl = null;
                for (const cand of candidates) {
                    try {
                        pfpUrl = await currentConn.profilePictureUrl(cand, 'image');
                        if (pfpUrl) break;
                    } catch (_) {}
                    try {
                        pfpUrl = await currentConn.profilePictureUrl(cand, 'preview');
                        if (pfpUrl) break;
                    } catch (_) {}
                    try {
                        pfpUrl = await currentConn.profilePictureUrl(cand);
                        if (pfpUrl) break;
                    } catch (_) {}
                }

                if (pfpUrl) {
                    const mentionJid = candidates.find(c => c.endsWith('@s.whatsapp.net')) || target;
                    await currentConn.sendMessage(from, {
                        image: { url: pfpUrl },
                        caption: `👤 *صورة البروفايل للغالي:* @${cleanTarget}\n🤖 *بواسطة:* ${botName}`,
                        mentions: [mentionJid]
                    }, { quoted: mek });
                    return true;
                } else {
                    await currentConn.sendMessage(from, {
                        text: `❌ *تعذر جلب صورة البروفايل لـ @${cleanTarget}!* 👤\n(إما أنه مش حاطط صورة بروفايل، أو إعدادات خصوصيته في الواتساب مخصصة لجهات الاتصال فقط).`,
                        mentions: [target]
                    }, { quoted: mek });
                    return true;
                }
            }

            // =========================================================================
            // 📢 [أمر قناة المطور الرسمية]
            // =========================================================================
            const isChannelCommand = /^(?:\.|\/)?(قناة المطور|قناه المطور|قناة شادو|قناه شادو|قناة|قناه|القناة|القناه|قناة الواتس|قناة البوت)(?:\s|$)/i.test(normalizedBody);
            if (isChannelCommand) {
                await handleCommandTiming('📢');
                const channelMsg = 
                    `📢 *قنوات وبوتات المطور الرسمية (الحج شادو)* 📢\n\n` +
                    `تابع كافة التحديثات، الإعلانات، والمميزات الجديدة والشروحات الحصرية عبر قنواتنا:\n\n` +
                    `🟢 *قناة الواتساب الرسمية:*\nhttps://whatsapp.com/channel/0029VbDsDKlKgsNryj6w0A1F\n\n` +
                    `💬 *رابط شات وتواصل المطور واتساب:*\nhttps://wa.me/message/6GYOJZ7NVOIGM1?src=qr\n\n` +
                    `🔵 *بوت وقناة تليجرام الرسمية:*\nhttps://t.me/Shadowcomm_bot\n\n` +
                    `👑 *المطور والمالك العام:* الحج شادو (@Shadwwmy)\n\n` +
                    `✨ شرفنا بانضمامك يا غالي! ❤️`;
                await currentConn.sendMessage(from, { text: channelMsg }, { quoted: mek });
                return true;
            }

            // =========================================================================
            // 🎵 [أمر الأغاني - بحث وعرض أي أغنية مع البوستر ورابط اليوتيوب]
            // =========================================================================
            const isSongCommand = normalizedBody.startsWith('اغنيه ') ||
                                  normalizedBody === 'اغنيه' ||
                                  normalizedBody.startsWith('اغنية ') ||
                                  normalizedBody === 'اغنية' ||
                                  normalizedBody.startsWith('أغنية ') ||
                                  normalizedBody === 'أغنية' ||
                                  normalizedBody.startsWith('أغنيه ') ||
                                  normalizedBody === 'أغنيه' ||
                                  normalizedBody.startsWith('شغل ') ||
                                  normalizedBody.startsWith('song ');

            if (isSongCommand) {
                let songName = body.replace(/^(اغنيه|اغنية|أغنية|أغنيه|شغل|song)\s*/i, '').trim();
                if (!songName) {
                    const ctx = mek.message?.extendedTextMessage?.contextInfo;
                    songName = ctx?.quotedMessage?.conversation ||
                               ctx?.quotedMessage?.extendedTextMessage?.text || '';
                }

                if (!songName) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: '🎵 *ابحث عن أي أغنية تريدها بسهولة!*\n\nاكتب اسم الأغنية بعد الأمر، مثل:\n*اغنية ويجز البخت*\n*اغنية عمرو دياب تملي معاك*\n*song Shape of you*' }, { quoted: mek });
                    return true;
                }

                if ((global.__shadowSongPending || 0) >= MAX_QUEUED_SONGS) {
                    await handleCommandTiming('⏳');
                    await currentConn.sendMessage(from, { text: '⏳ *طابور الأغاني مزدحم حالياً للحفاظ على خفة السيرفر!* جرب تطلبها تاني بعد ثواني قليلة.' }, { quoted: mek });
                    return true;
                }

                try {
                    const [, songData] = await Promise.all([
                        handleCommandTiming('🎧'),
                        searchYouTubeSong(songName)
                    ]);
                    if (songData && songData.url) {
                        const activeBotTitle = botName || currentConn.botName || 'شادو';

                        const caption = `🎶 *تم العثور على الأغنية:* ✨\n\n📌 *العنوان:* ${songData.title}\n🎙️ *الفنان / القناة:* ${songData.channel}\n⏱️ *المدة:* ${songData.duration}\n\n🔗 *رابط الأغنية على يوتيوب:*\n${songData.url}\n\n🎧 _جاري إرسال الأغنية كاملة بصيغة MP3 مع ${activeBotTitle}..._ 🎵`;

                        // إرسال البوستر دائماً مع معلومات الأغنية ورابطها (مع بديل hqdefault أو نص إذا تعذر جلب الصورة)
                        try {
                            await currentConn.sendMessage(from, {
                                image: { url: songData.thumbnail },
                                caption: caption
                            }, { quoted: mek });
                        } catch (_) {
                            try {
                                await currentConn.sendMessage(from, {
                                    image: { url: `https://i.ytimg.com/vi/${songData.videoId}/hqdefault.jpg` },
                                    caption: caption
                                }, { quoted: mek });
                            } catch (_) {
                                await currentConn.sendMessage(from, { text: caption }, { quoted: mek }).catch(() => {});
                            }
                        }

                        // إرسال الأغنية كاملة عبر طابور واحد منظم وبالستريمنج المباشر من القرص لتقليل استهلاك الرام والـ CPU
                        try {
                            await enqueueSongDownload(async () => {
                                const mp3Res = await fetchFullSongMp3File(songData.url, songData.title, songData.videoId, songData.durationSec, songName);
                                if (mp3Res && mp3Res.filePath && fs.existsSync(mp3Res.filePath)) {
                                    try {
                                        const safeFileTitle = (songData.title || songName).replace(/[\\/:*?"<>|]/g, '_').slice(0, 70);
                                        const audioMime = mp3Res.mimetype || 'audio/mpeg';
                                        const audioExt = mp3Res.ext || (audioMime === 'audio/mp4' ? 'm4a' : 'mp3');
                                        const durationOpt = songData.durationSec > 0 ? { seconds: songData.durationSec } : {};
                                        if (mp3Res.size > 45 * 1024 * 1024) {
                                            await currentConn.sendMessage(from, {
                                                document: { url: mp3Res.filePath },
                                                mimetype: audioMime,
                                                fileName: `${safeFileTitle}.${audioExt}`
                                            }, { quoted: mek });
                                        } else {
                                            await currentConn.sendMessage(from, {
                                                audio: { url: mp3Res.filePath },
                                                mimetype: audioMime,
                                                ptt: false,
                                                ...durationOpt,
                                                fileName: `${safeFileTitle}.${audioExt}`
                                            }, { quoted: mek });
                                        }
                                    } finally {
                                        try { if (fs.existsSync(mp3Res.filePath)) fs.unlinkSync(mp3Res.filePath); } catch (_) {}
                                        try { if (typeof global.gc === 'function') global.gc(); } catch (_) {}
                                    }
                                } else {
                                    await currentConn.sendMessage(from, {
                                        text: '⚠️ تعذر تحميل ملف الـ MP3 الكامل حالياً، يمكنك فتح الأغنية كاملة من رابط يوتيوب أعلاه.'
                                    }, { quoted: mek });
                                }
                            });
                        } catch (audioErr) {
                            console.error('Audio MP3 fetch error:', audioErr?.message || audioErr);
                        }
                    } else {
                        await currentConn.sendMessage(from, { text: `❌ لم يتم العثور على نتائج للأغنية: *${songName}*، تأكد من كتابة الاسم بشكل صحيح.` }, { quoted: mek });
                    }
                } catch (err) {
                    console.error("Error in song command:", err);
                    await currentConn.sendMessage(from, { text: '❌ حدث خطأ أثناء جلب الأغنية، جرب مرة ثانية.' }, { quoted: mek });
                }
                return true;
            }



            // =========================================================================
            // 🚪 4️⃣ [مغادرة الجروب - لمالك البوت أو الحج شادو الأصلي]
            // =========================================================================
            let specifiedName = '';
            let isLeaveMatch = false;

            if (isGroup) {
                const leaveRegex1 = /^(?:اخرج|غادر|خروج)(?:\s+(?:يا\s+)?(.+))?$/i;
                const leaveRegex2 = /^(?:يا\s+)?(.+?)\s+(?:اخرج|غادر|خروج)$/i;

                let matchL1 = normalizedBody.match(leaveRegex1);
                let matchL2 = normalizedBody.match(leaveRegex2);

                if (matchL1) {
                    isLeaveMatch = true;
                    if (matchL1[1]) specifiedName = normalizeArabic(matchL1[1].replace(/^يا\s+/, '').trim().toLowerCase());
                } else if (matchL2) {
                    isLeaveMatch = true;
                    if (matchL2[1]) specifiedName = normalizeArabic(matchL2[1].replace(/^يا\s+/, '').trim().toLowerCase());
                }

                if (['الجروب', 'الروم', 'المجموعة', 'من الجروب', 'من الروم', 'من المجموعة'].includes(specifiedName)) {
                    specifiedName = '';
                }
            }

            if (isLeaveMatch) {
                const matchesThisBot = (
                    specifiedName === normalizedBotName || 
                    (normalizedCallName && specifiedName === normalizedCallName) || 
                    specifiedName === 'الكل' ||
                    (!currentConn.isSubBot && (specifiedName === 'شادو' || specifiedName === 'الرئيسي'))
                );

                // إذا كتب الأمر شخص ليس مالك هذا البوت وليس الحج شادو
                if (!isBotOwner) {
                    if (specifiedName && !matchesThisBot) return true;
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                    return true;
                }

                // لو المُرسل هو مالك البوت الفرعي (isSubBotAdmin وليس شادو):
                if (isSubBotAdmin && !isAbsoluteOwner) {
                    // مالك البوت الفرعي يتحكم فقط ببوته الخاص
                    if (specifiedName && !matchesThisBot) {
                        return true;
                    }
                    await handleCommandTiming('👋');
                    await currentConn.sendMessage(from, { text: `👋 *بأمر من الحج المالك.. جاري مغادرة بوت (${botName}) للمجموعة الآن! في رعاية الله.* 🤖✨` }, { quoted: mek });
                    setTimeout(async () => {
                        try { await currentConn.groupLeave(from); } catch (e) {}
                    }, DELAYS.actionExecute);
                    return true;
                }

                // لو المُرسل هو الحج الأصلي شادو (isAbsoluteOwner):
                if (isAbsoluteOwner) {
                    if (specifiedName) {
                        // شادو حدد اسم بوت معين (مثلاً: اخرج شادو أو اخرج زيزو أو اخرج يا زيزو)
                        if (!matchesThisBot) {
                            // هذا البوت ليس هو المطلوب، يصمت تماماً
                            return true;
                        }
                        await handleCommandTiming('👋');
                        await currentConn.sendMessage(from, { text: `👋 *أمرك يا حج شادو.. جاري مغادرة بوت (${botName}) للمجموعة فوراً! في رعاية الله.* 🤖✨` }, { quoted: mek });
                        setTimeout(async () => {
                            try { await currentConn.groupLeave(from); } catch (e) {}
                        }, DELAYS.actionExecute);
                        return true;
                    } else {
                        // شادو كتب "اخرج" بدون تحديد اسم
                        // فحص البوتات النشطة في الجروب
                        let botsInRoom = [];
                        try {
                            if (groupMetadata && groupMetadata.participants) {
                                const partNums = groupMetadata.participants.map(p => p.id.split('@')[0].split(':')[0]);
                                const mainPhone = '201129249396';
                                if (partNums.includes(mainPhone) || partNums.includes(myBotNum)) {
                                    botsInRoom.push({ name: 'شادو (البوت الرئيسي)', call: 'شادو', num: mainPhone });
                                }
                                const registry = loadSubBotsRegistry();
                                for (let p in registry) {
                                    if (partNums.includes(p)) {
                                        botsInRoom.push({ 
                                            name: registry[p].botName || 'بوت فرعي', 
                                            call: registry[p].callName || registry[p].botName || p, 
                                            num: p 
                                        });
                                    }
                                }
                            }
                        } catch (_) {}

                        // لو هناك أكثر من بوت في الجروب: يسأل شادو أي بوت يريد إخراجه
                        const isPrimaryResponder = !currentConn.isSubBot || myBotNum === '201129249396';
                        if (botsInRoom.length > 1) {
                            if (isPrimaryResponder) {
                                await handleCommandTiming('❓');
                                let listBots = botsInRoom.map((b, i) => `${i + 1}️⃣ *${b.name}* (اسم النداء: ${b.call})`).join('\n');
                                const askMsg = 
                                    `❓ *عايز تخرج أنهو بوت يا حج شادو؟* 🤖🚪\n\n` +
                                    `📍 *البوتات الموجودة في الروم:* \n${listBots}\n\n` +
                                    `💡 *لتحديد البوت المطلوب، اكتب:*\n*(اخرج [اسم البوت])* مثال:\n` +
                                    `• \`اخرج شادو\`\n` +
                                    `• \`اخرج [اسم النداء]\``;
                                await currentConn.sendMessage(from, { text: askMsg }, { quoted: mek });
                            }
                            return true;
                        }

                        // إذا كان بوت واحد فقط في الروم: يخرج فوراً
                        await handleCommandTiming('👋');
                        await currentConn.sendMessage(from, { text: `👋 *أمرك يا حج شادو.. جاري مغادرة بوت (${botName}) للمجموعة الآن! في رعاية الله.* 🤖✨` }, { quoted: mek });
                        setTimeout(async () => {
                            try { await currentConn.groupLeave(from); } catch (e) {}
                        }, DELAYS.actionExecute);
                        return true;
                    }
                }
            }

            // =========================================================================
            // 🌐 [أوامر إيقاف/تفعيل الترحيب ومسلم في كل الرومات - للحج والمالك فقط]
            // =========================================================================
            const canToggleAllRooms = isAbsoluteOwner || isMainHajj || (currentConn.isSubBot && isSubBotOwner);

            // إلغاء الترحيب في كل الرومات
            if (/^(?:\.|\/|!)?(?:الغاء|إلغاء|القاء|ايقاف|إيقاف|تعطيل|قفل|اقفل|وقف)\s*(?:الترحيب|ترحيب|الترحيبات|ترحيبات)\s*(?:في\s+)?(?:كل\s*(?:الرومات|الجروبات)|جميع\s*(?:الرومات|الجروبات))$/i.test(normalizedBody)) {
                if (!canToggleAllRooms) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي ومالك البوت فقط! 👑' }, { quoted: mek });
                    return true;
                }
                localDB.disabledWelcomeAllRoomsBots = localDB.disabledWelcomeAllRoomsBots || [];
                if (!localDB.disabledWelcomeAllRoomsBots.includes(myGlobalBotKey)) {
                    localDB.disabledWelcomeAllRoomsBots.push(myGlobalBotKey);
                }
                if (localDB.enabledWelcomeOverrideBots && localDB.enabledWelcomeOverrideBots[myGlobalBotKey]) {
                    delete localDB.enabledWelcomeOverrideBots[myGlobalBotKey];
                }
                saveLocalDB(localDB);
                await handleCommandTiming('❌');
                await currentConn.sendMessage(from, { text: `🛑 *تم إلغاء وتعطيل الترحيب التلقائي لبوت (${botName}) في كل الرومات والجروبات بنجاح!* 📴\n(مقتصر على هذا البوت فقط ولا يؤثر على أي بوت آخر)` }, { quoted: mek });
                return true;
            }

            // تفعيل الترحيب في كل الرومات
            if (/^(?:\.|\/|!)?(?:تفعيل|تشغيل|فتح|افتح)\s*(?:الترحيب|ترحيب|الترحيبات|ترحيبات)\s*(?:في\s+)?(?:كل\s*(?:الرومات|الجروبات)|جميع\s*(?:الرومات|الجروبات))$/i.test(normalizedBody)) {
                if (!canToggleAllRooms) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي ومالك البوت فقط! 👑' }, { quoted: mek });
                    return true;
                }
                if (Array.isArray(localDB.disabledWelcomeAllRoomsBots)) {
                    localDB.disabledWelcomeAllRoomsBots = localDB.disabledWelcomeAllRoomsBots.filter(b => b !== myGlobalBotKey);
                }
                if (localDB.enabledWelcomeOverrideBots && localDB.enabledWelcomeOverrideBots[myGlobalBotKey]) {
                    delete localDB.enabledWelcomeOverrideBots[myGlobalBotKey];
                }
                if (localDB.disabledWelcomesBots && typeof localDB.disabledWelcomesBots === 'object') {
                    for (const gid of Object.keys(localDB.disabledWelcomesBots)) {
                        localDB.disabledWelcomesBots[gid] = (localDB.disabledWelcomesBots[gid] || []).filter(b => b !== myGlobalBotKey);
                    }
                }
                if (myGlobalBotKey === 'main_bot' && Array.isArray(localDB.disabledWelcomes)) {
                    localDB.disabledWelcomes = [];
                }
                saveLocalDB(localDB);
                await handleCommandTiming('👋');
                await currentConn.sendMessage(from, { text: `✅ *تم تشغيل وتفعيل الترحيب التلقائي لبوت (${botName}) في كل الرومات بنجاح!* 🎉` }, { quoted: mek });
                return true;
            }

            // إلغاء مسلم (الأذكار والأذان) في كل الرومات
            if (/^(?:\.|\/|!)?(?:الغاء|إلغاء|القاء|ايقاف|إيقاف|تعطيل|قفل|اقفل|وقف)\s*(?:مسلم|مصلم|المسلم|المصلم|الاذان|الأذان|الاذكار|الأذكار|اذان|اذكار)\s*(?:في\s+)?(?:كل\s*(?:الرومات|الجروبات)|جميع\s*(?:الرومات|الجروبات))$/i.test(normalizedBody)) {
                if (!canToggleAllRooms) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي ومالك البوت فقط! 👑' }, { quoted: mek });
                    return true;
                }
                localDB.disabledMuslimAllRoomsBots = localDB.disabledMuslimAllRoomsBots || [];
                if (!localDB.disabledMuslimAllRoomsBots.includes(myGlobalBotKey)) {
                    localDB.disabledMuslimAllRoomsBots.push(myGlobalBotKey);
                }
                if (localDB.enabledMuslimOverrideBots && localDB.enabledMuslimOverrideBots[myGlobalBotKey]) {
                    delete localDB.enabledMuslimOverrideBots[myGlobalBotKey];
                }
                saveLocalDB(localDB);
                await handleCommandTiming('🛑');
                await currentConn.sendMessage(from, { text: `🛑 *تم إلغاء وإيقاف مواقيت الصلاة والأذكار التلقائية (مسلم) لبوت (${botName}) في كل الرومات والجروبات بنجاح!* 📴\n(مقتصر على هذا البوت فقط ولا يؤثر على أي بوت آخر)` }, { quoted: mek });
                return true;
            }

            // تفعيل مسلم (الأذكار والأذان) في كل الرومات
            if (/^(?:\.|\/|!)?(?:تفعيل|تشغيل|فتح|افتح)\s*(?:مسلم|مصلم|المسلم|المصلم|الاذان|الأذان|الاذكار|الأذكار|اذان|اذكار)\s*(?:في\s+)?(?:كل\s*(?:الرومات|الجروبات)|جميع\s*(?:الرومات|الجروبات))$/i.test(normalizedBody)) {
                if (!canToggleAllRooms) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي ومالك البوت فقط! 👑' }, { quoted: mek });
                    return true;
                }
                if (Array.isArray(localDB.disabledMuslimAllRoomsBots)) {
                    localDB.disabledMuslimAllRoomsBots = localDB.disabledMuslimAllRoomsBots.filter(b => b !== myGlobalBotKey);
                }
                if (localDB.enabledMuslimOverrideBots && localDB.enabledMuslimOverrideBots[myGlobalBotKey]) {
                    delete localDB.enabledMuslimOverrideBots[myGlobalBotKey];
                }
                if (localDB.disabledMuslimBots && typeof localDB.disabledMuslimBots === 'object') {
                    for (const gid of Object.keys(localDB.disabledMuslimBots)) {
                        localDB.disabledMuslimBots[gid] = (localDB.disabledMuslimBots[gid] || []).filter(b => b !== myGlobalBotKey);
                    }
                }
                if (myGlobalBotKey === 'main_bot' && Array.isArray(localDB.disabledMuslim)) {
                    localDB.disabledMuslim = [];
                }
                saveLocalDB(localDB);
                await handleCommandTiming('🕌');
                await currentConn.sendMessage(from, { text: `✅ *تم تشغيل وتفعيل مواقيت الصلاة والأذكار التلقائية (مسلم) لبوت (${botName}) في كل الرومات بنجاح!* 🕌🎉` }, { quoted: mek });
                return true;
            }

            // =========================================================================
            // 🛡️ 5️⃣ [أوامر إشراف الجروب - للمشرفين والحجاج]
            // =========================================================================
            if (isGroup) {
                // قفل الجروب
                if (/^(قفل|اقفل|غلق)(?:\s+(?:الجروب|جروب|الروم|روم))?$/i.test(normalizedBody)) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (groupMetadata?.announce) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ المجموعة مقفولة بالفعل للمشرفين فقط يا فنان! 🔒' }, { quoted: mek });
                        return true;
                    }
                    await handleCommandTiming('🔒');
                    try {
                        await currentConn.groupSettingUpdate(from, 'announcement');
                        groupMetaCache.delete(from);
                        await currentConn.sendMessage(from, { text: '🔒 *تم قفل المجموعة بنجاح!* \nالمشرفين فقط هم من يمكنهم إرسال الرسائل الآن.' }, { quoted: mek });
                    } catch (e) {
                        await currentConn.sendMessage(from, { text: '❌ تأكد أن البوت مشرف بالجروب لتنفيذ الأمر!' }, { quoted: mek });
                    }
                    return true;
                }

                // فتح الجروب
                if (/^(فتح|افتح)(?:\s+(?:الجروب|جروب|الروم|روم))?$/i.test(normalizedBody)) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (groupMetadata && !groupMetadata.announce) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ المجموعة مفتوحة بالفعل لجميع الأعضاء يا فنان! 🔓' }, { quoted: mek });
                        return true;
                    }
                    await handleCommandTiming('🔓');
                    try {
                        await currentConn.groupSettingUpdate(from, 'not_announcement');
                        groupMetaCache.delete(from);
                        await currentConn.sendMessage(from, { text: '🔓 *تم فتح المجموعة بنجاح!* \nيمكن لجميع الأعضاء إرسال الرسائل الآن.' }, { quoted: mek });
                    } catch (e) {
                        await currentConn.sendMessage(from, { text: '❌ تأكد أن البوت مشرف بالجروب لتنفيذ الأمر!' }, { quoted: mek });
                    }
                    return true;
                }

                const myBotKey = currentConn.isSubBot 
                    ? (cleanPhoneNumber(currentConn.subBotConfig?.phone || currentConn.user?.id) || 'sub') 
                    : 'main_bot';

                // تفعيل الترحيب
                const isEnableWelcome = /^(?:\.|\/|!)?(?:تفعيل|تشغيل|فتح|افتح)\s*(?:الترحيب|ترحيب|الترحيبات|ترحيبات)$/i.test(normalizedBody);
                if (isEnableWelcome) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (!isWelcomeDisabledForBot(from, myBotKey, localDB)) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: `⚠️ رسائل الترحيب لبوت (${botName}) مفعلة وشغالة بالفعل في هذا الجروب! ✅` }, { quoted: mek });
                        return true;
                    }
                    localDB.disabledWelcomesBots = localDB.disabledWelcomesBots || {};
                    if (localDB.disabledWelcomesBots[from]) {
                        localDB.disabledWelcomesBots[from] = localDB.disabledWelcomesBots[from].filter(b => b !== myBotKey);
                    }
                    if (Array.isArray(localDB.disabledWelcomes)) {
                        localDB.disabledWelcomes = localDB.disabledWelcomes.filter(g => g !== from);
                    }
                    if (Array.isArray(localDB.disabledWelcomeAllRoomsBots) && localDB.disabledWelcomeAllRoomsBots.includes(myBotKey)) {
                        localDB.enabledWelcomeOverrideBots = localDB.enabledWelcomeOverrideBots || {};
                        localDB.enabledWelcomeOverrideBots[myBotKey] = localDB.enabledWelcomeOverrideBots[myBotKey] || [];
                        if (!localDB.enabledWelcomeOverrideBots[myBotKey].includes(from)) {
                            localDB.enabledWelcomeOverrideBots[myBotKey].push(from);
                        }
                    }
                    saveLocalDB(localDB);
                    await handleCommandTiming('👋');
                    await currentConn.sendMessage(from, { text: `✅ *تم تفعيل رسائل الترحيب التلقائية لبوت (${botName}) بالأعضاء الجدد بنجاح!* 🎉` }, { quoted: mek });
                    return true;
                }

                // إلغاء / قفل الترحيب
                const isDisableWelcome = /^(?:\.|\/|!)?(?:الغاء|إلغاء|القاء|ايقاف|إيقاف|تعطيل|قفل|اقفل|وقف)\s*(?:الترحيب|ترحيب|الترحيبات|ترحيبات)$/i.test(normalizedBody);
                if (isDisableWelcome) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (isWelcomeDisabledForBot(from, myBotKey, localDB)) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: `⚠️ رسائل الترحيب لبوت (${botName}) معطلة بالفعل في هذا الجروب! ❌` }, { quoted: mek });
                        return true;
                    }
                    localDB.disabledWelcomesBots = localDB.disabledWelcomesBots || {};
                    if (!localDB.disabledWelcomesBots[from]) localDB.disabledWelcomesBots[from] = [];
                    if (!localDB.disabledWelcomesBots[from].includes(myBotKey)) {
                        localDB.disabledWelcomesBots[from].push(myBotKey);
                    }
                    if (localDB.enabledWelcomeOverrideBots && Array.isArray(localDB.enabledWelcomeOverrideBots[myBotKey])) {
                        localDB.enabledWelcomeOverrideBots[myBotKey] = localDB.enabledWelcomeOverrideBots[myBotKey].filter(g => g !== from);
                    }
                    saveLocalDB(localDB);
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: `❌ *تم إيقاف وتعطيل رسائل الترحيب التلقائية لبوت (${botName}) في هذا الجروب بنجاح!*` }, { quoted: mek });
                    return true;
                }

                // 🕌 تشغيل الأذكار والأذان (تشغيل مسلم / تشغيل مصلم / تشغيلو)
                const isEnableMuslim = /^(?:\.|\/|!)?(?:(?:تشغيل|تفعيل|فتح|افتح)\s*(?:مسلم|مصلم|المسلم|المصلم|الاذان|الأذان|الاذكار|الأذكار|اذان|اذكار)|تشغيلو|تشغيله|تشغيله\s*(?:مسلم|مصلم)|تشغيلو\s*(?:مسلم|مصلم))$/i.test(normalizedBody);
                if (isEnableMuslim) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (!isMuslimDisabledForBot(from, myBotKey, localDB)) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: `⚠️ مواقيت الصلاة والأذكار لبوت (${botName}) مفعلة وشغالة بالفعل في هذا الجروب! 🕌✨` }, { quoted: mek });
                        return true;
                    }
                    localDB.disabledMuslimBots = localDB.disabledMuslimBots || {};
                    if (localDB.disabledMuslimBots[from]) {
                        localDB.disabledMuslimBots[from] = localDB.disabledMuslimBots[from].filter(b => b !== myBotKey);
                    }
                    if (Array.isArray(localDB.disabledMuslim)) {
                        localDB.disabledMuslim = localDB.disabledMuslim.filter(g => g !== from);
                    }
                    if (Array.isArray(localDB.disabledMuslimAllRoomsBots) && localDB.disabledMuslimAllRoomsBots.includes(myBotKey)) {
                        localDB.enabledMuslimOverrideBots = localDB.enabledMuslimOverrideBots || {};
                        localDB.enabledMuslimOverrideBots[myBotKey] = localDB.enabledMuslimOverrideBots[myBotKey] || [];
                        if (!localDB.enabledMuslimOverrideBots[myBotKey].includes(from)) {
                            localDB.enabledMuslimOverrideBots[myBotKey].push(from);
                        }
                    }
                    saveLocalDB(localDB);
                    await handleCommandTiming('🕌');
                    await currentConn.sendMessage(from, { text: `✅ *تم تشغيل وتفعيل مواقيت الصلاة والأذكار التلقائية لبوت (${botName}) في هذا الجروب بنجاح!* 🕌🎉` }, { quoted: mek });
                    return true;
                }

                // 🛑 إيقاف الأذكار والأذان (وقف مسلم / وقف مصلم / قفل الاذان / قفل الاذكار)
                const isDisableMuslim = /^(?:\.|\/|!)?(?:(?:وقف|وقفو|وقفه|قفل|اقفل|تعطيل|ايقاف|إيقاف|الغاء|إلغاء)\s*(?:مسلم|مصلم|المسلم|المصلم|الاذان|الأذان|الاذكار|الأذكار|اذان|اذكار)?)$/i.test(normalizedBody) && (normalizedBody.includes('مسلم') || normalizedBody.includes('مصلم') || normalizedBody.includes('اذان') || normalizedBody.includes('اذكار') || normalizedBody === 'وقفو' || normalizedBody === 'وقفه');
                if (isDisableMuslim) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (isMuslimDisabledForBot(from, myBotKey, localDB)) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: `⚠️ مواقيت الصلاة والأذكار لبوت (${botName}) متوقفة بالفعل في هذا الجروب! 🛑` }, { quoted: mek });
                        return true;
                    }
                    localDB.disabledMuslimBots = localDB.disabledMuslimBots || {};
                    if (!localDB.disabledMuslimBots[from]) localDB.disabledMuslimBots[from] = [];
                    if (!localDB.disabledMuslimBots[from].includes(myBotKey)) {
                        localDB.disabledMuslimBots[from].push(myBotKey);
                    }
                    if (localDB.enabledMuslimOverrideBots && Array.isArray(localDB.enabledMuslimOverrideBots[myBotKey])) {
                        localDB.enabledMuslimOverrideBots[myBotKey] = localDB.enabledMuslimOverrideBots[myBotKey].filter(g => g !== from);
                    }
                    saveLocalDB(localDB);
                    await handleCommandTiming('🛑');
                    await currentConn.sendMessage(from, { text: `🛑 *تم إيقاف مواقيت الصلاة والأذكار التلقائية لبوت (${botName}) في هذا الروم بنجاح!* 📴\n(باقي البوتات والرومات ستستمر بالعمل كالمعتاد دون أي تغيير)` }, { quoted: mek });
                    return true;
                }

                // قفل وقتي وفتح وقتي
                if (/^(?:قفل|فتح|تشغيل|تشغيله|تشغيلو)\s*(?:وقتي|الوقتي)/i.test(normalizedBody)) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    let cleanBody = convertArabicNumbers(body);
                    const timeMatch = cleanBody.match(/([0-2]?[0-9]):[0-5][0-9]/);
                    if (!timeMatch) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '❌ اكتب الوقت بصيغة 24 ساعة صحيحة (مثال: قفل وقتي 23:00 أو فتح وقتي 07:30)' }, { quoted: mek });
                        return true;
                    }
                    let parts = timeMatch[0].split(':');
                    let hoursPart = parts[0].padStart(2, '0');
                    let minutesPart = parts[1].padStart(2, '0');
                    if (hoursPart === '24') hoursPart = '00';
                    const inputtedTime = `${hoursPart}:${minutesPart}`;

                    if (!localDB.timedGroupControls) localDB.timedGroupControls = {};
                    if (!localDB.timedGroupControls[from]) localDB.timedGroupControls[from] = { closeTime: null, openTime: null };

                    await handleCommandTiming('⏱️');
                    if (normalizedBody.startsWith('قفل')) {
                        localDB.timedGroupControls[from].closeTime = inputtedTime;
                        saveLocalDB(localDB);
                        await currentConn.sendMessage(from, { text: `⏱️ *تمت الجدولة بنجاح!* \n🔒 شادو هيقفل الجروب تلقائياً الساعة *${inputtedTime === '00:00' ? '12:00 منتصف الليل' : inputtedTime}* بتوقيت مصر.` }, { quoted: mek });
                    } else {
                        localDB.timedGroupControls[from].openTime = inputtedTime;
                        saveLocalDB(localDB);
                        await currentConn.sendMessage(from, { text: `⏱️ *تمت الجدولة بنجاح!* \n🔓 شادو هيفتح الجروب تلقائياً الساعة *${inputtedTime === '00:00' ? '12:00 منتصف الليل' : inputtedTime}* بتوقيت مصر.` }, { quoted: mek });
                    }
                    return true;
                }

                // المواعيد الوقتية
                if (/^(?:\.|\/)?(?:المواعيد|مواعيد|الموعيد|موعيد)\s*(?:الوقتية|الوقتيه|وقتية|وقتيه)$/i.test(normalizedBody)) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    const config = localDB.timedGroupControls?.[from];
                    await handleCommandTiming('📋');
                    if (!config || (!config.closeTime && !config.openTime)) {
                        await currentConn.sendMessage(from, { text: '📋 مفيش أي مواعيد مجدولة لقفل أو فتح هذا الجروب حالياً.' }, { quoted: mek });
                    } else {
                        let scheduleMsg = `📋 *مواعيد التحكم التلقائي بالجروب:* \n\n`;
                        scheduleMsg += config.closeTime ? `🔒 *ميعاد القفل اليومي:* ${config.closeTime}\n` : `🔒 *ميعاد القفل:* غير محدد\n`;
                        scheduleMsg += config.openTime ? `🔓 *ميعاد الفتح اليومي:* ${config.openTime}\n` : `🔓 *ميعاد الفتح:* غير محدد\n`;
                        scheduleMsg += `\n⏰ التوقيت المعتمد هو توقيت مصر المحلي الحالي.`;
                        await currentConn.sendMessage(from, { text: scheduleMsg }, { quoted: mek });
                    }
                    return true;
                }

                // إلغاء المواعيد الوقتية
                if (/^(?:\.|\/)?(?:الغاء|إلغاء|حذف|مسح|تعطيل|وقف|ايقاف|إيقاف)\s*(?:المواعيد|مواعيد|الموعيد|موعيد)?\s*(?:الوقتية|الوقتيه|وقتية|وقتيه)$/i.test(normalizedBody)) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    await handleCommandTiming('🗑️');
                    if (localDB.timedGroupControls && localDB.timedGroupControls[from]) {
                        delete localDB.timedGroupControls[from];
                        saveLocalDB(localDB);
                    }
                    await currentConn.sendMessage(from, { text: '🗑️ تم إلغاء وحذف كافة مواعيد القفل والفتح التلقائي للروم بنجاح!' }, { quoted: mek });
                    return true;
                }

                // رفع أدمن
                if ((normalizedBody.startsWith('رفع ادمن') || normalizedBody.startsWith('رفع مشرف') || normalizedBody.startsWith('ترقيه') || normalizedBody.startsWith('ترقية')) && !normalizedBody.includes('حج') && !normalizedBody.includes('تنبيه')) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (!isBotAdmin) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ البوت نفسه ليس مشرفاً (Admin) في هذه المجموعة! يجب ترقية البوت لمشرف أولاً ليتمكن من ترقية وتنزيل المشرفين. 🛡️' }, { quoted: mek });
                        return true;
                    }
                    let target = extractTarget(mek, body);
                    if (!target) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ منشن العضو أو رد على رسالته لترقيته مشرفاً!' }, { quoted: mek });
                        return true;
                    }
                    let targetNum = getCleanNumber(target);
                    const targetResolvedJid = await resolveGroupParticipantJid(currentConn, target, participants, localDB);
                    const targetResolvedClean = getCleanNumber(targetResolvedJid || target);

                    const targetParticipant = participants.find(p => {
                        const pId = getCleanNumber(p.id);
                        const pLid = getCleanNumber(p.lid);
                        const pPhone = getCleanNumber(p.phoneNumber || p.phone_number);
                        return (pId && (pId === targetNum || pId === targetResolvedClean)) ||
                               (pLid && (pLid === targetNum || pLid === targetResolvedClean)) ||
                               (pPhone && (pPhone === targetNum || pPhone === targetResolvedClean));
                    });

                    const isTargetAdmin = targetParticipant 
                        ? (targetParticipant.admin === 'admin' || targetParticipant.admin === 'superadmin')
                        : (groupAdminsSet.has(targetNum) || (targetResolvedClean && groupAdminsSet.has(targetResolvedClean)));

                    if (isTargetAdmin) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: `⚠️ العضو @${targetResolvedClean || targetNum} مشرف بالفعل في المجموعة! 🛡️`, mentions: [targetResolvedJid || target] }, { quoted: mek });
                        return true;
                    }
                    await handleCommandTiming('👑');

                    const candidatesToPromote = [targetResolvedJid, target].filter(Boolean);
                    const uniqueCandidates = [...new Set(candidatesToPromote)];
                    let success = false;
                    let lastErr = null;

                    for (const cand of uniqueCandidates) {
                        try {
                            const res = await currentConn.groupParticipantsUpdate(from, [cand], 'promote');
                            const st = res?.[0]?.status;
                            if (st === '200' || st === 200) {
                                success = true;
                                break;
                            } else if (st === '403' || st === 403) {
                                lastErr = 'bot_not_admin';
                                break;
                            } else if (st === '406' || st === 406) {
                                lastErr = 'already_admin';
                                break;
                            }
                        } catch (e) {
                            if (String(e).includes('not an admin') || String(e).includes('403')) {
                                lastErr = 'bot_not_admin';
                                break;
                            }
                        }
                    }

                    if (success) {
                        groupMetaCache.delete(from);
                        await currentConn.sendMessage(from, { text: `👑 *تمت الترقية بنجاح!* \nتم رفع @${targetResolvedClean || targetNum} مشرفاً في المجموعة. 🛡️`, mentions: [targetResolvedJid || target] }, { quoted: mek });
                    } else if (lastErr === 'bot_not_admin') {
                        await currentConn.sendMessage(from, { text: '❌ تعذر ترقية المشرف: البوت نفسه ليس لديه صلاحيات كافية كأدمن في المجموعة!' }, { quoted: mek });
                    } else if (lastErr === 'already_admin') {
                        await currentConn.sendMessage(from, { text: `⚠️ العضو @${targetResolvedClean || targetNum} مشرف بالفعل في المجموعة! 🛡️`, mentions: [targetResolvedJid || target] }, { quoted: mek });
                    } else {
                        await currentConn.sendMessage(from, { text: '❌ تعذر رفع المشرف. تأكد أن العضو موجود في الجروب وأن البوت مشرف ولديه الصلاحيات الكافية!' }, { quoted: mek });
                    }
                    return true;
                }

                // تنزيل أدمن (مع استبعاد روابط التحميل وأوامر التحميل مثل تنزيل https://...)
                const hasUrlInBody = /(https?:\/\/|www\.|\.com|\.net|\.org|youtu\.be|tiktok|insta|fb\.watch|x\.com)/i.test(body);
                const isExplicitDownloadMedia = /^تنزيل\s+(?:فيديو|صوت|اغني|مقطع|صوره|رابط|لينك|ملف)/i.test(normalizedBody);
                const isBareOrMentionDemote =
                    normalizedBody === 'تنزيل' ||
                    /^تنزيل(?:\s+@\d+)+$/i.test(normalizedBody) ||
                    (Boolean(mek.message?.extendedTextMessage?.contextInfo?.mentionedJid?.length) && /^تنزيل(?:\s+@|\s*$)/i.test(normalizedBody));
                const isExplicitAdminDemote =
                    normalizedBody.startsWith('نزل ادمن') ||
                    normalizedBody.startsWith('نزل مشرف') ||
                    normalizedBody.startsWith('تنزيل ادمن') ||
                    normalizedBody.startsWith('تنزيل مشرف') ||
                    normalizedBody.startsWith('سحب الاشراف');
                if ((isExplicitAdminDemote || (isBareOrMentionDemote && !hasUrlInBody && !isExplicitDownloadMedia)) && !normalizedBody.includes('حج') && !normalizedBody.includes('تنبيه')) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (!isBotAdmin) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ البوت نفسه ليس مشرفاً (Admin) في هذه المجموعة! يجب ترقية البوت لمشرف أولاً ليتمكن من تنزيل المشرفين. 🛡️' }, { quoted: mek });
                        return true;
                    }
                    let target = extractTarget(mek, body);
                    if (!target) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ منشن المشرف أو رد على رسالته لتنزيله!' }, { quoted: mek });
                        return true;
                    }
                    let targetNum = getCleanNumber(target);
                    const targetResolvedJid = await resolveGroupParticipantJid(currentConn, target, participants, localDB);
                    const targetResolvedClean = getCleanNumber(targetResolvedJid || target);

                    const targetSubOwnerProtected = isSubBot && (
                        (subAdminPhone && (targetNum === subAdminPhone || targetResolvedClean === subAdminPhone || localDB?.lidMap?.[targetNum] === subAdminPhone)) ||
                        (subAdminLid && (targetNum === subAdminLid || targetResolvedClean === subAdminLid)) ||
                        (subAdminJidClean && (targetNum === subAdminJidClean || targetResolvedClean === subAdminJidClean))
                    );
                    if (targetNum === ownerPhone || targetNum === ownerLid || targetResolvedClean === ownerPhone || localDB?.lidMap?.[targetNum] === ownerPhone || targetSubOwnerProtected) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ لا يمكنك تنزيل الحج شادو الأصلي أو مالك البوت! 👑🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (targetNum === groupCreatorRaw || targetResolvedClean === groupCreatorRaw) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ لا يمكنك تنزيل منشئ المجموعة!' }, { quoted: mek });
                        return true;
                    }

                    const targetParticipant = participants.find(p => {
                        const pId = getCleanNumber(p.id);
                        const pLid = getCleanNumber(p.lid);
                        const pPhone = getCleanNumber(p.phoneNumber || p.phone_number);
                        return (pId && (pId === targetNum || pId === targetResolvedClean)) ||
                               (pLid && (pLid === targetNum || pLid === targetResolvedClean)) ||
                               (pPhone && (pPhone === targetNum || pPhone === targetResolvedClean));
                    });

                    const isTargetAdmin = targetParticipant 
                        ? (targetParticipant.admin === 'admin' || targetParticipant.admin === 'superadmin')
                        : (groupAdminsSet.has(targetNum) || (targetResolvedClean && groupAdminsSet.has(targetResolvedClean)));

                    if (!isTargetAdmin) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: `⚠️ العضو @${targetResolvedClean || targetNum} ليس مشرفاً بالفعل في المجموعة! 📉`, mentions: [targetResolvedJid || target] }, { quoted: mek });
                        return true;
                    }
                    await handleCommandTiming('📉');

                    const candidatesToDemote = [targetResolvedJid, target].filter(Boolean);
                    const uniqueCandidates = [...new Set(candidatesToDemote)];
                    let success = false;
                    let lastErr = null;

                    for (const cand of uniqueCandidates) {
                        try {
                            const res = await currentConn.groupParticipantsUpdate(from, [cand], 'demote');
                            const st = res?.[0]?.status;
                            if (st === '200' || st === 200) {
                                success = true;
                                break;
                            } else if (st === '403' || st === 403) {
                                lastErr = 'bot_not_admin';
                                break;
                            }
                        } catch (e) {
                            if (String(e).includes('not an admin') || String(e).includes('403')) {
                                lastErr = 'bot_not_admin';
                                break;
                            }
                        }
                    }

                    if (success) {
                        groupMetaCache.delete(from);
                        await currentConn.sendMessage(from, { text: `📉 *تم تنزيل الرتبة بنجاح!* \nتم سحب الإشراف من @${targetResolvedClean || targetNum}.`, mentions: [targetResolvedJid || target] }, { quoted: mek });
                    } else if (lastErr === 'bot_not_admin') {
                        await currentConn.sendMessage(from, { text: '❌ تعذر تنزيل المشرف: البوت نفسه ليس لديه صلاحيات كافية كأدمن في المجموعة!' }, { quoted: mek });
                    } else {
                        await currentConn.sendMessage(from, { text: '❌ تعذر تنزيل المشرف. تأكد من صلاحيات البوت!' }, { quoted: mek });
                    }
                    return true;
                }

                // إضافة عضو إلى المجموعة (.ضيفف)
                if (normalizedBody.startsWith('.ضيفف') || normalizedBody.startsWith('!ضيفف') || normalizedBody.startsWith('/ضيفف') || normalizedBody.startsWith('ضيفف')) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (!isBotAdmin) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ يجب ترقية البوت لمشرف (Admin) في المجموعة أولاً ليتمكن من الإضافة! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    let target = extractTarget(mek, body);
                    if (!target) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ يرجى كتابة رقم الهاتف بعد الأمر أو منشن العضو أو الرد على رسالته!\nمثال: *.ضيفف 01129249396*' }, { quoted: mek });
                        return true;
                    }
                    let targetNum = getCleanNumber(target);
                    let targetJid = target.endsWith('@s.whatsapp.net') 
                        ? target 
                        : (target.endsWith('@lid') 
                            ? (localDB.lidMap?.[targetNum] ? `${localDB.lidMap[targetNum]}@s.whatsapp.net` : `${targetNum}@s.whatsapp.net`) 
                            : `${targetNum}@s.whatsapp.net`);

                    // تخزين طلب التأكيد مع تايمر 60 ثانية لحماية الأرقام من الحظر
                    const confirmAddKey = `${from}_${cleanSenderNum}`;
                    if (pendingAddConfirmations.has(confirmAddKey)) {
                        clearTimeout(pendingAddConfirmations.get(confirmAddKey).timer);
                    }
                    const timer = setTimeout(() => {
                        pendingAddConfirmations.delete(confirmAddKey);
                    }, 60000);

                    pendingAddConfirmations.set(confirmAddKey, {
                        targetJid,
                        targetNum,
                        timer
                    });

                    await handleCommandTiming('⚠️');
                    const warningMsg = 
                        `⚠️ *تحذير أمني هام قبل الإضافة!* 🚨\n\n` +
                        `هل أنت متأكد من رغبتك في استخدام أمر الإضافة للعضو: @${targetNum}؟\n\n` +
                        `💡 *تنبيه:* إضافة الأعضاء مباشرة عبر البوت قد تعرض رقم البوت أو رقمك للحظر إذا كان الرقم ضعيفاً أو جديداً!\n\n` +
                        `👉 رد بكلمة: *(نعم)* أو *(موافق)* للمتابعة وإضافته فوراً.\n` +
                        `👉 رد بكلمة: *(لا)* أو *(الغاء)* للتراجع وإلغاء العملية.\n` +
                        `⏱️ _ينتهي هذا الطلب تلقائياً خلال 60 ثانية._`;

                    await currentConn.sendMessage(from, { text: warningMsg, mentions: [targetJid] }, { quoted: mek });
                    return true;
                }

                // طرد عضو
                if (normalizedBody.startsWith('طرد') || normalizedBody.startsWith('اطرد') || normalizedBody.startsWith('كيك')) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (!isBotAdmin) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ البوت نفسه ليس مشرفاً (Admin) في المجموعة ولا يمكنه طرد الأعضاء! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    let target = extractTarget(mek, body);
                    if (!target) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ منشن العضو أو رد على رسالته لطرده من الجروب!' }, { quoted: mek });
                        return true;
                    }
                    let targetNum = getCleanNumber(target);
                    const targetResolvedJid = await resolveGroupParticipantJid(currentConn, target, participants, localDB);
                    const targetResolvedClean = getCleanNumber(targetResolvedJid || target);

                    const subCfg = currentConn.subBotConfig || {};
                    const isProtectedTarget = targetNum === ownerPhone || targetNum === ownerLid || targetResolvedClean === ownerPhone || localDB?.lidMap?.[targetNum] === ownerPhone || (isGroupCreator && (targetNum === groupCreatorRaw || targetResolvedClean === groupCreatorRaw)) || isUserInList(target, localDB.mainHajjUsers) || isUserInList(targetResolvedJid, localDB.mainHajjUsers) || (isSubBot && ((Array.isArray(subCfg.subMainHajjUsers) && (isUserInList(target, subCfg.subMainHajjUsers) || isUserInList(targetResolvedJid, subCfg.subMainHajjUsers))) || (Array.isArray(subCfg.subHajjUsers) && (isUserInList(target, subCfg.subHajjUsers) || isUserInList(targetResolvedJid, subCfg.subHajjUsers))) || (subAdminPhone && (targetNum === subAdminPhone || targetResolvedClean === subAdminPhone || localDB?.lidMap?.[targetNum] === subAdminPhone)) || (subAdminLid && (targetNum === subAdminLid || targetResolvedClean === subAdminLid))));
                    if (isProtectedTarget) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ لا يمكن طرد الحج شادو أو منشئ المجموعة أو الحجاج المعتمدين!' }, { quoted: mek });
                        return true;
                    }
                    await handleCommandTiming('👋');

                    const candidatesToRemove = [targetResolvedJid, target].filter(Boolean);
                    const uniqueCandidates = [...new Set(candidatesToRemove)];
                    let success = false;

                    for (const cand of uniqueCandidates) {
                        try {
                            const res = await currentConn.groupParticipantsUpdate(from, [cand], 'remove');
                            const st = res?.[0]?.status;
                            if (st === '200' || st === 200) {
                                success = true;
                                break;
                            }
                        } catch (e) {}
                    }

                    if (success) {
                        groupMetaCache.delete(from);
                        await currentConn.sendMessage(from, { text: `👋 *تم الطرد بنجاح!* \nمع السلامة يا @${targetResolvedClean || targetNum}، الجروب أنظف من غيرك. 🚪`, mentions: [targetResolvedJid || target] }, { quoted: mek });
                    } else {
                        await currentConn.sendMessage(from, { text: '❌ تعذر طرد العضو. تأكد أن البوت مشرف بالجروب ولديه الصلاحيات الكافية!' }, { quoted: mek });
                    }
                    return true;
                }

                // حذف رسالة
                if (['حذف', 'احذف', 'مسح', 'امسح', 'ديليت', 'delete'].includes(normalizedBody)) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    const ctxInfo = mek.message?.extendedTextMessage?.contextInfo;
                    if (!ctxInfo || !ctxInfo.stanzaId) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ رد على الرسالة التي تريد حذفها بكلمة (حذف)!' }, { quoted: mek });
                        return true;
                    }
                    try {
                        // 1. حذف الرسالة المقصودة (المشار إليها بالريبلاي)
                        await currentConn.sendMessage(from, {
                            delete: {
                                remoteJid: from,
                                fromMe: ctxInfo.participant ? (getCleanNumber(ctxInfo.participant) === getCleanNumber(currentConn.user?.id)) : false,
                                id: ctxInfo.stanzaId,
                                participant: ctxInfo.participant
                            }
                        });

                        // 2. حذف رسالة العضو التي تحتوي على كلمة (حذف / احذف) ليبقى الشات نظيفاً تماماً
                        await delay(300);
                        await currentConn.sendMessage(from, {
                            delete: {
                                remoteJid: from,
                                fromMe: Boolean(mek.key?.fromMe),
                                id: mek.key?.id,
                                participant: mek.key?.participant || sender
                            }
                        }).catch(() => {});
                    } catch (e) {
                        await currentConn.sendMessage(from, { text: '❌ تعذر حذف الرسالة. تأكد أن البوت مشرف بالجروب!' }, { quoted: mek });
                    }
                    return true;
                }

                // كتم عضو (حذف كل رسائله بالجروب فوراً وتلقائياً)
                const isMuteCmd = /^(?:\.|\/|!)?(?:كتم|اكتم)(?:\s|$)/i.test(normalizedBody);
                if (isMuteCmd) {
                    if (!isBotAdmin) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ البوت لازم يكون مشرف (أدمن) في الجروب عشان يقدر يكتم الأعضاء!' }, { quoted: mek });
                        return true;
                    }
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }

                    // 🤖 عزل الكتم بالاسم: التحقق هل أمر الكتم موجه لبوت آخر
                    let specifiedBotForMute = null;
                    for (const other of otherNames) {
                        const rx = new RegExp(`(?:^|\\s)(?:يا\\s+)?${other}(?:\\s|$)`, 'i');
                        if (rx.test(normalizedBody)) {
                            specifiedBotForMute = other;
                            break;
                        }
                    }
                    if (specifiedBotForMute) {
                        // الأمر موجه لبوت آخر بالاسم، هذا البوت لا يتدخل
                        return false;
                    }

                    // فحص هل تم توجيه الأمر لهذا البوت تحديداً
                    let isMuteDirectedToMe = false;
                    for (const my of cleanMyNames) {
                        const rx = new RegExp(`(?:^|\\s)(?:يا\\s+)?${my}(?:\\s|$)`, 'i');
                        if (rx.test(normalizedBody)) {
                            isMuteDirectedToMe = true;
                            break;
                        }
                    }

                    // إذا وجد البوت الأساسي متصلاً ونشطاً في نفس الروم ولم يحدد اسم، وكان البوت فرعياً، يترك الأمر للبوت الأساسي
                    const isMainBotActiveInThisRoom = participants.some(p => {
                        const pNum = getCleanNumber(p.id);
                        return pNum === mainBotNumber && global.conn && global.conn.user?.id;
                    });
                    if (!isMuteDirectedToMe && currentConn.isSubBot && isMainBotActiveInThisRoom) {
                        return false;
                    }

                    let target = extractTarget(mek, body);
                    if (!target) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ رد على رسالة العضو بكلمة (كتم) أو اعمله منشن لكتمه ومنعه من التحدث بالجروب!\n(مثال: كتم @العضو أو كتم شادو @العضو)' }, { quoted: mek });
                        return true;
                    }

                    const targetNum = getCleanNumber(target);
                    const isSubTargetProtected = isSubBot && (
                        (subAdminPhone && (targetNum === subAdminPhone || localDB?.lidMap?.[targetNum] === subAdminPhone)) ||
                        (subAdminLid && targetNum === subAdminLid) ||
                        isUserInList(target, subMainHajjList) ||
                        isUserInList(target, subAssistantHajjList)
                    );
                    if (targetNum === '201129249396' || target.includes('194961618301016') || localDB?.lidMap?.[targetNum] === ownerPhone || isUserInList(target, localDB.mainHajjUsers) || isUserInList(target, localDB.hajjUsers) || isSubTargetProtected) {
                        await handleCommandTiming('👑');
                        await currentConn.sendMessage(from, { text: '❌ عيب يا فنان.. لا يمكن كتم الحج شادو أو الحجاج المعتمدين!' }, { quoted: mek });
                        return true;
                    }

                    if (targetNum === myBotNum || target.includes(myBotNum)) {
                        await handleCommandTiming('🤖');
                        await currentConn.sendMessage(from, { text: '❌ ما ينفعش تكتم البوت يا فنان!' }, { quoted: mek });
                        return true;
                    }

                    if (targetNum === groupCreatorRaw) {
                        await handleCommandTiming('👑');
                        await currentConn.sendMessage(from, { text: '❌ لا يمكن كتم منشئ الجروب!' }, { quoted: mek });
                        return true;
                    }

                    // البحث عن العضو في قائمة المشاركين بالجروب لربط الـ Phone والـ LID بدقة
                    let foundParticipant = participants.find(p => {
                        const pId = getCleanNumber(p.id);
                        const pLid = getCleanNumber(p.lid);
                        const pPhone = getCleanNumber(p.phoneNumber);
                        return (pId && (pId === targetNum || p.id === target)) ||
                               (pLid && (pLid === targetNum || p.lid === target)) ||
                               (pPhone && pPhone === targetNum);
                    });

                    let phoneClean = '';
                    let lidClean = '';
                    if (foundParticipant) {
                        if (foundParticipant.id?.endsWith('@s.whatsapp.net')) phoneClean = getCleanNumber(foundParticipant.id);
                        else if (foundParticipant.id?.endsWith('@lid')) lidClean = getCleanNumber(foundParticipant.id);
                        if (foundParticipant.lid?.endsWith('@lid')) lidClean = getCleanNumber(foundParticipant.lid);
                        else if (foundParticipant.lid?.endsWith('@s.whatsapp.net')) phoneClean = getCleanNumber(foundParticipant.lid);
                        if (!phoneClean && foundParticipant.phoneNumber) phoneClean = getCleanNumber(foundParticipant.phoneNumber);
                    }

                    if (phoneClean && lidClean) {
                        if (!localDB.lidMap) localDB.lidMap = {};
                        localDB.lidMap[phoneClean] = lidClean;
                        localDB.lidMap[lidClean] = phoneClean;
                    }

                    const mappedTarget = localDB.lidMap?.[targetNum] || phoneClean || lidClean || '';

                    if (!localDB.mutedUsers) localDB.mutedUsers = {};
                    if (!localDB.mutedUsers[from]) localDB.mutedUsers[from] = [];

                    const alreadyMuted = localDB.mutedUsers[from].some(u => {
                        const cu = typeof u === 'object' ? (u.user || u.phone || u.lid) : getCleanNumber(u);
                        return cu === targetNum || 
                               (mappedTarget && cu === mappedTarget) || 
                               (phoneClean && cu === phoneClean) || 
                               (lidClean && cu === lidClean) || 
                               u === target;
                    });

                    const displayTarget = (phoneClean && phoneClean.length <= 13) ? phoneClean : targetNum;

                    if (alreadyMuted) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: `⚠️ العضو @${displayTarget} مكتوم بالفعل في هذا الجروب!`, mentions: [target] }, { quoted: mek });
                        return true;
                    }

                    // تنظيف أي كتم سابق لنفس العضو في هذا الجروب
                    localDB.mutedUsers[from] = localDB.mutedUsers[from].filter(u => {
                        let cu = typeof u === 'object' ? (u.user || u.phone || u.lid) : getCleanNumber(u);
                        return cu !== targetNum && (!phoneClean || cu !== phoneClean) && (!lidClean || cu !== lidClean);
                    });

                    // 🔇 حفظ الكتم مع بيانات البوت المسؤول تحديداً عن مسح رسائله
                    localDB.mutedUsers[from].push({
                        user: targetNum,
                        phone: phoneClean || targetNum,
                        lid: lidClean || '',
                        bot: myBotNum,
                        botName: botName || 'شادو',
                        time: Date.now()
                    });
                    saveLocalDB(localDB);

                    await handleCommandTiming('🔇');
                    await currentConn.sendMessage(from, {
                        text: `🔇 *تم كتم العضو @${displayTarget} بنجاح!* 🛑\n\n📌 *البوت المسؤول عن الحذف:* 🤖 *(${botName})*\nلن يستطيع التحدث في المجموعة، وأي رسالة سيرسلها سيقوم بوت (${botName}) بحذفها فوراً وتلقائياً.`,
                        mentions: [displayTarget.length > 13 ? `${displayTarget}@lid` : `${displayTarget}@s.whatsapp.net`, target]
                    }, { quoted: mek });
                    return true;
                }

                // فك كتم عضو
                const isUnmuteCmd = /^(?:\.|\/|!)?(?:فك\s*كتم|فك\s*الكتم|الغاء\s*كتم|إلغاء\s*كتم)(?:\s|$)/i.test(normalizedBody);
                if (isUnmuteCmd) {
                    if (!isBotAdmin) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ البوت لازم يكون مشرف (أدمن) في الجروب عشان يقدر يفك كتم الأعضاء!' }, { quoted: mek });
                        return true;
                    }
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }

                    // 🤖 عزل فك الكتم بالاسم: التحقق هل الأمر موجه لبوت آخر
                    let specifiedBotForUnmute = null;
                    for (const other of otherNames) {
                        const rx = new RegExp(`(?:^|\\s)(?:يا\\s+)?${other}(?:\\s|$)`, 'i');
                        if (rx.test(normalizedBody)) {
                            specifiedBotForUnmute = other;
                            break;
                        }
                    }
                    if (specifiedBotForUnmute) {
                        return false;
                    }

                    // فحص هل تم توجيه الأمر لهذا البوت تحديداً
                    let isUnmuteDirectedToMe = false;
                    for (const my of cleanMyNames) {
                        const rx = new RegExp(`(?:^|\\s)(?:يا\\s+)?${my}(?:\\s|$)`, 'i');
                        if (rx.test(normalizedBody)) {
                            isUnmuteDirectedToMe = true;
                            break;
                        }
                    }

                    // إذا وجد البوت الأساسي متصلاً ونشطاً في نفس الروم ولم يحدد اسم، وكان البوت فرعياً، يترك الأمر للبوت الأساسي
                    const isMainBotActiveInThisRoom = participants.some(p => {
                        const pNum = getCleanNumber(p.id);
                        return pNum === mainBotNumber && global.conn && global.conn.user?.id;
                    });
                    if (!isUnmuteDirectedToMe && currentConn.isSubBot && isMainBotActiveInThisRoom) {
                        return false;
                    }

                    let target = extractTarget(mek, body);
                    if (!target) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ رد على رسالة العضو بكلمة (فك كتم) أو اعمله منشن لفك الكتم عنه!\n(مثال: فك كتم @العضو أو فك كتم شادو @العضو)' }, { quoted: mek });
                        return true;
                    }

                    const targetNum = getCleanNumber(target);
                    let foundParticipant = participants.find(p => {
                        const pId = getCleanNumber(p.id);
                        const pLid = getCleanNumber(p.lid);
                        const pPhone = getCleanNumber(p.phoneNumber);
                        return (pId && (pId === targetNum || p.id === target)) ||
                               (pLid && (pLid === targetNum || p.lid === target)) ||
                               (pPhone && pPhone === targetNum);
                    });

                    let phoneClean = '';
                    let lidClean = '';
                    if (foundParticipant) {
                        if (foundParticipant.id?.endsWith('@s.whatsapp.net')) phoneClean = getCleanNumber(foundParticipant.id);
                        else if (foundParticipant.id?.endsWith('@lid')) lidClean = getCleanNumber(foundParticipant.id);
                        if (foundParticipant.lid?.endsWith('@lid')) lidClean = getCleanNumber(foundParticipant.lid);
                        else if (foundParticipant.lid?.endsWith('@s.whatsapp.net')) phoneClean = getCleanNumber(foundParticipant.lid);
                        if (!phoneClean && foundParticipant.phoneNumber) phoneClean = getCleanNumber(foundParticipant.phoneNumber);
                    }

                    const mappedTarget = localDB.lidMap?.[targetNum] || phoneClean || lidClean || '';

                    if (!localDB.mutedUsers || !localDB.mutedUsers[from]) {
                        await handleCommandTiming('ℹ️');
                        await currentConn.sendMessage(from, { text: `ℹ️ العضو @${targetNum} ليس مكتوماً في هذا الجروب!`, mentions: [target] }, { quoted: mek });
                        return true;
                    }

                    const targetsToRemove = new Set([targetNum, target, getCleanNumber(target)]);
                    if (mappedTarget) targetsToRemove.add(mappedTarget);
                    if (phoneClean) targetsToRemove.add(phoneClean);
                    if (lidClean) targetsToRemove.add(lidClean);
                    if (localDB.lidMap?.[targetNum]) targetsToRemove.add(localDB.lidMap[targetNum]);

                    const isMutedNow = localDB.mutedUsers[from].some(u => {
                        const cu = typeof u === 'object' ? (u.user || u.phone || u.lid) : getCleanNumber(u);
                        return targetsToRemove.has(cu) || targetsToRemove.has(u);
                    });

                    const displayTarget = (phoneClean && phoneClean.length <= 13) ? phoneClean : targetNum;

                    if (!isMutedNow) {
                        await handleCommandTiming('ℹ️');
                        await currentConn.sendMessage(from, { text: `ℹ️ العضو @${displayTarget} ليس مكتوماً في هذا الجروب!`, mentions: [target] }, { quoted: mek });
                        return true;
                    }

                    localDB.mutedUsers[from] = localDB.mutedUsers[from].filter(u => {
                        let cu = typeof u === 'object' ? (u.user || u.phone || u.lid) : getCleanNumber(u);
                        let uPhone = typeof u === 'object' ? u.phone : '';
                        let uLid = typeof u === 'object' ? u.lid : '';
                        return !targetsToRemove.has(cu) && (!uPhone || !targetsToRemove.has(uPhone)) && (!uLid || !targetsToRemove.has(uLid));
                    });
                    saveLocalDB(localDB);

                    await handleCommandTiming('🔊');
                    await currentConn.sendMessage(from, {
                        text: `🔊 *تم فك الكتم عن العضو @${displayTarget} بنجاح!* ✅\n\nيمكنه الآن التحدث وإرسال الرسائل في المجموعة بحرية.`,
                        mentions: [displayTarget.length > 13 ? `${displayTarget}@lid` : `${displayTarget}@s.whatsapp.net`, target]
                    }, { quoted: mek });
                    return true;
                }

                // عرض قائمة المكتومين بدون تكرار
                if (normalizedBody === 'المكتومين' || normalizedBody === 'قائمة المكتومين') {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    await handleCommandTiming('📋');
                    const rawList = localDB.mutedUsers?.[from] || [];
                    const uniquePeople = new Set();
                    const displayList = [];

                    for (const item of rawList) {
                        const clean = typeof item === 'object' ? (item.phone || item.user || item.lid) : getCleanNumber(item);
                        if (!clean) continue;
                        const mappedPhone = localDB.lidMap?.[clean] || '';
                        const bName = typeof item === 'object' ? (item.botName || 'شادو') : 'شادو';
                        // تفضيل رقم الهاتف على معرف الـ LID للعرض
                        const canonicalNum = (clean.length > 13 && mappedPhone && mappedPhone.length <= 13) ? mappedPhone : clean;

                        if (uniquePeople.has(canonicalNum) || (mappedPhone && uniquePeople.has(mappedPhone))) {
                            continue;
                        }

                        uniquePeople.add(canonicalNum);
                        if (mappedPhone) uniquePeople.add(mappedPhone);
                        displayList.push({ num: canonicalNum, botName: bName });
                    }

                    if (displayList.length === 0) {
                        await currentConn.sendMessage(from, { text: '✨ لا يوجد أي أعضاء مكتومين حالياً في هذا الجروب.' }, { quoted: mek });
                        return true;
                    }

                    let listText = `🔇 *قائمة الأعضاء المكتومين في الجروب (${displayList.length}):*\n\n`;
                    const mentions = [];
                    for (let i = 0; i < displayList.length; i++) {
                        const entry = displayList[i];
                        const num = entry.num;
                        const jid = num.length > 13 ? `${num}@lid` : `${num}@s.whatsapp.net`;
                        mentions.push(jid);
                        listText += `${i + 1}️⃣ @${num} ➔ 🤖 *(${entry.botName})*\n`;
                    }
                    listText += `\n💡 لفك كتم أي عضو اكتب: *(فك كتم @العضو)*`;
                    await currentConn.sendMessage(from, { text: listText, mentions }, { quoted: mek });
                    return true;
                }

                // 👁️‍🗨️ نظام مراقبة المشرفين الجدد (راقب / فك راقب / المراقبين) — للادمن والمشرفين والحج فقط
                if (normalizedBody === 'راقب' || normalizedBody.startsWith('راقب ')) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (!isBotAdmin) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '❌ البوت لازم يكون مشرف (أدمن) في الجروب عشان يقدر ينزّل المشرف المراقب تلقائياً لو نزل حد!' }, { quoted: mek });
                        return true;
                    }
                    const target = extractTarget(mek, body);
                    if (!target) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ رد على رسالة المشرف بكلمة *(راقب)* أو اعمله منشن لمراقبته!\n(مثال: *راقب @المشرف*)' }, { quoted: mek });
                        return true;
                    }
                    const targetNum = getCleanNumber(target);
                    if (targetNum === '201129249396' || target.includes('194961618301016') || localDB?.lidMap?.[targetNum] === ownerPhone) {
                        await handleCommandTiming('👑');
                        await currentConn.sendMessage(from, { text: '❌ لا يمكن مراقبة الحج شادو!' }, { quoted: mek });
                        return true;
                    }
                    if (targetNum === myBotNum || target.includes(myBotNum)) {
                        await handleCommandTiming('🤖');
                        await currentConn.sendMessage(from, { text: '❌ ما ينفعش تراقب البوت نفسه يا فنان!' }, { quoted: mek });
                        return true;
                    }
                    if (targetNum === groupCreatorRaw) {
                        await handleCommandTiming('👑');
                        await currentConn.sendMessage(from, { text: '❌ لا يمكن مراقبة منشئ الجروب لأن واتساب لا يسمح بتنزيله!' }, { quoted: mek });
                        return true;
                    }

                    const foundParticipant = participants.find(p => {
                        const pId = getCleanNumber(p.id);
                        const pLid = getCleanNumber(p.lid);
                        const pPhone = getCleanNumber(p.phoneNumber);
                        return (pId && (pId === targetNum || p.id === target)) ||
                               (pLid && (pLid === targetNum || p.lid === target)) ||
                               (pPhone && pPhone === targetNum);
                    });

                    let phoneClean = '';
                    let lidClean = '';
                    if (foundParticipant) {
                        if (foundParticipant.id?.endsWith('@s.whatsapp.net')) phoneClean = getCleanNumber(foundParticipant.id);
                        else if (foundParticipant.id?.endsWith('@lid')) lidClean = getCleanNumber(foundParticipant.id);
                        if (foundParticipant.lid?.endsWith('@lid')) lidClean = getCleanNumber(foundParticipant.lid);
                        else if (foundParticipant.lid?.endsWith('@s.whatsapp.net')) phoneClean = getCleanNumber(foundParticipant.lid);
                        if (!phoneClean && foundParticipant.phoneNumber) phoneClean = getCleanNumber(foundParticipant.phoneNumber);
                    }
                    if (phoneClean && lidClean) {
                        if (!localDB.lidMap) localDB.lidMap = {};
                        localDB.lidMap[phoneClean] = lidClean;
                        localDB.lidMap[lidClean] = phoneClean;
                    }

                    const mappedTarget = localDB.lidMap?.[targetNum] || phoneClean || lidClean || '';
                    const displayTarget = (phoneClean && phoneClean.length <= 13) ? phoneClean : targetNum;
                    const mentionJid = foundParticipant?.id || target;

                    if (!localDB.watchedAdmins) localDB.watchedAdmins = {};
                    if (!localDB.watchedAdmins[from]) localDB.watchedAdmins[from] = [];

                    const alreadyWatched = localDB.watchedAdmins[from].some(u => {
                        const vals = typeof u === 'object' ? [u.user, u.phone, u.lid, getCleanNumber(u.jid)] : [getCleanNumber(u)];
                        return vals.some(v => v && (v === targetNum || (mappedTarget && v === mappedTarget) || (phoneClean && v === phoneClean) || (lidClean && v === lidClean)));
                    });

                    if (alreadyWatched) {
                        await handleCommandTiming('👁️');
                        await currentConn.sendMessage(from, {
                            text: `👁️‍🗨️ المشرف @${displayTarget} تحت المراقبة بالفعل! لو نزل أي أدمن هينزل تلقائياً فوراً.`,
                            mentions: [mentionJid]
                        }, { quoted: mek });
                        return true;
                    }

                    localDB.watchedAdmins[from].push({
                        user: displayTarget,
                        phone: phoneClean,
                        lid: lidClean,
                        jid: mentionJid,
                        botName,
                        addedAt: Date.now()
                    });
                    saveLocalDB(localDB);
                    await handleCommandTiming('👁️');
                    await currentConn.sendMessage(from, {
                        text: `👁️‍🗨️ *تم تفعيل المراقبة على المشرف @${displayTarget} بنجاح!* 🛡️\n\n⚠️ لو قام بتنزيل أي أدمن في الجروب، هيقوم البوت بتنزيله فوراً والإعلان عنه داخل الجروب! 🚨\n💡 لإلغاء المراقبة عنه اكتب: *(فك راقب @${displayTarget})*`,
                        mentions: [mentionJid]
                    }, { quoted: mek });
                    return true;
                }

                // إلغاء مراقبة مشرف
                if (
                    normalizedBody === 'فك راقب' || normalizedBody.startsWith('فك راقب ') ||
                    normalizedBody === 'الغاء راقب' || normalizedBody.startsWith('الغاء راقب ') ||
                    normalizedBody === 'الغي راقب' || normalizedBody.startsWith('الغي راقب ') ||
                    normalizedBody === 'وقف راقب' || normalizedBody.startsWith('وقف راقب ')
                ) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    const target = extractTarget(mek, body);
                    if (!target) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ رد على رسالة المشرف بكلمة *(فك راقب)* أو اعمله منشن لإلغاء مراقبته!' }, { quoted: mek });
                        return true;
                    }
                    const targetNum = getCleanNumber(target);
                    const foundParticipant = participants.find(p => {
                        const pId = getCleanNumber(p.id);
                        const pLid = getCleanNumber(p.lid);
                        const pPhone = getCleanNumber(p.phoneNumber);
                        return (pId && (pId === targetNum || p.id === target)) ||
                               (pLid && (pLid === targetNum || p.lid === target)) ||
                               (pPhone && pPhone === targetNum);
                    });
                    const removeSet = new Set([
                        targetNum,
                        localDB.lidMap?.[targetNum],
                        getCleanNumber(foundParticipant?.id),
                        getCleanNumber(foundParticipant?.lid),
                        getCleanNumber(foundParticipant?.phoneNumber)
                    ].filter(Boolean));

                    const list = localDB.watchedAdmins?.[from] || [];
                    const beforeLen = list.length;
                    if (localDB.watchedAdmins?.[from]) {
                        localDB.watchedAdmins[from] = list.filter(u => {
                            const vals = typeof u === 'object' ? [u.user, u.phone, u.lid, getCleanNumber(u.jid)] : [getCleanNumber(u)];
                            return !vals.some(v => v && removeSet.has(v));
                        });
                        saveLocalDB(localDB);
                    }
                    const displayTarget = getCleanNumber(foundParticipant?.phoneNumber) || targetNum;
                    const mentionJid = foundParticipant?.id || target;
                    if ((localDB.watchedAdmins?.[from]?.length || 0) < beforeLen) {
                        await handleCommandTiming('✅');
                        await currentConn.sendMessage(from, {
                            text: `✅ *تم إلغاء المراقبة عن @${displayTarget} بنجاح!* 🛡️`,
                            mentions: [mentionJid]
                        }, { quoted: mek });
                    } else {
                        await handleCommandTiming('ℹ️');
                        await currentConn.sendMessage(from, {
                            text: `ℹ️ المشرف @${displayTarget} غير موجود في قائمة المراقبين حالياً.`,
                            mentions: [mentionJid]
                        }, { quoted: mek });
                    }
                    return true;
                }

                // عرض قائمة المشرفين المراقبين في الجروب
                if (normalizedBody === 'المراقبين' || normalizedBody === 'قائمة المراقبين') {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    await handleCommandTiming('📋');
                    const rawList = localDB.watchedAdmins?.[from] || [];
                    if (rawList.length === 0) {
                        await currentConn.sendMessage(from, { text: '✨ لا يوجد أي مشرفين تحت المراقبة حالياً في هذا الجروب.' }, { quoted: mek });
                        return true;
                    }
                    let listText = `👁️‍🗨️ *قائمة المشرفين تحت المراقبة في الجروب (${rawList.length}):*\n\n`;
                    const mentions = [];
                    for (let i = 0; i < rawList.length; i++) {
                        const entry = rawList[i];
                        const num = typeof entry === 'object' ? (entry.phone || entry.user || entry.lid) : getCleanNumber(entry);
                        if (!num) continue;
                        const jid = (typeof entry === 'object' && entry.jid) ? entry.jid : (num.length > 13 ? `${num}@lid` : `${num}@s.whatsapp.net`);
                        mentions.push(jid);
                        listText += `${i + 1}️⃣ @${num}\n`;
                    }
                    listText += `\n💡 لإلغاء مراقبة أي مشرف اكتب: *(فك راقب @المشرف)*`;
                    await currentConn.sendMessage(from, { text: listText, mentions }, { quoted: mek });
                    return true;
                }

                // حماية الجروب ضد التبنيد والتخريب ومسح الحالات
                const protPromptKey = `${myGlobalBotKey}_${from}_${cleanSenderNum}`;
                const protPromptExpires = pendingGroupProtectionPrompt.get(protPromptKey) || 0;
                const isProtectionReply = protPromptExpires > Date.now() && /^(?:تفعيل|تشغيل|فتح|ايقاف(?:\s*التشغيل)?|إيقاف(?:\s*التشغيل)?|تعطيل|قفل)$/i.test(normalizedBody);
                const isProtectionCmd = isProtectionReply ||
                    /^(?:تفعيل|تشغيل|فتح|ايقاف(?:\s*التشغيل)?|إيقاف(?:\s*التشغيل)?|تعطيل|قفل)?\s*(?:حماية|حمايه)\s*(?:الجروب|الجروبات|الروم|الرومات)(?:\s+(?:تشغيل|تفعيل|فتح|ايقاف(?:\s*التشغيل)?|إيقاف(?:\s*التشغيل)?|تعطيل|قفل))?$/i.test(normalizedBody) ||
                    normalizedBody.startsWith('حماية الجروب') || normalizedBody.startsWith('حمايه الجروب') ||
                    normalizedBody.startsWith('حماية الجروبات') || normalizedBody.startsWith('حمايه الجروبات') ||
                    normalizedBody.startsWith('ضد التبنيد') || normalizedBody.startsWith('حماية الروم') || normalizedBody.startsWith('حمايه الروم');

                if (isProtectionCmd) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (!localDB.groupProtection) localDB.groupProtection = {};
                    const botProtStorageKey = `${myGlobalBotKey}_${from}`;

                    const wantsDisableProt = /(?:^|\s)(?:ايقاف|إيقاف|تعطيل|قفل)(?:\s|$)/i.test(normalizedBody);
                    const wantsEnableProt = !wantsDisableProt && /(?:^|\s)(?:تشغيل|تفعيل|فتح)(?:\s|$)/i.test(normalizedBody);

                    if (wantsDisableProt) {
                        pendingGroupProtectionPrompt.delete(protPromptKey);
                        localDB.groupProtection[botProtStorageKey] = false;
                        saveLocalDB(localDB);

                        await handleCommandTiming('🔓');
                        await currentConn.sendMessage(from, { text: `🔓 *تم إيقاف وضع حماية الجروب على بوت (${botName}) فقط.*` }, { quoted: mek });
                        return true;
                    }

                    if (wantsEnableProt) {
                        pendingGroupProtectionPrompt.delete(protPromptKey);
                        localDB.groupProtection[botProtStorageKey] = true;
                        saveLocalDB(localDB);

                        // قفل تعديل معلومات الجروب للمشرفين فقط لمنع تغيير الاسم لألفاظ محظورة
                        try {
                            await currentConn.groupSettingUpdate(from, 'locked');
                        } catch (_) {}

                        await handleCommandTiming('🛡️');
                        const shieldMsg = 
                            `🛡️ *تم تفعيل درع حماية الجروب ضد التبنيد والتخريب بنجاح!* 🔒\n\n` +
                            `✅ *الإجراءات الأمنية المفعلة الآن:*\n` +
                            `• 🔒 *قفل معلومات الجروب:* تم قفل تعديل الاسم والوصف والصورة للمشرفين فقط لمنع أي مخرب من تغيير الاسم لكلمات محظورة تسبب حظر الجروب.\n` +
                            `• 📱 *مسح الحالات ومنشن الحالات:* الحذف الفوري لأي ستوري/حالة يتم مشاركتها أو منشنها بالجروب لمنع الإزعاج والإعلانات.\n` +
                            `• 📵 *منع ومسح جهات الاتصال:* الحذف الفوري لأي كارت جهة اتصال (Contact / vCard) يتم إرساله بالجروب لحماية الخصوصية.\n` +
                            `• 💣 *مكافحة الفيروسات والكراش:* الحذف الفوري لأي رسائل كراش أو فيروسات هبوط (Virtex/Crash Text) قد تتسبب في تبنيد الروم.\n` +
                            `• 🚫 *حماية مشددة ضد الروابط:* منع اللينكات وحذفها تلقائياً.\n` +
                            `• 👤 *مراقبة التخريب:* حماية الروم من الطرد العشوائي.\n\n` +
                            `✨ *الجروب الآن في أمان تام وتحت حماية بوت ${botName}!* 🛡️`;
                        await currentConn.sendMessage(from, { text: shieldMsg }, { quoted: mek });
                        return true;
                    }

                    // عرض الحالة + السماح بالرد مباشرة بـ (تفعيل) أو (ايقاف / ايقاف التشغيل) لمدة دقيقة
                    pendingGroupProtectionPrompt.set(protPromptKey, Date.now() + 60000);
                    const isProtected = Boolean(localDB.groupProtection[botProtStorageKey]);
                    await handleCommandTiming('🛡️');
                    const statusMsg = 
                        `🛡️ *نظام حماية الجروبات ضد التبنيد والتخريب* 🛡️\n\n` +
                        `📊 *الحالة الحالية في هذا الجروب:* ${isProtected ? 'مفعل ومحمي ✅' : 'معطل ❌'}\n\n` +
                        `📌 *للتحكم في الحماية:*\n` +
                        `• لتشغيل الحماية: *(حماية الجروب تفعيل)* أو رد بـ *(تفعيل)* 🛡️\n` +
                        `• لإيقاف الحماية: *(حماية الجروب ايقاف)* أو *(حماية الجروب ايقاف التشغيل)* أو رد بـ *(ايقاف)* 🔓\n\n` +
                        `💡 *الميزات:* مسح الحالات ومنشن الحالات تلقائياً + منع كروت الاتصال + منع الكراش والفيروسات + قفل معلومات الروم للمشرفين.`;
                    await currentConn.sendMessage(from, { text: statusMsg }, { quoted: mek });
                    return true;
                }

                // 🧹 [أمر تنضيف الروم / تنظيف الجروب - مسح رسائل الكراش وجهات الاتصال والحالات للمشرفين والحجاج والحج شادو فقط]
                if (/^(?:\.|\/|!)?(?:تنضيف|تنظيف|نضف|نظف)\s*(?:الروم|الجروب|المجموعه|المجموعة|الشات)$/i.test(normalizedBody)) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب والحجاج والحج شادو فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    if (!isBotAdmin) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '❌ البوت لازم يكون مشرف (أدمن) في الجروب عشان يقدر يمسح رسائل الكراش وجهات الاتصال!' }, { quoted: mek });
                        return true;
                    }
                    await handleCommandTiming('🧹');

                    let deletedCrash = 0;
                    let deletedContact = 0;
                    let deletedStatus = 0;
                    let deletedQuoted = 0;

                    // 1. لو المشرف عامل ريبلاي على رسالة كراش أو جهة اتصال يمسحها فوراً
                    const ctxClean = mek.message?.extendedTextMessage?.contextInfo;
                    if (ctxClean?.stanzaId) {
                        try {
                            await currentConn.sendMessage(from, {
                                delete: {
                                    remoteJid: from,
                                    fromMe: false,
                                    id: ctxClean.stanzaId,
                                    participant: ctxClean.participant
                                }
                            });
                            deletedQuoted++;
                        } catch (_) {}
                    }

                    // 2. مسح كل رسائل الكراش وجهات الاتصال والحالات المسجلة في هذا الجروب (حتى قبل الريستارت خلال 48 ساعة)
                    const nowClean = Date.now();
                    const trackedList = (recentGroupBadMsgs.get(from) || []).filter(item => (nowClean - (Number(item?.ts) || 0)) <= GROUP_BAD_MSGS_TTL_MS);
                    recentGroupBadMsgs.delete(from);
                    scheduleSaveGroupBadMsgs();
                    for (const item of trackedList) {
                        if (!item?.key?.id || item.key.id === ctxClean?.stanzaId) continue;
                        try {
                            await currentConn.sendMessage(from, { delete: item.key });
                            if (item.kind === 'crash') deletedCrash++;
                            else if (item.kind === 'contact') deletedContact++;
                            else deletedStatus++;
                            await delay(250);
                        } catch (_) {}
                    }

                    const totalDeleted = deletedCrash + deletedContact + deletedStatus + deletedQuoted;
                    // إرسال فاصل نظيف لإبعاد أي أثر للكراش عن شاشة الجروب + التقرير
                    const clearSpacer = '⠀\n'.repeat(18);
                    const reportText =
                        `${clearSpacer}` +
                        `🧹 *تم تنضيف الروم بنجاح!* 🛡️✨\n` +
                        `━━━━━━━━━━━━━━━━━━━━\n` +
                        `• 💣 رسائل كراش ممسوحة: *${deletedCrash}*\n` +
                        `• 📵 جهات اتصال ممسوحة: *${deletedContact}*\n` +
                        `• 📱 حالات/منشن حالات ممسوحة: *${deletedStatus}*\n` +
                        (deletedQuoted > 0 ? `• 🗑️ رسالة الريبلاي الممسوحة: *${deletedQuoted}*\n` : '') +
                        `• ✅ الإجمالي: *${totalDeleted}* رسالة مخالفة\n` +
                        `━━━━━━━━━━━━━━━━━━━━\n` +
                        `💡 *نصيحة:* فعّل *(حماية الجروب تفعيل)* لمسح أي كراش أو جهة اتصال تلقائياً في لحظتها!`;

                    await currentConn.sendMessage(from, { text: reportText }, { quoted: mek });
                    return true;
                }
                if (/^(لينك|اللينك|رابط|الرابط|لينك الجروب|اللينك الجروب|رابط الجروب|الرابط الجروب|لينك الروم|رابط الروم)$/i.test(normalizedBody)) {
                    await handleCommandTiming('🔗');
                    try {
                        let code = await currentConn.groupInviteCode(from);
                        await currentConn.sendMessage(from, { text: `🔗 *رابط دعوة الجروب:* \nhttps://chat.whatsapp.com/${code}` }, { quoted: mek });
                    } catch (e) {
                        await currentConn.sendMessage(from, { text: '❌ تعذر استخراج الرابط. تأكد أن البوت مشرف بالجروب!' }, { quoted: mek });
                    }
                    return true;
                }

                // معلومات الجروب
                if (['معلومات الجروب', 'تفاصيل الجروب', 'معلومات الروم', 'تفاصيل الروم'].includes(normalizedBody)) {
                    await handleCommandTiming('📋');
                    let subject = groupMetadata?.subject || 'بدون اسم';
                    let desc = groupMetadata?.desc || 'لا يوجد وصف حالياً';
                    let membersCount = participants.length;
                    let actualAdminsList = participants.filter(p => p.admin === 'admin' || p.admin === 'superadmin');
                    let adminsCount = actualAdminsList.length;
                    let isLocked = !!groupMetadata?.announce;
                    const infoBotKey = currentConn.isSubBot ? (cleanPhoneNumber(currentConn.subBotConfig?.phone || currentConn.user?.id) || 'sub') : 'main_bot';
                    let isWelcome = !isWelcomeDisabledForBot(from, infoBotKey, localDB);
                    let isMuslim = !isMuslimDisabledForBot(from, infoBotKey, localDB);
                    let infoText = `╭━━━〔 📋 *معلومات الجروب* 〕━━━╮\n\n` +
                                   `🏷️ *اسم الجروب:* ${subject}\n` +
                                   `👥 *عدد الأعضاء:* ${membersCount} عضو\n` +
                                   `🛡️ *عدد المشرفين:* ${adminsCount} مشرف\n` +
                                   `🔒 *حالة الإرسال:* ${isLocked ? 'مقفول للمشرفين فقط 🔒' : 'مفتوح للجميع 🔓'}\n` +
                                   `👋 *الترحيب التلقائي:* ${isWelcome ? 'مفعل ✅' : 'معطل ❌'}\n` +
                                   `🕌 *الأذكار والأذان:* ${isMuslim ? 'مفعل 🕌' : 'معطل 🛑'}\n\n` +
                                   `📝 *الوصف:* \n${desc}\n` +
                                   `╰━━━━━━━━━━━━━━━━━━━━╯`;
                    await currentConn.sendMessage(from, { text: infoText }, { quoted: mek });
                    return true;
                }

                // عدد الناس
                if (normalizedBody === 'عدد الناس' || normalizedBody === 'العدد' || normalizedBody === 'عدد الاعضاء') {
                    await handleCommandTiming('📊');
                    let count = participants.length;
                    await currentConn.sendMessage(from, { text: `📊 *عدد الناس المتواجدين في الروم حالياً هو:* ${count} عضو ✨` }, { quoted: mek });
                    return true;
                }

                // منشن مخفي (تنبيه جميع الأعضاء دون إظهار أرقامهم في الرسالة)
                if (normalizedBody.startsWith('منشن مخفي') || normalizedBody.startsWith('تاغ مخفي') || normalizedBody.startsWith('تاج مخفي') || normalizedBody.startsWith('مخفي') || normalizedBody.startsWith('تنبيه مخفي')) {
                    await handleCommandTiming('👻');
                    let customMsg = body.replace(/^[./#!]+/, '').replace(/^(منشن\s*مخفي|تاغ\s*مخفي|تاج\s*مخفي|مخفي|تنبيه\s*مخفي)\s*/i, '').trim();
                    let mentionsList = participants.map(p => p.id).filter(Boolean);
                    let ghostText = customMsg 
                        ? `👻 *[ تنبيه مخفي للجميع ]* 🔔\n\n${customMsg}`
                        : `👻 *[ تنبيه لجميع أعضاء الروم ]* 🔔`;

                    await currentConn.sendMessage(from, { text: ghostText, mentions: mentionsList }, { quoted: mek });
                    return true;
                }

                // منشن جماعي ظاهر
                if (normalizedBody.startsWith('منشن') || normalizedBody.startsWith('تاغ') || normalizedBody.startsWith('تاج')) {
                    await handleCommandTiming('📢');
                    let customMsg = body.replace(/^[./#!]+/, '').replace(/^(منشن|تاغ|تاج)\s*/i, '').trim();
                    let mentionsList = participants.map(p => p.id).filter(Boolean);
                    let tagText = `📢 *منشن جماعي لجميع الأعضاء:* 📢\n`;
                    if (customMsg) tagText += `\n💬 *الرسالة:* ${customMsg}\n`;
                    tagText += `\n` + participants.map(p => `@${getCleanNumber(p.id)}`).join(' ');

                    await currentConn.sendMessage(from, { text: tagText, mentions: mentionsList }, { quoted: mek });
                    return true;
                }

                // قبول طلبات الانضمام لأرقام مصرية فقط (+20)
                const isEgyptianJoinCmd = /^(?:\.|\/)?(اقبل|قبول)\s*(?:الطلبات|طلبات)\s*(?:مصري[هةين]*|مصر)(?:\s|$|\d)/i.test(normalizedBody);

                if (isEgyptianJoinCmd) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    let countMatch = normalizedBody.match(/\d+/);
                    let countArg = countMatch ? parseInt(countMatch[0], 10) : 50;
                    stopRequestsControl[from] = false;
                    await handleCommandTiming('🇪🇬');

                    try {
                        let requests = await currentConn.groupRequestParticipantsList(from);
                        if (!requests || requests.length === 0) {
                            await currentConn.sendMessage(from, { text: '📋 لا توجد أي طلبات انضمام معلقة في الجروب حالياً.' }, { quoted: mek });
                            return true;
                        }

                        // تصفية أرقام مصر (+20) سواء بالأرقام المباشرة أو بمعرفات الـ LID
                        let egyptianRequests = [];
                        for (let req of requests) {
                            const isEg = await isEgyptianParticipant(req, currentConn);
                            if (isEg) {
                                egyptianRequests.push(req);
                            }
                        }

                        if (egyptianRequests.length === 0) {
                            await currentConn.sendMessage(from, { 
                                text: `📋 تم فحص [ ${requests.length} ] طلب انضمام معلق، ولكن لم يتم العثور على أي أرقام مصرية (+20) بين الطلبات المعلقة! 🇪🇬` 
                            }, { quoted: mek });
                            return true;
                        }

                        let toAccept = egyptianRequests.slice(0, countArg);
                        await currentConn.sendMessage(from, { 
                            text: `🇪🇬 *جاري قبول [ ${toAccept.length} ] طلب انضمام مصري (+20)* من أصل [ ${egyptianRequests.length} ] طلب مصري معلق..\n\n` +
                                  `🛑 اكتب *(وقف طلبات)* للإلغاء في أي وقت.` 
                        }, { quoted: mek });

                        let acceptedCount = 0;
                        for (let req of toAccept) {
                            if (stopRequestsControl[from]) break;
                            try {
                                await currentConn.groupRequestParticipantsUpdate(from, [req.jid], 'approve');
                                acceptedCount++;
                                await delay(1500);
                            } catch (e) {}
                        }

                        await currentConn.sendMessage(from, { 
                            text: `✅ *تم قبول [ ${acceptedCount} ] عضو بأرقام مصرية (+20) بنجاح في الجروب!* 🇪🇬🎉` 
                        }, { quoted: mek });
                    } catch (e) {
                        const errMsg = e?.message || '';
                        if (errMsg.includes('forbidden') || e?.output?.statusCode === 403) {
                            await currentConn.sendMessage(from, { 
                                text: `❌ *تعذر قبول الطلبات (Forbidden 403):*\n\n` +
                                      `1️⃣ تأكد من ترقية البوت لمشرف (Admin) في الجروب.\n` +
                                      `2️⃣ تأكد من تفعيل خيار *(الموافقة على الأعضاء الجدد / Approve new participants)* في إعدادات الجروب على واتساب.` 
                            }, { quoted: mek });
                        } else {
                            await currentConn.sendMessage(from, { 
                                text: `❌ حدث خطأ في معالجة طلبات الانضمام: ${errMsg || 'تأكد من صلاحيات البوت'}` 
                            }, { quoted: mek });
                        }
                    }
                    return true;
                }

                // قبول طلبات الانضمام العامة
                const isGeneralJoinCmd = !isEgyptianJoinCmd && /^(?:\.|\/)?(اقبل|قبول)\s*(?:الطلبات|طلبات)(?:\s|$|\d)/i.test(normalizedBody);
                if (isGeneralJoinCmd) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    let countArg = parseInt(normalizedBody.replace(/[^0-9]/g, '')) || 50;
                    stopRequestsControl[from] = false;
                    await handleCommandTiming('⏳');

                    try {
                        let requests = await currentConn.groupRequestParticipantsList(from);
                        if (!requests || requests.length === 0) {
                            await currentConn.sendMessage(from, { text: '📋 لا توجد أي طلبات انضمام معلقة في الجروب حالياً.' }, { quoted: mek });
                            return true;
                        }

                        let toAccept = requests.slice(0, countArg);
                        await currentConn.sendMessage(from, { text: `⏳ جاري قبول [ ${toAccept.length} ] طلب انضمام.. اكتب (وقف طلبات) للإلغاء في أي وقت.` }, { quoted: mek });

                        let acceptedCount = 0;
                        for (let req of toAccept) {
                            if (stopRequestsControl[from]) break;
                            try {
                                await currentConn.groupRequestParticipantsUpdate(from, [req.jid], 'approve');
                                acceptedCount++;
                                await delay(1500);
                            } catch (e) {}
                        }

                        await currentConn.sendMessage(from, { text: `✅ تم قبول [ ${acceptedCount} ] عضو بنجاح في الجروب! 🎉` }, { quoted: mek });
                    } catch (e) {
                        const errMsg = e?.message || '';
                        if (errMsg.includes('forbidden') || e?.output?.statusCode === 403) {
                            await currentConn.sendMessage(from, { 
                                text: `❌ *تعذر قبول الطلبات (Forbidden 403):*\n\n` +
                                      `1️⃣ تأكد من ترقية البوت لمشرف (Admin) في الجروب.\n` +
                                      `2️⃣ تأكد من تفعيل خيار *(الموافقة على الأعضاء الجدد / Approve new participants)* في إعدادات الجروب.` 
                            }, { quoted: mek });
                        } else {
                            await currentConn.sendMessage(from, { text: `❌ حدث خطأ في معالجة طلبات الانضمام: ${errMsg || 'تأكد من صلاحيات البوت'}` }, { quoted: mek });
                        }
                    }
                    return true;
                }

                // إيقاف قبول الطلبات
                const isStopJoinCmd = /^(?:\.|\/)?(وقف|ايقاف|إيقاف|الغاء|إلغاء)\s*(?:الطلبات|طلبات)$/i.test(normalizedBody);
                if (isStopJoinCmd) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }
                    stopRequestsControl[from] = true;
                    await handleCommandTiming('🛑');
                    await currentConn.sendMessage(from, { text: '🛑 تم إيقاف عملية قبول الطلبات الجارية بنجاح!' }, { quoted: mek });
                    return true;
                }

                // 🕵️‍♂️ معرفة آخر مسؤول قبل أو رفض طلبات الانضمام (لاست ركوست) + الفلترة بالوقت (قبل ساعة / من كذا لـ كذا) - للحج والأدمن فقط
                const lrPromptKey = `${myGlobalBotKey}_${from}_${cleanSenderNum}`;
                const pendingPrompt = pendingLastRequestRangePrompt.get(lrPromptKey);
                if (pendingPrompt && pendingPrompt.expiresAt > Date.now() && isActualRoomAdminOrOwner) {
                    const explicitRange = parseTimeRangeFromText(normalizedBody);
                    const replyMeridiem = parseMeridiemToken(normalizedBody);
                    if (explicitRange || replyMeridiem) {
                        const startHourRaw = explicitRange ? explicitRange.startHour : pendingPrompt.startHour;
                        const startMin = explicitRange ? explicitRange.startMin : pendingPrompt.startMin;
                        const endHourRaw = explicitRange ? explicitRange.endHour : pendingPrompt.endHour;
                        const endMin = explicitRange ? explicitRange.endMin : pendingPrompt.endMin;
                        const startMer = explicitRange ? (explicitRange.startMeridiem || replyMeridiem) : (pendingPrompt.startMeridiem || replyMeridiem);
                        const endMer = explicitRange ? (explicitRange.endMeridiem || replyMeridiem) : (pendingPrompt.endMeridiem || replyMeridiem);

                        if (startMer && endMer) {
                            pendingLastRequestRangePrompt.delete(lrPromptKey);
                            await handleCommandTiming('🕵️‍♂️');
                            const logs = Array.isArray(localDB.joinRequestLogs?.[from]) ? localDB.joinRequestLogs[from] : [];
                            const report = buildCairoRangeReport(logs, startHourRaw, startMin, startMer, endHourRaw, endMin, endMer);
                            await currentConn.sendMessage(from, { text: report.text, mentions: report.mentions }, { quoted: mek });
                            return true;
                        }
                    }
                }

                const lastRequestMatch = normalizedBody.match(/^(?:\.|\/|!)?(?:لاست\s*ركوست|لاست\s*ريكوست|لايت\s*ركوست|لايت\s*ريكوست|اخر\s*ركوست|آخر\s*ركوست|اخر\s*ريكوست|آخر\s*ريكوست|last\s*request)(?:\s+(.+))?$/i);
                if (lastRequestMatch) {
                    if (!isActualRoomAdminOrOwner) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص لمشرفين الجروب وللحج فقط! 🛡️' }, { quoted: mek });
                        return true;
                    }

                    const argsRaw = (lastRequestMatch[1] || '').trim();
                    const logs = Array.isArray(localDB.joinRequestLogs?.[from]) ? localDB.joinRequestLogs[from] : [];

                    // 1️⃣ لو حدد مدة نسبية (مثال: لاست ركوست قبل ساعه / قبل 30 دقيقه)
                    if (argsRaw) {
                        const rel = parseRelativeDurationMs(argsRaw);
                        if (rel) {
                            await handleCommandTiming('🕵️‍♂️');
                            const cutoff = Date.now() - rel.ms;
                            const filtered = logs.filter(e => (e.timestamp || 0) >= cutoff);
                            const report = buildJoinRequestRangeMessage(filtered, `سجل الركوستات خلال آخر ${rel.label}`);
                            await currentConn.sendMessage(from, { text: report.text, mentions: report.mentions }, { quoted: mek });
                            return true;
                        }

                        // 2️⃣ لو حدد نطاق وقت (مثال: لاست ركوست من 5 لي 7)
                        const range = parseTimeRangeFromText(argsRaw);
                        if (range) {
                            if (!range.startMeridiem || !range.endMeridiem) {
                                pendingLastRequestRangePrompt.set(lrPromptKey, {
                                    ...range,
                                    expiresAt: Date.now() + 120000
                                });
                                await handleCommandTiming('⏰');
                                await currentConn.sendMessage(from, {
                                    text: `⏰ تقصد الوقت ده (من ${range.startHour}${range.startMin ? ':' + String(range.startMin).padStart(2, '0') : ''} إلى ${range.endHour}${range.endMin ? ':' + String(range.endMin).padStart(2, '0') : ''}) **PM (مساءً 🌙)** ولا **AM (صباحاً ☀️)**؟\n\n` +
                                          `📌 *للتوضيح:*\n` +
                                          `• *PM* = مساءً (من الظهر لحد بليل) 🌙\n` +
                                          `• *AM* = صباحاً (من نص الليل لحد الظهر) ☀️\n\n` +
                                          `👇 رد بـ *PM* أو *AM* (أو *مساء* / *صباحا*) وهجيبلك كل اللي اتقبل واترفض ومين قبلهم فوراً!\n` +
                                          `💡 ولو البداية والنهاية مختلفين اكتب مثلاً: \`من 11 am لي 2 pm\``
                                }, { quoted: mek });
                                return true;
                            }

                            await handleCommandTiming('🕵️‍♂️');
                            const report = buildCairoRangeReport(logs, range.startHour, range.startMin, range.startMeridiem, range.endHour, range.endMin, range.endMeridiem);
                            await currentConn.sendMessage(from, { text: report.text, mentions: report.mentions }, { quoted: mek });
                            return true;
                        }
                    }

                    // 3️⃣ بدون تحديد وقت: عرض آخر قبول أو رفض مسجل
                    await handleCommandTiming('🕵️‍♂️');
                    const lastAction = localDB.lastJoinRequestAction?.[from] || (logs.length > 0 ? logs[logs.length - 1] : null) || localDB.lastAcceptedRequest?.[from];
                    if (!lastAction || (!lastAction.authorDisplayNum && !lastAction.authorJid && !lastAction.authorLid)) {
                        await currentConn.sendMessage(from, { text: '📋 لم يتم تسجيل أي قبول أو رفض لطلبات الانضمام في هذا الجروب منذ تشغيل البوت حتى الآن.' }, { quoted: mek });
                        return true;
                    }
                    const isRejected = lastAction.type === 'rejected';
                    const mentions = [];
                    if (lastAction.authorJid) mentions.push(lastAction.authorJid);
                    if (lastAction.authorLid && lastAction.authorLid !== lastAction.authorJid) mentions.push(lastAction.authorLid);

                    const rawMembers = Array.isArray(lastAction.members) ? lastAction.members : (Array.isArray(lastAction.acceptedMembers) ? lastAction.acceptedMembers : []);
                    const membersLines = [];
                    for (const m of rawMembers.slice(0, 10)) {
                        const mNum = m?.num || '';
                        if (mNum) membersLines.push(`@${mNum}`);
                        if (m?.jid) mentions.push(m.jid);
                        if (m?.lid && m.lid !== m.jid) mentions.push(m.lid);
                    }
                    const extraCount = rawMembers.length > 10 ? ` (+${rawMembers.length - 10} آخرين)` : '';
                    const timeStr = (lastAction.timestamp || lastAction.acceptedAt)
                        ? formatCairoTime12h(lastAction.timestamp || lastAction.acceptedAt)
                        : (lastAction.timeFormatted || lastAction.acceptedAtFormatted || 'غير مسجل');

                    const replyText =
                        `╭━━━〔 🕵️‍♂️ *${isRejected ? 'آخر رفض طلب انضمام' : 'آخر قبول طلب انضمام'}* 〕━━━╮\n\n` +
                        `📌 *الحالة:* ${isRejected ? 'مرفوض ❌' : 'مقبول ✅'}\n` +
                        `🛡️ *المسؤول اللي ${isRejected ? 'رفض' : 'قبل'} الركوست:* @${lastAction.authorDisplayNum || getCleanNumber(lastAction.authorJid || lastAction.authorLid)}\n` +
                        (lastAction.authorName ? `🏷️ *الاسم:* ${lastAction.authorName}\n` : '') +
                        (membersLines.length > 0 ? `👤 *العضو:* ${membersLines.join('، ')}${extraCount}\n` : '') +
                        `⏰ *التوقيت:* ${timeStr}\n\n` +
                        `╰━━━━━━━━━━━━━━━━━━━━━━╯`;

                    await currentConn.sendMessage(from, {
                        text: replyText,
                        mentions: [...new Set(mentions.filter(Boolean))]
                    }, { quoted: mek });
                    return true;
                }

                // =========================================================================
                // ⚠️ 6️⃣ [نظام التنبيهات والأدمن المعين]
                // =========================================================================
                // فحص تنبيهاتي الشخصية (لكل الأعضاء)
                if (['تنبيهاتي', 'انذاراتي', 'تحذيراتي', 'كم تنبيهاتي', 'كم انذاراتي'].includes(normalizedBody)) {
                    await handleCommandTiming('📊');
                    let myWarns = localDB.warns?.[from]?.[cleanSenderNum] || 0;
                    let msgWarns = `📊 *سجل تنبيهاتك في هذا الجروب:* \n\n` +
                                   `👤 الحساب: @${cleanSenderNum}\n` +
                                   `⚠️ عدد التنبيهات: [ ${myWarns}/4 ]\n\n` +
                                   (myWarns === 0 ? `✨ عاش يا نجم! سجلك نظيف 100% ومفيش أي مخالفات.` : `⚠️ احترس يا غالي، عند وصولك لـ 4 تنبيهات بيتم طردك تلقائياً! 🚪`);
                    await currentConn.sendMessage(from, { text: msgWarns, mentions: [sender] }, { quoted: mek });
                    return true;
                }

                // إعطاء تنبيه
                if (isWarnAdmin && (normalizedBody.startsWith('تنبيه') || normalizedBody.startsWith('انذار') || normalizedBody.startsWith('إنذار') || normalizedBody.startsWith('تحذير'))) {
                    let target = extractTarget(mek, body);
                    if (!target) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ منشن العضو أو رد على رسالته لإعطائه تنبيهاً!' }, { quoted: mek });
                        return true;
                    }
                    let targetNum = getCleanNumber(target);
                    if (targetNum === ownerPhone || targetNum === ownerLid) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هوب هوب يا فنان! ده الحج شادو الأصلي صاحب البوت ومحدش يقدر يديله أي تنبيه نهائياً! 👑🛡️' }, { quoted: mek });
                        return true;
                    }
                    const isSubTargetProtected = isSubBot && (
                        (subAdminPhone && (targetNum === subAdminPhone || localDB?.lidMap?.[targetNum] === subAdminPhone)) ||
                        (subAdminLid && targetNum === subAdminLid) ||
                        isUserInList(target, subMainHajjList) ||
                        isUserInList(target, subAssistantHajjList)
                    );
                    if (targetNum === groupCreatorRaw || localDB?.lidMap?.[targetNum] === ownerPhone || isUserInList(target, localDB.mainHajjUsers) || isUserInList(target, localDB.hajjUsers) || isSubTargetProtected) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ لا يمكن توجيه تنبيه للحجاج أو المشرفين!' }, { quoted: mek });
                        return true;
                    }

                    if (!localDB.warns) localDB.warns = {};
                    if (!localDB.warns[from]) localDB.warns[from] = {};
                    let currentWarns = (localDB.warns[from][targetNum] || 0) + 1;
                    localDB.warns[from][targetNum] = currentWarns;
                    saveLocalDB(localDB);

                    await handleCommandTiming('⚠️');
                    if (currentWarns >= 4) {
                        delete localDB.warns[from][targetNum];
                        saveLocalDB(localDB);
                        try {
                            await currentConn.groupParticipantsUpdate(from, [target], 'remove');
                            groupMetaCache.delete(from);
                            await currentConn.sendMessage(from, {
                                text: `🚨 *وصلت 4 تنبيهات!* \nتم طرد @${targetNum} تلقائياً لمخالفة قوانين المجموعة! 🚪`,
                                mentions: [target]
                            }, { quoted: mek });
                        } catch (e) {
                            await currentConn.sendMessage(from, {
                                text: `🚨 العضو @${targetNum} وصل 4 تنبيهات وتوجب طرده، يرجى من المشرفين طرده!`,
                                mentions: [target]
                            }, { quoted: mek });
                        }
                    } else {
                        await currentConn.sendMessage(from, {
                            text: `⚠️ *تنبيه رسمي للمخالفة!* \n👤 العضو: @${targetNum}\n📊 عدد التنبيهات: [ ${currentWarns}/4 ]\n💡 عند الوصول إلى 4 تنبيهات سيتم طردك تلقائياً!`,
                            mentions: [target]
                        }, { quoted: mek });
                    }
                    return true;
                }

                // تصفير وإلغاء التنبيهات
                if (normalizedBody.startsWith('الغي التنبيهات') || normalizedBody.startsWith('الغاء التنبيهات') || normalizedBody.startsWith('صفر التنبيهات') || normalizedBody.startsWith('تصفير التنبيهات') || normalizedBody.startsWith('حذف التنبيهات') || normalizedBody.startsWith('مسح التنبيهات') || normalizedBody.startsWith('الغي الانذارات') || normalizedBody.startsWith('صفر الانذارات') || normalizedBody.startsWith('حذف الانذارات')) {
                    const canManageWarn = isAbsoluteOwner || (currentConn.isSubBot && isSubBotOwner);
                    if (!canManageWarn) {
                        if (isGroup) return true;
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                        return true;
                    }
                    let target = extractTarget(mek, body);
                    if (!target) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: '⚠️ منشن العضو أو رد على رسالته لتصفير تنبيهاته!' }, { quoted: mek });
                        return true;
                    }
                    let targetNum = getCleanNumber(target);
                    if (!localDB.warns?.[from]?.[targetNum]) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, { text: `⚠️ العضو @${targetNum} ليس لديه أي تنبيهات بالفعل! عداده (0/4).`, mentions: [target] }, { quoted: mek });
                        return true;
                    }
                    delete localDB.warns[from][targetNum];
                    saveLocalDB(localDB);
                    await handleCommandTiming('✅');
                    await currentConn.sendMessage(from, { text: `✅ تم تصفير جميع تنبيهات العضو @${targetNum} بنجاح! عدادك الآن (0/4).`, mentions: [target] }, { quoted: mek });
                    return true;
                }
            }

            // =========================================================================
            // 👑 7️⃣ [أوامر الحج الأصلي والإدارة العليا - للحج شادو الأصلي فقط]
            // =========================================================================
            // رفع أدمن تنبيه
            if (normalizedBody.startsWith('رفع تنبيه') || normalizedBody.startsWith('ترقية تنبيه')) {
                const canManageWarn = isAbsoluteOwner || (currentConn.isSubBot && isSubBotOwner);
                if (!canManageWarn) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                    return true;
                }
                let target = extractTarget(mek, body);
                if (!target) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: '⚠️ منشن العضو أو رد على رسالته لترقيته أدمن تنبيه!' }, { quoted: mek });
                    return true;
                }
                let targetNum = getCleanNumber(target);
                if (localDB.warnGivers?.[from]?.[targetNum]) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: `⚠️ العضو @${targetNum} أدمن تنبيه بالفعل في هذا الجروب! 🛡️`, mentions: [target] }, { quoted: mek });
                    return true;
                }
                if (!localDB.warnGivers) localDB.warnGivers = {};
                if (!localDB.warnGivers[from]) localDB.warnGivers[from] = {};
                localDB.warnGivers[from][targetNum] = cleanSenderNum;
                saveLocalDB(localDB);

                await handleCommandTiming('🛡️');
                await currentConn.sendMessage(from, { text: `🛡️ *أمر ملكي من الحج:* \nتم ترقية @${targetNum} إلى رتبة [ أدمن تنبيه ] في هذا الجروب! ⚔️`, mentions: [target] }, { quoted: mek });
                return true;
            }

            // تنزيل أدمن تنبيه
            if (normalizedBody.startsWith('نزل تنبيه') || normalizedBody.startsWith('تنزيل تنبيه')) {
                const canManageWarn = isAbsoluteOwner || (currentConn.isSubBot && isSubBotOwner);
                if (!canManageWarn) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                    return true;
                }
                let target = extractTarget(mek, body);
                if (!target) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: '⚠️ منشن العضو أو رد على رسالته لسحب رتبة أدمن التنبيه!' }, { quoted: mek });
                    return true;
                }
                let targetNum = getCleanNumber(target);
                if (!localDB.warnGivers?.[from]?.[targetNum]) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: `⚠️ العضو @${targetNum} ليس أدمن تنبيه في هذا الجروب بالفعل! 📉`, mentions: [target] }, { quoted: mek });
                    return true;
                }
                delete localDB.warnGivers[from][targetNum];
                saveLocalDB(localDB);
                await handleCommandTiming('📉');
                await currentConn.sendMessage(from, { text: `📉 تم سحب رتبة أدمن التنبيه من @${targetNum} بنجاح!`, mentions: [target] }, { quoted: mek });
                return true;
            }

            // أداة موحدة لاستخراج وحل كل معرفات الشخص المستهدف (PN / Local PN / LID) لأوامر الحج
            const resolveHajjTargetDetails = async (targetRaw) => {
                const rawClean = getCleanNumber(targetRaw);
                const resolvedJid = await resolveGroupParticipantJid(currentConn, targetRaw, participants).catch(() => null);
                const resolvedClean = getCleanNumber(resolvedJid || '');

                let phone = '';
                let lid = '';

                for (const c of [rawClean, resolvedClean, localDB?.lidMap?.[rawClean], localDB?.lidMap?.[resolvedClean]]) {
                    const cc = cleanPhoneNumber(c);
                    if (cc && cc.length >= 10 && cc.length <= 13 && (!c || String(c).length <= 13)) {
                        phone = cc;
                        break;
                    }
                }
                if (targetRaw?.endsWith('@s.whatsapp.net') && rawClean.length >= 10 && rawClean.length <= 13) {
                    phone = cleanPhoneNumber(rawClean) || rawClean;
                }
                if (resolvedJid?.endsWith('@s.whatsapp.net') && resolvedClean.length >= 10 && resolvedClean.length <= 13) {
                    phone = cleanPhoneNumber(resolvedClean) || resolvedClean;
                }

                for (const c of [rawClean, resolvedClean, localDB?.lidMap?.[phone], localDB?.lidMap?.[rawClean]]) {
                    const s = c ? String(c).replace(/[^0-9]/g, '') : '';
                    if (s && s.length > 13) {
                        lid = s;
                        break;
                    }
                }
                if (targetRaw?.endsWith('@lid') && rawClean) lid = rawClean;

                if (Array.isArray(participants) && participants.length > 0) {
                    const pFound = participants.find(p => {
                        const c1 = getCleanNumber(p.id);
                        const c2 = getCleanNumber(p.lid);
                        const c3 = getCleanNumber(p.phoneNumber || p.phone_number);
                        return (rawClean && (c1 === rawClean || c2 === rawClean || c3 === rawClean)) ||
                               (phone && (c1 === phone || c2 === phone || c3 === phone)) ||
                               (lid && (c1 === lid || c2 === lid || c3 === lid));
                    });
                    if (pFound) {
                        const pPhone = cleanPhoneNumber(pFound.phoneNumber || pFound.phone_number) ||
                                       (pFound.id?.endsWith('@s.whatsapp.net') ? cleanPhoneNumber(pFound.id) : '');
                        const pLid = getCleanNumber(pFound.lid) ||
                                     (pFound.id?.endsWith('@lid') ? getCleanNumber(pFound.id) : '');
                        if (!phone && pPhone) phone = pPhone;
                        if (!lid && pLid) lid = pLid;
                    }
                }

                if (!phone && (lid || rawClean.length > 13) && currentConn?.signalRepository?.lidMapping?.getPNForLID) {
                    try {
                        const pn = await currentConn.signalRepository.lidMapping.getPNForLID(`${lid || rawClean}@lid`);
                        const pnClean = cleanPhoneNumber(getCleanNumber(pn));
                        if (pnClean && pnClean.length >= 10 && pnClean.length <= 13) phone = pnClean;
                    } catch (_) {}
                }
                if (!lid && phone && currentConn?.signalRepository?.lidMapping?.getLIDForPN) {
                    try {
                        const mappedLid = await currentConn.signalRepository.lidMapping.getLIDForPN(`${phone}@s.whatsapp.net`);
                        const lidClean = getCleanNumber(mappedLid);
                        if (lidClean && lidClean.length > 13) lid = lidClean;
                    } catch (_) {}
                }

                if (phone && lid) {
                    if (!localDB.lidMap) localDB.lidMap = {};
                    if (localDB.lidMap[phone] !== lid || localDB.lidMap[lid] !== phone) {
                        localDB.lidMap[phone] = lid;
                        localDB.lidMap[lid] = phone;
                        saveLocalDB(localDB);
                    }
                }

                const localPhone = (phone && phone.startsWith('201') && phone.length === 12) ? ('0' + phone.slice(2)) : '';
                const baseAliases = new Set([rawClean, resolvedClean, phone, localPhone, lid].filter(Boolean));
                // توسيع المعرفات المرتبطة من سجل الحج الموحد (حتى لا يضيع الربط إذا مسحت lidMap)
                for (const grp of (Array.isArray(localDB.hajjAliasGroups) ? localDB.hajjAliasGroups : [])) {
                    if (Array.isArray(grp) && grp.some(x => baseAliases.has(x))) {
                        for (const x of grp) baseAliases.add(x);
                    }
                }
                for (const grp of (Array.isArray(subCfg.hajjAliasGroups) ? subCfg.hajjAliasGroups : [])) {
                    if (Array.isArray(grp) && grp.some(x => baseAliases.has(x))) {
                        for (const x of grp) baseAliases.add(x);
                    }
                }
                const aliases = Array.from(baseAliases);
                const preferredJid = phone ? `${phone}@s.whatsapp.net` : (lid ? `${lid}@lid` : targetRaw);
                const dbEntries = Array.from(new Set([
                    phone ? `${phone}@s.whatsapp.net` : null,
                    lid ? `${lid}@lid` : null,
                    (!phone && !lid && targetRaw) ? targetRaw : null
                ].filter(Boolean)));
                const displayNum = phone || rawClean || lid;
                const mentionJids = Array.from(new Set([
                    targetRaw?.includes('@') ? targetRaw : null,
                    preferredJid?.includes('@') ? preferredJid : null
                ].filter(Boolean)));

                return { rawClean, phone, localPhone, lid, aliases, preferredJid, dbEntries, displayNum, mentionJids };
            };

            const saveMainBotAliasGroup = (aliasesList) => {
                if (!Array.isArray(aliasesList) || aliasesList.length < 2) return;
                if (!Array.isArray(localDB.hajjAliasGroups)) localDB.hajjAliasGroups = [];
                const incoming = new Set(aliasesList);
                const merged = new Set(aliasesList);
                const kept = [];
                for (const grp of localDB.hajjAliasGroups) {
                    if (Array.isArray(grp) && grp.some(x => incoming.has(x))) {
                        for (const x of grp) merged.add(x);
                    } else if (Array.isArray(grp)) {
                        kept.push(grp);
                    }
                }
                kept.push(Array.from(merged));
                localDB.hajjAliasGroups = kept;
            };

            const hajjCmdNorm = normalizedBody.replace(/^@(?:[^\s]+(?:\s+[^\s]+){0,3}?)\s+(?=(?:رفع|ترقيه|ترقية|نزل|تنزيل)\s+حج\b)/i, '').trim();
            const isPromoteMainHajjCmd = /^(?:رفع|ترقيه|ترقية)\s+حج\s+اساسي(?:\s|$)/i.test(hajjCmdNorm);
            const isPromoteAssistantHajjCmd = !isPromoteMainHajjCmd && /^(?:رفع|ترقيه|ترقية)\s+حج(?:\s+(?:فرعي|مساعد))?(?:\s|$)/i.test(hajjCmdNorm);
            const isDemoteHajjCmd = /^(?:نزل|تنزيل)\s+حج(?:\s+(?:اساسي|فرعي|مساعد))?(?:\s|$)/i.test(hajjCmdNorm);
            const subBotPhoneKey = cleanPhoneNumber(subCfg.phone || currentConn.subBotPhone || myBotNum) || myBotNum;

            // 1️⃣ تنزيل حج أو حج أساسي أو حج فرعي
            if (isDemoteHajjCmd) {
                // على البوت الفرعي: الحج الأساسي صاحب البوت + الحج شادو فقط من يرفع وينزل، ولا أحد يستطيع تنزيل صاحب البوت الفرعي أو شادو
                const canDemoteHajj = isAbsoluteOwner || (isSubBot && isSubBotOwner);
                if (!canDemoteHajj) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي صاحب البوت فقط! 👑' }, { quoted: mek });
                    return true;
                }

                const target = extractTarget(mek, body);
                if (!target) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: '⚠️ منشن الشخص أو رد على رسالته (أو اكتب رقمه) لتنزيله من رتبة الحج!' }, { quoted: mek });
                    return true;
                }

                const tInfo = await resolveHajjTargetDetails(target);
                const isTargetOriginalShado = tInfo.aliases.some(a =>
                    a === ownerPhone || a === ownerLid || localDB.lidMap?.[a] === ownerPhone || localDB.lidMap?.[a] === ownerLid
                );
                if (isTargetOriginalShado) {
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هوب هوب يا فنان! ده الحج شادو الأصلي صاحب البوت ومحدش يقدر ينزله من رتبته نهائياً! 👑🛡️' }, { quoted: mek });
                    return true;
                }

                const isDemoteMainExplicit = /^(?:نزل|تنزيل)\s+حج\s+اساسي(?:\s|$)/i.test(hajjCmdNorm);
                const isDemoteAssistantExplicit = /^(?:نزل|تنزيل)\s+حج\s+(?:فرعي|مساعد)(?:\s|$)/i.test(hajjCmdNorm);

                if (isSubBot) {
                    const subOwnerSet = new Set([subAdminPhone, subAdminLocal, subAdminLid, subAdminJidClean].filter(Boolean));
                    if (subAdminPhone && localDB.lidMap?.[subAdminPhone]) subOwnerSet.add(localDB.lidMap[subAdminPhone]);
                    if (tInfo.aliases.some(a => subOwnerSet.has(a))) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ ممنوع نهائياً! ده الحج الأساسي صاحب البوت الفرعي ومحدش يعرف ينزله هو اللي يرفع وينزل! 👑🛡️' }, { quoted: mek });
                        return true;
                    }

                    const matchesAlias = (list = []) => Array.isArray(list) && list.some(item => {
                        const c = getCleanNumber(item);
                        const cPn = cleanPhoneNumber(c);
                        return tInfo.aliases.includes(c) || (cPn && tInfo.aliases.includes(cPn));
                    });

                    const isSubMain = matchesAlias(subMainHajjList);
                    const isSubAssist = matchesAlias(subAssistantHajjList) || matchesAlias(subAdminNumbers);
                    if (!isSubMain && !isSubAssist) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, {
                            text: `⚠️ الشخص @${tInfo.displayNum} ليس مرفوعاً كحج في هذا البوت الفرعي! 📉`,
                            mentions: tInfo.mentionJids
                        }, { quoted: mek });
                        return true;
                    }
                    if (isDemoteAssistantExplicit && isSubMain && !isSubAssist) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, {
                            text: `⚠️ الشخص @${tInfo.displayNum} رتبته [ حج أساسي ] في هذا البوت! لتنزيله اكتب: *نزل حج اساسي*`,
                            mentions: tInfo.mentionJids
                        }, { quoted: mek });
                        return true;
                    }

                    const demoteScope = isDemoteAssistantExplicit ? 'assistant' : 'all';
                    updateSubBotHajj(subBotPhoneKey, tInfo.aliases, 'remove', demoteScope);
                    await handleCommandTiming('📉');
                    await currentConn.sendMessage(from, {
                        text: `📉 تم تنزيل @${tInfo.displayNum} من رتبة ${isSubMain && !isDemoteAssistantExplicit ? '[ الحج الأساسي ]' : '[ الحج الفرعي ]'} في هذا البوت بنجاح!`,
                        mentions: tInfo.mentionJids
                    }, { quoted: mek });
                    return true;
                }

                // البوت الأساسي
                const isMainList = tInfo.aliases.some(a => isUserInList(a, localDB.mainHajjUsers));
                const isAssistList = tInfo.aliases.some(a => isUserInList(a, localDB.hajjUsers));
                if (!isMainList && !isAssistList) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, {
                        text: `⚠️ الشخص @${tInfo.displayNum} ليس مسجلاً كحج بالفعل بالسستم! 📉`,
                        mentions: tInfo.mentionJids
                    }, { quoted: mek });
                    return true;
                }
                if (isDemoteAssistantExplicit && isMainList && !isAssistList) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, {
                        text: `⚠️ الشخص @${tInfo.displayNum} رتبته [ حج أساسي ] بالسستم! لتنزيله اكتب: *نزل حج اساسي*`,
                        mentions: tInfo.mentionJids
                    }, { quoted: mek });
                    return true;
                }

                const aliasSet = new Set(tInfo.aliases);
                const keepFiltered = (list = []) => list.filter(u => {
                    const cu = getCleanNumber(u);
                    const cpn = cleanPhoneNumber(cu);
                    const m = localDB.lidMap?.[cu];
                    return !aliasSet.has(cu) && (!cpn || !aliasSet.has(cpn)) && (!m || !aliasSet.has(m));
                });

                if (isDemoteAssistantExplicit) {
                    localDB.hajjUsers = keepFiltered(localDB.hajjUsers || []);
                } else {
                    localDB.hajjUsers = keepFiltered(localDB.hajjUsers || []);
                    localDB.mainHajjUsers = keepFiltered(localDB.mainHajjUsers || []);
                }

                // تصفير رتبة البروفايل اللانهائية عند التنزيل الكامل
                if (!isDemoteAssistantExplicit || !isMainList) {
                    for (const key of Object.keys(localDB.users || {})) {
                        const ck = getCleanNumber(key);
                        const cpn = cleanPhoneNumber(ck);
                        if (aliasSet.has(ck) || (cpn && aliasSet.has(cpn))) {
                            localDB.users[key].isInfinite = false;
                            if ((localDB.users[key].level || 1) >= 500) localDB.users[key].level = 1;
                            if ((localDB.users[key].points || 0) >= 999999999999) localDB.users[key].points = 1000;
                        }
                    }
                }
                saveLocalDB(localDB);

                await handleCommandTiming('📉');
                await currentConn.sendMessage(from, {
                    text: `📉 تم تنزيل @${tInfo.displayNum} من رتبة ${isMainList && !isDemoteAssistantExplicit ? '[ الحج الأساسي ]' : '[ الحج الفرعي ]'} وسحب صلاحياته بنجاح!`,
                    mentions: tInfo.mentionJids
                }, { quoted: mek });
                return true;
            }

            // 2️⃣ رفع حج أساسي
            if (isPromoteMainHajjCmd) {
                const canManageMainHajj = isAbsoluteOwner || (isSubBot && isSubBotOwner);
                if (!canManageMainHajj) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي صاحب البوت فقط! 👑' }, { quoted: mek });
                    return true;
                }
                const target = extractTarget(mek, body);
                if (!target) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: '⚠️ منشن الشخص أو رد على رسالته (أو اكتب رقمه) لترقيته حج أساسي!' }, { quoted: mek });
                    return true;
                }
                const tInfo = await resolveHajjTargetDetails(target);

                if (isSubBot) {
                    const subOwnerSet = new Set([subAdminPhone, subAdminLocal, subAdminLid, subAdminJidClean].filter(Boolean));
                    if (tInfo.aliases.some(a => subOwnerSet.has(a)) || tInfo.aliases.some(a => isUserInList(a, subMainHajjList))) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, {
                            text: `⚠️ الشخص @${tInfo.displayNum} مرفوع حج أساسي بالفعل في هذا البوت الفرعي! 👑`,
                            mentions: tInfo.mentionJids
                        }, { quoted: mek });
                        return true;
                    }
                    updateSubBotHajj(subBotPhoneKey, tInfo.aliases, 'add', 'main');
                    await handleCommandTiming('👑');
                    await currentConn.sendMessage(from, {
                        text: `👑🕋 *أمر ملكي معتمد:* \nتم ترقية @${tInfo.displayNum} لرتبة [ حج أساسي ] في هذا البوت الفرعي بنجاح! 👑⚡\nالآن يمتلك صلاحيات الإشراف والتحكم وإيقاظ وتنويم البوت (دون صلاحية تنزيل المالك الأصلي).`,
                        mentions: tInfo.mentionJids
                    }, { quoted: mek });
                    return true;
                }

                // البوت الأساسي (للحج شادو الأصلي فقط)
                if (tInfo.aliases.some(a => isUserInList(a, localDB.mainHajjUsers))) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, {
                        text: `⚠️ الشخص @${tInfo.displayNum} مرفوع حج أساسي بالفعل بالسستم! 👑`,
                        mentions: tInfo.mentionJids
                    }, { quoted: mek });
                    return true;
                }

                if (!localDB.mainHajjUsers) localDB.mainHajjUsers = [];
                for (const entry of tInfo.dbEntries) {
                    if (!localDB.mainHajjUsers.includes(entry)) localDB.mainHajjUsers.push(entry);
                }
                saveMainBotAliasGroup(tInfo.aliases);
                // ترقيته من فرعي إلى أساسي
                const aliasSet = new Set(tInfo.aliases);
                localDB.hajjUsers = (localDB.hajjUsers || []).filter(u => !aliasSet.has(getCleanNumber(u)));

                const profileKey = tInfo.preferredJid;
                if (!localDB.users[profileKey]) {
                    localDB.users[profileKey] = { name: 'حج أساسي', age: 'غير مسجل', status: 'غير مسجل', bio: 'حج أساسي في شادو بوت', points: 999999999999, level: 999, joinedAt: 'مسجل كحج أساسي', hasRegistered: true, isInfinite: true };
                } else {
                    localDB.users[profileKey].isInfinite = true;
                    localDB.users[profileKey].points = 999999999999;
                    localDB.users[profileKey].level = 999;
                }
                saveLocalDB(localDB);

                await handleCommandTiming('👑');
                await currentConn.sendMessage(from, {
                    text: `👑🕋 *أمر ملكي مطلق من الحج الأصلي:* \nتم ترقية @${tInfo.displayNum} مباشرة لرتبة [ حج أساسي ] بالسستم! 👑❤️`,
                    mentions: tInfo.mentionJids
                }, { quoted: mek });
                return true;
            }

            // 3️⃣ رفع حج فرعي (مساعد)
            if (isPromoteAssistantHajjCmd) {
                const canManageHajj = isAbsoluteOwner || (isSubBot && isSubBotOwner);
                if (!canManageHajj) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي صاحب البوت فقط! 👑' }, { quoted: mek });
                    return true;
                }
                const target = extractTarget(mek, body);
                if (!target) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: '⚠️ منشن الشخص أو رد على رسالته (أو اكتب رقمه) لترقيته حج فرعي!' }, { quoted: mek });
                    return true;
                }
                const tInfo = await resolveHajjTargetDetails(target);

                if (isSubBot) {
                    const subOwnerSet = new Set([subAdminPhone, subAdminLocal, subAdminLid, subAdminJidClean].filter(Boolean));
                    if (tInfo.aliases.some(a => subOwnerSet.has(a)) || tInfo.aliases.some(a => isUserInList(a, subMainHajjList))) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, {
                            text: `⚠️ الشخص @${tInfo.displayNum} مرفوع بالفعل برتبة [ حج أساسي ] أعلى من الحج الفرعي في هذا البوت! 👑`,
                            mentions: tInfo.mentionJids
                        }, { quoted: mek });
                        return true;
                    }
                    if (tInfo.aliases.some(a => isUserInList(a, subAssistantHajjList))) {
                        await handleCommandTiming('⚠️');
                        await currentConn.sendMessage(from, {
                            text: `⚠️ الشخص @${tInfo.displayNum} مرفوع كـ [ حج فرعي ] بالفعل في هذا البوت الفرعي! 🕋`,
                            mentions: tInfo.mentionJids
                        }, { quoted: mek });
                        return true;
                    }
                    updateSubBotHajj(subBotPhoneKey, tInfo.aliases, 'add', 'assistant');
                    await handleCommandTiming('👑');
                    await currentConn.sendMessage(from, {
                        text: `🕋👑 *أمر ملكي من صاحب البوت:* \nتم ترقية @${tInfo.displayNum} إلى رتبة [ حج فرعي / مساعد ] في هذا البوت فقط!\n⚔️ _صلاحياته:_ أوامر الأذان والتذكيرات، الحماية من الكتم/الطرد/التنبيه/السبام، ومزايا الحج الخاصة! ✨`,
                        mentions: tInfo.mentionJids
                    }, { quoted: mek });
                    return true;
                }

                // البوت الأساسي
                if (tInfo.aliases.some(a => isUserInList(a, localDB.mainHajjUsers))) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, {
                        text: `⚠️ الشخص @${tInfo.displayNum} مرفوع بالفعل برتبة [ حج أساسي ] في السستم! 👑`,
                        mentions: tInfo.mentionJids
                    }, { quoted: mek });
                    return true;
                }
                if (tInfo.aliases.some(a => isUserInList(a, localDB.hajjUsers))) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, {
                        text: `⚠️ الشخص @${tInfo.displayNum} مرفوع كـ [ حج فرعي ] بالفعل بالسستم! 🕋`,
                        mentions: tInfo.mentionJids
                    }, { quoted: mek });
                    return true;
                }

                if (!localDB.hajjUsers) localDB.hajjUsers = [];
                for (const entry of tInfo.dbEntries) {
                    if (!localDB.hajjUsers.includes(entry)) localDB.hajjUsers.push(entry);
                }
                saveMainBotAliasGroup(tInfo.aliases);

                const profileKey = tInfo.preferredJid;
                if (!localDB.users[profileKey]) {
                    localDB.users[profileKey] = { name: 'حج فرعي', age: 'غير مسجل', status: 'غير مسجل', bio: 'حج فرعي مساعد في شادو بوت', points: 1000000, level: 500, joinedAt: 'مسجل كحج فرعي', hasRegistered: true, isInfinite: false };
                } else {
                    localDB.users[profileKey].points = Math.max(localDB.users[profileKey].points || 0, 1000000);
                    localDB.users[profileKey].level = Math.max(localDB.users[profileKey].level || 1, 500);
                }
                saveLocalDB(localDB);

                await handleCommandTiming('👑');
                await currentConn.sendMessage(from, {
                    text: `🕋👑 *أمر ملكي سامي من الحج الأصلي:* \nتم ترقية @${tInfo.displayNum} إلى رتبة [ حج فرعي / مساعد ] في البوت! 🎉✨\n⚔️ _صلاحياته:_ أوامر الأذان والتذكيرات، الحماية من الكتم/الطرد/التنبيه/السبام، ومزايا الحج الخاصة.`,
                    mentions: tInfo.mentionJids
                }, { quoted: mek });
                return true;
            }

            // حظر مستخدم
            if (normalizedBody.startsWith('حظر مستخدم') || normalizedBody.startsWith('حظر عضو')) {
                const canBan = isAbsoluteOwner || (currentConn?.isSubBot && isSubBotOwner);
                if (!canBan) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                    return true;
                }
                let target = extractTarget(mek, body);
                if (!target) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: '⚠️ منشن المستخدم أو رد على رسالته لحظره نهائياً!' }, { quoted: mek });
                    return true;
                }
                let targetNum = getCleanNumber(target);
                const quotedAlt = mek.message?.extendedTextMessage?.contextInfo?.participantAlt;
                let extraAltNum = getCleanNumber(quotedAlt);
                if (!extraAltNum && currentConn?.signalRepository?.lidMapping) {
                    try {
                        if (String(target).endsWith('@lid') && typeof currentConn.signalRepository.lidMapping.getPNForLID === 'function') {
                            const pn = await currentConn.signalRepository.lidMapping.getPNForLID(target);
                            if (pn) extraAltNum = getCleanNumber(pn);
                        } else if (String(target).endsWith('@s.whatsapp.net') && typeof currentConn.signalRepository.lidMapping.getLIDForPN === 'function') {
                            const lid = await currentConn.signalRepository.lidMapping.getLIDForPN(target);
                            if (lid) extraAltNum = getCleanNumber(lid);
                        }
                    } catch (_) {}
                }
                if (extraAltNum && targetNum && extraAltNum !== targetNum) {
                    if (!localDB.lidMap) localDB.lidMap = {};
                    localDB.lidMap[targetNum] = extraAltNum;
                    localDB.lidMap[extraAltNum] = targetNum;
                    saveLocalDB(localDB);
                }

                if (targetNum === ownerPhone || targetNum === ownerLid || extraAltNum === ownerPhone || extraAltNum === ownerLid || localDB.lidMap?.[targetNum] === ownerPhone) {
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هوب هوب يا فنان! ده الحج شادو الأصلي صاحب البوت ومحدش يقدر يحظره نهائياً! 👑🛡️' }, { quoted: mek });
                    return true;
                }
                // حماية مالك البوت الفرعي من الحظر في بوته
                if (currentConn?.isSubBot) {
                    const subCfg = currentConn.subBotConfig || {};
                    if (targetNum === subCfg.adminPhone || targetNum === subCfg.adminLid || (extraAltNum && (extraAltNum === subCfg.adminPhone || extraAltNum === subCfg.adminLid)) || (subCfg.adminNumbers && subCfg.adminNumbers.includes(targetNum))) {
                        await handleCommandTiming('❌');
                        await currentConn.sendMessage(from, { text: '❌ لا يمكنك حظر مالك هذا البوت الفرعي! 👑🚫' }, { quoted: mek });
                        return true;
                    }
                }
                // حماية الحجاج الأساسيين في البوت الأساسي من أن يحظروا بعضهم (إلا شادو)
                if (!currentConn?.isSubBot && !isAbsoluteOwner && isUserInList(target, localDB.mainHajjUsers)) {
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ لا يمكنك حظر حج أساسي آخر بالسستم! 👑🚫' }, { quoted: mek });
                    return true;
                }

                if (isUserBanned(target, localDB, currentConn) || (extraAltNum && isUserBanned(extraAltNum, localDB, currentConn))) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: `⚠️ المستخدم @${targetNum} محظور بالفعل من استخدام البوت يا فنان! 🚫`, mentions: [target] }, { quoted: mek });
                    return true;
                }
                let cleanTargetJid = cleanUserJid(target);
                let mapped = localDB.lidMap?.[targetNum] || extraAltNum;
                const banEntries = Array.from(new Set([
                    target,
                    cleanTargetJid,
                    targetNum,
                    targetNum ? `${targetNum}@s.whatsapp.net` : '',
                    targetNum ? `${targetNum}@lid` : '',
                    ...(mapped ? [mapped, `${mapped}@s.whatsapp.net`, `${mapped}@lid`] : [])
                ].filter(Boolean)));

                // إذا كنا في بوت فرعي: الحظر ينفذ على هذا البوت الفرعي فقط
                if (currentConn?.isSubBot) {
                    const subCfg = currentConn.subBotConfig || {};
                    if (!subCfg.bannedUsers) subCfg.bannedUsers = [];
                    for (const be of banEntries) {
                        if (!subCfg.bannedUsers.includes(be)) subCfg.bannedUsers.push(be);
                    }
                    currentConn.subBotConfig = subCfg;
                    const subPhone = subCfg.phone || myBotNum;
                    const sessionDir = path.join(process.cwd(), 'sessions', 'sub_bots', subPhone);
                    if (fs.existsSync(sessionDir)) {
                        try {
                            fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify(subCfg, null, 2), 'utf8');
                        } catch (_) {}
                    }
                    const reg = loadSubBotsRegistry();
                    if (reg[subPhone]) {
                        reg[subPhone].bannedUsers = subCfg.bannedUsers;
                        saveSubBotsRegistry(reg);
                    }
                    if (typeof global.onSubBotConfigUpdatedForBridge === 'function') {
                        try { global.onSubBotConfigUpdatedForBridge(subPhone, subCfg, sessionDir); } catch (_) {}
                    }
                    await handleCommandTiming('🚫');
                    await currentConn.sendMessage(from, { text: `🚫 تم حظر المستخدم @${targetNum} من استخدام هذا البوت الفرعي بنجاح!`, mentions: [target] }, { quoted: mek });
                    return true;
                } else {
                    // في البوت الأساسي: الحظر يسجل في قاعدة البيانات العامة
                    if (!localDB.bannedUsers) localDB.bannedUsers = [];
                    for (const be of banEntries) {
                        if (!localDB.bannedUsers.includes(be)) localDB.bannedUsers.push(be);
                    }
                    saveLocalDB(localDB);

                    await handleCommandTiming('🚫');
                    await currentConn.sendMessage(from, { text: `🚫 تم حظر المستخدم @${targetNum} من استخدام البوت نهائياً!`, mentions: [target] }, { quoted: mek });
                    return true;
                }
            }

            // فك حظر مستخدم
            if (normalizedBody.startsWith('فك حظر مستخدم') || normalizedBody.startsWith('فك حظر عضو') || normalizedBody.startsWith('فك حظر')) {
                const canBan = isAbsoluteOwner || (currentConn?.isSubBot && isSubBotOwner);
                if (!canBan) {
                    if (isGroup) return true;
                    await handleCommandTiming('❌');
                    await currentConn.sendMessage(from, { text: '❌ هذا الأمر مخصص للحج الأساسي فقط! 👑' }, { quoted: mek });
                    return true;
                }
                let target = extractTarget(mek, body);
                if (!target) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: '⚠️ منشن المستخدم أو رد على رسالته لفك حظره!' }, { quoted: mek });
                    return true;
                }
                let targetNum = getCleanNumber(target);
                const quotedAlt = mek.message?.extendedTextMessage?.contextInfo?.participantAlt;
                let extraAltNum = getCleanNumber(quotedAlt);
                if (!extraAltNum && currentConn?.signalRepository?.lidMapping) {
                    try {
                        if (String(target).endsWith('@lid') && typeof currentConn.signalRepository.lidMapping.getPNForLID === 'function') {
                            const pn = await currentConn.signalRepository.lidMapping.getPNForLID(target);
                            if (pn) extraAltNum = getCleanNumber(pn);
                        } else if (String(target).endsWith('@s.whatsapp.net') && typeof currentConn.signalRepository.lidMapping.getLIDForPN === 'function') {
                            const lid = await currentConn.signalRepository.lidMapping.getLIDForPN(target);
                            if (lid) extraAltNum = getCleanNumber(lid);
                        }
                    } catch (_) {}
                }
                let mapped = localDB.lidMap?.[targetNum] || extraAltNum;
                const reverseMapped = Object.keys(localDB.lidMap || {}).filter(k => localDB.lidMap[k] === targetNum);
                const unbanNums = new Set([targetNum, mapped, extraAltNum, ...reverseMapped].filter(Boolean));
                const isCurrentlyBanned = isUserBanned(target, localDB, currentConn) || (extraAltNum && isUserBanned(extraAltNum, localDB, currentConn));
                if (!isCurrentlyBanned) {
                    await handleCommandTiming('⚠️');
                    await currentConn.sendMessage(from, { text: `⚠️ المستخدم @${targetNum} غير محظور بالفعل يا فنان! هو يقدر يستخدم البوت عادي. ✅`, mentions: [target] }, { quoted: mek });
                    return true;
                }

                // إذا كنا في بوت فرعي: فك الحظر من قائمة البوت الفرعي
                if (currentConn?.isSubBot) {
                    const subCfg = currentConn.subBotConfig || {};
                    subCfg.bannedUsers = (subCfg.bannedUsers || []).filter(u => {
                        let clean = getCleanNumber(u);
                        return !unbanNums.has(clean);
                    });
                    currentConn.subBotConfig = subCfg;
                    const subPhone = subCfg.phone || myBotNum;
                    const sessionDir = path.join(process.cwd(), 'sessions', 'sub_bots', subPhone);
                    if (fs.existsSync(sessionDir)) {
                        try {
                            fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify(subCfg, null, 2), 'utf8');
                        } catch (_) {}
                    }
                    const reg = loadSubBotsRegistry();
                    if (reg[subPhone]) {
                        reg[subPhone].bannedUsers = subCfg.bannedUsers;
                        saveSubBotsRegistry(reg);
                    }
                    if (typeof global.onSubBotConfigUpdatedForBridge === 'function') {
                        try { global.onSubBotConfigUpdatedForBridge(subPhone, subCfg, sessionDir); } catch (_) {}
                    }
                    await handleCommandTiming('✅');
                    await currentConn.sendMessage(from, { text: `✅ تم فك حظر المستخدم @${targetNum} وعاد لاستخدام هذا البوت الفرعي بنجاح!`, mentions: [target] }, { quoted: mek });
                    return true;
                } else {
                    // في البوت الأساسي: فك الحظر من قاعدة البيانات العامة
                    localDB.bannedUsers = (localDB.bannedUsers || []).filter(u => {
                        let clean = getCleanNumber(u);
                        return !unbanNums.has(clean);
                    });
                    saveLocalDB(localDB);

                    await handleCommandTiming('✅');
                    await currentConn.sendMessage(from, { text: `✅ تم فك حظر المستخدم @${targetNum} وعاد لاستخدام البوت بنجاح!`, mentions: [target] }, { quoted: mek });
                    return true;
                }
            }

            return false;
        } catch (err) {
            console.error("Error in datels handler before:", err);
            return false;
        }
    }
};

// =========================================================================
// 📚 [دليل وشرح جميع أوامر ومميزات البوت بذكاء فوري ودقيق]
// =========================================================================
export function getBotCommandExplanation(query, botName = 'شادو') {
    if (!query) return null;
    const q = normalizeArabic(query.toLowerCase().trim());

    // 1. لعبة بكاسة
    if (/بكاس[هة]|حرامي|مواطن|بكس[هة]/.test(q)) {
        return `🕵️‍♂️ *شرح لعبة بكاسة (الحرامي والمواطنين):* 🎭\n\n` +
               `📌 *فكرة اللعبة:* لعبة ذكاء وغموض وخداع بين المواطنين وحرامي متخفي بينهم!\n\n` +
               `🔹 *طريقة اللعب بالتفصيل:*\n` +
               `1️⃣ اكتب أمر (*بكاسة*) في الجروب.\n` +
               `2️⃣ هيظهرلك قائمة الأقسام (أفلام، أكلات، حيوانات، دول، مسلسلات..)، اختار رقم القسم أو اسمه.\n` +
               `3️⃣ يطلب البوت انضمام 3 لاعبين على الأقل (كل لاعب يرسل نقطة . أو كلمة انضمام).\n` +
               `4️⃣ البوت هيبعت الكلمة السرية لكل المواطنين في الخاص، ما عدا الحرامي مش هيعرفها!\n` +
               `5️⃣ يبدأ النقاش والأسئلة بالدور، ولما تخلصوا الحرامي بيكتب (*بكاسة خلصت*).\n` +
               `6️⃣ يبدأ التصويت على مين الحرامي برقم اللاعب أو منشن عليه.\n` +
               `7️⃣ يُعرض على الحرامي اختيارات لتخمين الكلمة.\n\n` +
               `🪙 *نظام النقاط:* المصوت الصح يكسب 100 نقطة، الغلط يتخصم منه 50، وتخمين الحرامي الصح يديله 50 نقطة!`;
    }

    // 2. نظام التنصيب والبوتات الفرعية
    if (/تنصيب|بوت فرعي|كود اقتران|كود ربط|jadibot|تعديل اسم/.test(q)) {
        return `🤖 *شرح نظام التنصيب للبوتات الفرعية (Sub-Bot):* 🚀\n\n` +
               `📌 *يعني ايه تنصيب؟*\n` +
               `تقدر تعمل نسخة بوت كاملة برقمك الخاص وباسم من اختيارك مجاناً وبدون أي سيرفر!\n\n` +
               `🔹 *خطوات التنصيب:*\n` +
               `1️⃣ ادخل على شات البوت في *الخاص* (مش في الجروب).\n` +
               `2️⃣ اكتب أمر: *تنصيب*.\n` +
               `3️⃣ البوت هيسألك عن الاسم اللي تحبه للبوت بتاعك.\n` +
               `4️⃣ بعد كدة ابعت رقم الواتساب اللي هتربط عليه البوت.\n` +
               `5️⃣ هيوصلك كود ربط (Pairing Code) مكون من 8 خانات.\n` +
               `6️⃣ ادخل على واتساب عندك: الإعدادات ➔ الأجهزة المرتبطة ➔ ربط برقم الهاتف، وحط الكود!\n\n` +
               `👑 *مميزات مالك البوت الفرعي:*\n` +
               `• تتحكم فيه بالكامل: *نام* و *اصحي*.\n` +
               `• تغير اسمه في أي وقت: *تعديل [الاسم الجديد]*.\n` +
               `• تلغيه فوراً وقت ما تحب: *الغاء تنصيب*.\n` +
               `• تدخله أي جروب مباشرة: *ادخل [رابط الجروب]* بدون استئذان!`;
    }

    // 3. المواعيد الوقتية والجدولة
    if (/قفل وقتي|فتح وقتي|مواعيد وقتي[هة]|جدول[هة]|تلقائي|يقفل بالليل|يفتح الصبح/.test(q)) {
        return `⏱️ *شرح ميزة المواعيد الوقتية والجدولة التلقائية للجروب:* 🛡️\n\n` +
               `📌 *الفكرة:* قفل وفتح الجروب تلقائياً كل يوم في ساعات محددة دون تدخل بشري!\n\n` +
               `🔹 *طريقة الاستخدام (للأدمن والمشرفين):*\n` +
               `• *قفل وقتي 23:00* ➔ لقفل الجروب تلقائياً يومياً الساعة 11 مساءً.\n` +
               `• *فتح وقتي 07:30* ➔ لفتح الجروب تلقائياً يومياً الساعة 7:30 صباحاً.\n` +
               `• *المواعيد الوقتية* ➔ لعرض المواعيد المجدولة الحالية للجروب.\n` +
               `• *الغاء المواعيد الوقتية* ➔ لإلغاء وحذف الجدولة التلقائية بالكامل.`;
    }

    // 4. نظام التنبيهات والإنذارات
    if (/تنبيه|انذار|طرد تلقائي|انذارات/.test(q)) {
        return `⚠️ *شرح نظام التنبيهات والإنذارات:* 🚨\n\n` +
               `📌 *الفكرة:* معاقبة الأعضاء المخالفين تدريجياً وبنظام عادل:\n\n` +
               `🔹 *الأوامر:*\n` +
               `• *تنبيه [منشن أو ريبلاي]* ➔ إعطاء إنذار للعضو.\n` +
               `• *4 إنذارات* ➔ عند وصول العضو للإنذار الرابع، يطرده البوت تلقائياً من الجروب!\n` +
               `• *الغي التنبيهات / صفر التنبيهات* ➔ تصفير عداد إنذارات الشخص إلى 0.\n` +
               `• *رفع تنبيه / نزل تنبيه* ➔ لتعيين أو سحب رتبة أدمن التنبيه المعين.`;
    }

    // 5. الأغاني والصوتيات
    if (/اغان[يى]|اغني[هة]|شغل|يوتيوب|ميوزك|music|song/.test(q)) {
        return `🎵 *شرح أمر تشغيل الأغاني:* 🎧\n\n` +
               `📌 *طريقة الاستخدام:*\n` +
               `• اكتب: *اغنية [اسم الأغنية]* أو *شغل [اسم الأغنية]*\n` +
               `مثال: *اغنية عمرو دياب تملي معاك* أو *شغل ويجز البخت*\n\n` +
               `✨ *المميزات:*\n` +
               `1. البوت بيجيب بوستر الأغنية الأصلي، واسم الفنان، ومدتها، ورابط يوتيوب.\n` +
               `2. لو مدة الأغنية *10 دقائق أو أقل*، البوت هيبعتلك *فويس صوتي فوري* للأغنية عشان تسمعها مباشرة في الشات!`;
    }

    // 6. أمر انطق (تحويل النص إلى صوت)
    if (/انطق|فويس ذكاء|تحويل نص|صوت الذكاء/.test(q)) {
        return `🎙️ *شرح أمر انطق (Text To Speech):* 🗣️\n\n` +
               `📌 *طريقة الاستخدام:*\n` +
               `• اكتب: *انطق [الكلام اللي عايزه]*\n` +
               `مثال: *انطق مرحباً بكم في شادو بوت*\n` +
               `• أو اعمل ريبلاي على أي رسالة واكتب *انطق* فقط!\n\n` +
               `✨ البوت بيحول النص فوراً إلى فويس صوتي PTT بشري ويتبعت في الشات.`;
    }

    // 7. أمر الاستيكر والملصقات
    if (/استيكر|ستيكر|ملصق|حقوق الاستيكر|حقوق الستيكر|sticker/.test(q)) {
        return `📸 *شرح أمر الاستيكر والملصقات:* ✨\n\n` +
               `📌 *طريقة الاستخدام:*\n` +
               `1️⃣ ابعت صورة واكتب في الكابشن: *استيكر* 🖼️\n` +
               `2️⃣ أو اعمل ريبلاي (رد) على أي صورة أو ستيكر واكتب: *استيكر* 💬\n\n` +
               `🔊 *استيكر بالصوت:* ابعت فيديو أو ريبلاي على أي فيديو واكتب: *استيكر صوت* 🎥 (بكامل مدة الفيديو)\n` +
               `🎬 *استيكر فيديو (بدون صوت):* ابعت فيديو أو ريبلاي على أي فيديو واكتب: *استيكر فيديو* (بكامل مدة الفيديو بدون صوت)\n\n` +
               `🏷️ *عايز تكتب اسمك في الحقوق تحت شادو بوت؟*\n` +
               `• اكتب: *استيكر حقوق [اسمك]* أو *استيكر صوت حقوق [اسمك]*\n` +
               `مثال: *استيكر حقوق أحمد* أو *استيكر صوت حقوق شادو*\n\n` +
               `🕵️‍♂️ *تعديل وسرقة حقوق أي ستيكر:* اعمل ريبلاي على أي ستيكر واكتب *استيكر حقوق [اسمك]* وهيغير حقوقه لاسمك فوراً!`;
    }

    // أمر الصور والذكاء الاصطناعي
    if (/صوره|صورة|صور|photo|image|pic/.test(q)) {
        return `🖼️ *شرح أمر الصور الشامل والذكاء الاصطناعي:* 🎨\n\n` +
               `1️⃣ *طلب أي صورة في العالم:* \n` +
               `• اكتب: *صوره [اسم أي شخص أو حاجة]*\n` +
               `مثال: *صوره ميسي* | *صوره خلفيات انمي فخمة* | *صوره سيارات بورش*\n\n` +
               `2️⃣ *توليد صورة بالذكاء الاصطناعي (AI):* \n` +
               `• اكتب: *صوره ai [وصف الصورة اللي في خيالك]*\n` +
               `مثال: *صوره ai قطة في الفضاء بنظارة شمس*\n` +
               `مثال: *صوره تخيل قلعة عائمة في السحاب*\n\n` +
               `✨ كل صورة بتنزل بأعلى جودة مع توقيع البوت الرسمي في الزاوية اليمنى بالأسفل! 👑`;
    }

    // 7. أوامر إدارة الجروب والمشرفين
    if (/اوامر (ال)?جروب|اوامر (ال)?مشرف|قفل (ال)?جروب|فتح (ال)?جروب|طرد|حذف/.test(q)) {
        return `🛡️ *أهم أوامر إدارة الجروب والمشرفين:* 👑\n\n` +
               `• *قفل / فتح* ➔ قفل الشات للمشرفين فقط أو فتحه للجميع.\n` +
               `• *تفعيل الترحيب / الغاء الترحيب* ➔ تشغيل أو إيقاف رسائل الترحيب التلقائية بالأعضاء الجدد.\n` +
               `• *.ضيفف [الرقم/منشن]* ➔ إضافة عضو للجروب مباشرة (أو إرسال رابط الدعوة له خاص لو قافل الإضافة).\n` +
               `• *طرد [منشن/ريبلاي]* ➔ طرد عضو مخالف فوراً.\n` +
               `• *حذف / احذف [ريبلاي]* ➔ مسح رسالة عضو مسيئة.\n` +
               `• *رفع ادمن / نزل ادمن* ➔ ترقية أو تنزيل المشرفين.\n` +
               `• *لينك / رابط* ➔ استخراج رابط دعوة الجروب.\n` +
               `• *عدد الناس* ➔ إجمالي عدد الأعضاء بالجروب.\n` +
               `• *منشن [الرسالة]* ➔ منشن جماعي صاخب لكل الأعضاء.\n` +
               `• *اقبل طلبات [العدد]* ➔ قبول طلبات الانضمام المعلقة تلقائياً.\n` +
               `• *اقبل طلبات مصري [العدد]* ➔ قبول طلبات الانضمام المعلقة للأرقام المصرية (+20) فقط.\n` +
               `• *وقف طلبات* ➔ لإيقاف عملية قبول الطلبات المعلقة في أي وقت.\n` +
               `• *لاست ركوست [قبل ساعه / من كذا لي كذا]* ➔ معرفة آخر مسؤول قبل أو رفض طلبات الانضمام (مع التوقيت).\n` +
               `• *الغاء ترحيب كل الرومات / الغاء مسلم كل الرومات* ➔ إيقاف أو تشغيل الترحيب والأذكار في كل جروبات البوت (للحج والمالك فقط).\n` +
               `• حماية الروابط: البوت بيمسح أي روابط جروبات مخالفة تلقائياً!`;
    }

    // 8. البروفايل والنقاط
    if (/بروفايل|بطاقت?ي|نظام النقا?ط|ازاي اسجل|امر سجل|نقاط/.test(q)) {
        return `🪪 *شرح البروفايل ونظام النقاط:* 🪙\n\n` +
               `• *سجل الاسم | السن | الحالة | البايو* ➔ لتسجيل وتعديل بيانات بطاقتك الشخصية.\n` +
               `مثال: *سجل أحمد | 22 | أعزب | مبرمج*\n` +
               `• *بروفايل* أو *بطاقتي* ➔ لعرض بطاقة هويتك ونقاطك ورتبتك ومستواك.\n` +
               `• النقاط بتزيد تلقائياً لما تفوز في الألعاب (بكاسة، بازل، كورة، احزر، رتب)!`;
    }

    // 9. أوامر النوم والاستيقاظ
    if (/انيم|نوم|نام|اصح[يى]|استيق[ظض]|خمول/.test(q)) {
        return `💤 *شرح أوامر وضع الخمول والاستيقاظ:* 🌙\n\n` +
               `• *نام* أو *نام ${botName}* ➔ تفعيل وضع الخمول للبوت؛ يصبح صامتاً تماماً ولا يرد على أي شخص إلا مالكه!\n` +
               `• *اصحي* أو *اصحي ${botName}* ➔ استيقاظ البوت وعودته للعمل بكامل طاقته للجميع.\n` +
               `⚠️ هذا الأمر مخصص حصرياً لمالك البوت (الحج الأساسي).`;
    }

    // 10. باقي الألعاب
    if (/بازل|كوره|كورة|احزر|رتب|صراح[هة]|اكس او|xo/.test(q)) {
        return `🎮 *دليل باقي ألعاب البوت:* 🕹️\n\n` +
               `• *بازل* ➔ لعبة تحريك المربعات والأرقام بالأوامر (فوق، تحت، يمين، شمال، استسلام).\n` +
               `• *كوره* ➔ تخمين اسم لاعب كرة القدم من أنديته ومسيرته (مساعدتها: كيف لعب كوره).\n` +
               `• *احزر* ➔ تخمين الشخصيات الكرتونية والمشاهير من الصور المشوشة (مساعدتها: كيف لعب احزر).\n` +
               `• *رتب* ➔ ترتيب الحروف المبعثرة لكلمة عربية (مساعدتها: كيف لعب رتب).\n` +
               `• *صراحة* ➔ أسئلة صراحة وجرأة قوية وممتعة.\n` +
               `• *اكس او* ➔ لعبة التحدي إكس أو (XO) ضد أصدقائك أو البوت.`;
    }

    return null;
}

// =========================================================================
// 💬 [تم إلغاء ميزة الـ AI بالكامل بناءً على طلب المستخدم]
// =========================================================================
export async function handleAiConversation() {
    return false;
}

export default datelsHandler;
