import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getBotLanguage, translateTextArray } from './lang.js';
import { decryptPollVote, getKeyAuthor, jidNormalizedUser } from '@whiskeysockets/baileys';
import { loadLocalDB } from './database.js';

const POLL_TTL_MS = 24 * 60 * 60 * 1000; // 24 ساعة صلاحية للاستطلاع التفاعلي
const MAX_STORED_POLLS = 250;
const sentPollsStore = new Map();
let cacheLoadedFromDisk = false;

function getCacheFilePath() {
    return path.join(process.cwd(), 'sessions', 'poll_cache.json');
}

function loadPollCacheOnce() {
    if (cacheLoadedFromDisk) return;
    cacheLoadedFromDisk = true;
    try {
        const cachePath = getCacheFilePath();
        if (!fs.existsSync(cachePath)) return;
        const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        const now = Date.now();
        if (raw && typeof raw === 'object') {
            for (const [pollId, rec] of Object.entries(raw)) {
                if (!rec || !rec.messageSecretB64 || !rec.optionMap) continue;
                if (now - (rec.createdAt || 0) > POLL_TTL_MS) continue;
                sentPollsStore.set(pollId, rec);
            }
        }
    } catch (_) {}
}

function savePollCacheSafe() {
    try {
        const sessionsDir = path.join(process.cwd(), 'sessions');
        if (!fs.existsSync(sessionsDir)) return;
        const now = Date.now();
        const serializable = {};
        for (const [pollId, rec] of sentPollsStore.entries()) {
            if (now - (rec.createdAt || 0) <= POLL_TTL_MS) {
                serializable[pollId] = rec;
            }
        }
        fs.writeFileSync(getCacheFilePath(), JSON.stringify(serializable), 'utf8');
    } catch (_) {}
}

function pruneOldPolls() {
    const now = Date.now();
    for (const [pollId, rec] of sentPollsStore.entries()) {
        if (now - (rec.createdAt || 0) > POLL_TTL_MS) {
            sentPollsStore.delete(pollId);
        }
    }
    while (sentPollsStore.size > MAX_STORED_POLLS) {
        const oldestKey = sentPollsStore.keys().next().value;
        if (!oldestKey) break;
        sentPollsStore.delete(oldestKey);
    }
}

export function trimPollCache(maxKeep = 120) {
    pruneOldPolls();
    while (sentPollsStore.size > maxKeep) {
        const oldestKey = sentPollsStore.keys().next().value;
        if (!oldestKey) break;
        sentPollsStore.delete(oldestKey);
    }
}

export function cleanPhoneNum(jid) {
    return String(jid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function loadLidMapSafe() {
    try {
        const db = loadLocalDB();
        return db?.lidMap && typeof db.lidMap === 'object' ? db.lidMap : {};
    } catch (_) {
        return {};
    }
}

function getSubBotBannedListSafe(conn, botIdKey = null) {
    const out = [];
    if (Array.isArray(conn?.subBotConfig?.bannedUsers)) {
        out.push(...conn.subBotConfig.bannedUsers);
    }
    const subPhone = cleanPhoneNum(
        conn?.subBotConfig?.phone ||
        conn?.subBotPhone ||
        (botIdKey && botIdKey !== 'main_bot' ? botIdKey : '') ||
        conn?.user?.id
    );
    if (subPhone) {
        try {
            const cfgPath = path.join(process.cwd(), 'sessions', 'sub_bots', subPhone, 'config.json');
            if (fs.existsSync(cfgPath)) {
                const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
                if (Array.isArray(cfg?.bannedUsers)) out.push(...cfg.bannedUsers);
            }
        } catch (_) {}
    }
    return out;
}

function isPollVoterBanned(conn, voterCandidates = [], botIdKey = null) {
    try {
        const db = loadLocalDB();
        const lidMap = db?.lidMap && typeof db.lidMap === 'object' ? db.lidMap : {};
        const voterTokens = buildIdentityTokens(voterCandidates, lidMap);
        if (voterTokens.size === 0) return false;

        const ownerTokens = buildIdentityTokens(['201129249396', '01129249396', '194961618301016'], lidMap);
        for (const tok of voterTokens) {
            if (ownerTokens.has(tok)) return false;
        }

        const isSub = Boolean(conn?.isSubBot || conn?.subBotPhone || conn?.subBotConfig || (botIdKey && botIdKey !== 'main_bot' && botIdKey !== 'sub'));
        const bannedList = isSub
            ? getSubBotBannedListSafe(conn, botIdKey)
            : (Array.isArray(db?.bannedUsers) ? db.bannedUsers : []);
        if (!Array.isArray(bannedList) || bannedList.length === 0) return false;

        const bannedTokens = buildIdentityTokens(bannedList, lidMap);
        for (const tok of voterTokens) {
            if (bannedTokens.has(tok)) return true;
        }
        return false;
    } catch (_) {
        return false;
    }
}

function buildIdentityTokens(candidates = [], lidMap = {}) {
    const tokens = new Set();
    const list = Array.isArray(candidates) ? candidates : [candidates];
    const addNumWithVariants = (num) => {
        if (!num) return;
        tokens.add(num);
        if (num.startsWith('01') && num.length === 11) tokens.add(`20${num.slice(1)}`);
        if (num.startsWith('201') && num.length === 12) tokens.add(`0${num.slice(2)}`);
    };

    for (const raw of list) {
        if (!raw) continue;
        const str = String(raw).trim();
        if (!str) continue;
        if (str.includes('@')) {
            try { tokens.add(jidNormalizedUser(str).toLowerCase()); } catch (_) { tokens.add(str.toLowerCase()); }
        }
        const digits = cleanPhoneNum(str);
        if (!digits) continue;
        addNumWithVariants(digits);

        const mapped = lidMap?.[digits];
        if (mapped) {
            addNumWithVariants(cleanPhoneNum(mapped));
        }
        for (const [k, v] of Object.entries(lidMap || {})) {
            if (cleanPhoneNum(v) === digits) {
                addNumWithVariants(cleanPhoneNum(k));
            }
        }
    }
    return tokens;
}

async function enrichAllowedVoters(conn, allowedVoters) {
    if (!allowedVoters) return null;
    const rawList = (Array.isArray(allowedVoters) ? allowedVoters : [allowedVoters])
        .map(v => String(v || '').trim())
        .filter(Boolean);
    if (rawList.length === 0) return null;

    const out = new Set();
    const lidMapping = conn?.signalRepository?.lidMapping;
    for (const item of rawList) {
        out.add(item);
        if (item.includes('@')) {
            try { out.add(jidNormalizedUser(item)); } catch (_) {}
        }
        if (lidMapping && item.includes('@')) {
            try {
                if (item.endsWith('@lid') && typeof lidMapping.getPNForLID === 'function') {
                    const pn = await lidMapping.getPNForLID(item);
                    if (pn) out.add(jidNormalizedUser(pn));
                } else if (item.endsWith('@s.whatsapp.net') && typeof lidMapping.getLIDForPN === 'function') {
                    const lid = await lidMapping.getLIDForPN(item);
                    if (lid) out.add(jidNormalizedUser(lid));
                }
            } catch (_) {}
        }
    }
    return Array.from(out);
}

function isVoterAllowed(record, incomingCandidates = []) {
    if (!Array.isArray(record?.allowedVoters) || record.allowedVoters.length === 0) {
        return true;
    }
    const lidMap = loadLidMapSafe();
    const allowedTokens = buildIdentityTokens(record.allowedVoters, lidMap);
    if (allowedTokens.size === 0) return true;
    const voterTokens = buildIdentityTokens(incomingCandidates, lidMap);
    for (const tok of voterTokens) {
        if (allowedTokens.has(tok)) return true;
    }
    return false;
}

export function getConnBotIdKey(conn) {
    if (!conn) return 'main_bot';
    if (conn.isSubBot || conn.subBotPhone || conn.subBotConfig) {
        const subPhone = cleanPhoneNum(conn.subBotConfig?.phone || conn.subBotPhone || conn.user?.id);
        return subPhone || 'sub';
    }
    return 'main_bot';
}

export function hashPollOption(optionName) {
    return crypto.createHash('sha256').update(Buffer.from(String(optionName || ''), 'utf8')).digest('hex');
}

function unwrapMessageContent(message) {
    let msg = message;
    let guard = 0;
    while (msg && guard < 6 && (msg.ephemeralMessage || msg.viewOnceMessage || msg.viewOnceMessageV2 || msg.documentWithCaptionMessage)) {
        msg = msg.ephemeralMessage?.message ||
              msg.viewOnceMessage?.message ||
              msg.viewOnceMessageV2?.message ||
              msg.documentWithCaptionMessage?.message ||
              msg;
        guard++;
    }
    return msg;
}

/**
 * إغلاق وحذف استطلاعات البوت من الشات (حسب batchId أو pollMsgId أو scope)
 */
async function deletePollRecords(conn, recordsToClose = []) {
    if (!recordsToClose.length) return;
    for (const rec of recordsToClose) {
        if (rec?.pollMsgId) sentPollsStore.delete(rec.pollMsgId);
    }
    savePollCacheSafe();
    if (!conn || typeof conn.sendMessage !== 'function') return;
    for (const rec of recordsToClose) {
        if (rec?.chatJid && rec?.creationKey?.id) {
            try {
                await conn.sendMessage(rec.chatJid, { delete: rec.creationKey }).catch(() => {});
            } catch (_) {}
        }
    }
}

export async function closePollsByScope(conn, chatJid, botIdKey = null, chatScopeKey = null) {
    if (!chatJid || !chatScopeKey) return;
    loadPollCacheOnce();
    const resolvedBotIdKey = botIdKey || getConnBotIdKey(conn);
    const toClose = [];
    for (const rec of sentPollsStore.values()) {
        if (rec.chatJid === chatJid && rec.chatScopeKey === chatScopeKey && (!resolvedBotIdKey || rec.botIdKey === resolvedBotIdKey)) {
            toClose.push(rec);
        }
    }
    if (toClose.length > 0) {
        await deletePollRecords(conn, toClose);
    }
}

export async function closePollsByBatch(conn, batchId, fallbackPollId = null) {
    loadPollCacheOnce();
    const toClose = [];
    for (const rec of sentPollsStore.values()) {
        if ((batchId && rec.batchId === batchId) || (fallbackPollId && rec.pollMsgId === fallbackPollId)) {
            toClose.push(rec);
        }
    }
    if (toClose.length > 0) {
        await deletePollRecords(conn, toClose);
    }
}

/**
 * إرسال استطلاع واتساب تفاعلي آمن 100% ومربوط بأوامر البوت
 */
export async function sendCommandPoll(conn, jid, {
    title,
    options = [],
    selectableCount = 1,
    quoted = null,
    botIdKey = null,
    deleteOnVote = true,
    closeOnCommands = [],
    allowedVoters = null,
    batchId = null,
    chatScopeKey = null,
    _skipScopeCleanup = false
} = {}) {
    if (!conn || typeof conn.sendMessage !== 'function' || !jid) return null;
    loadPollCacheOnce();

    const resolvedBotIdKey = botIdKey || getConnBotIdKey(conn);
    if (chatScopeKey && !_skipScopeCleanup) {
        await closePollsByScope(conn, jid, resolvedBotIdKey, chatScopeKey);
    }

    const cleanOptions = [];
    const seenLabels = new Set();
    for (const opt of options) {
        if (!opt || !opt.label || !opt.command) continue;
        let label = String(opt.label).trim().slice(0, 95);
        if (!label) continue;
        let suffix = 2;
        const baseLabel = label;
        while (seenLabels.has(label)) {
            label = `${baseLabel} (${suffix++})`;
        }
        seenLabels.add(label);
        cleanOptions.push({ label, command: String(opt.command).trim() });
        if (cleanOptions.length >= 12) break; // الحد الأقصى المعتمد من واتساب لكل استطلاع هو 12 اختيار
    }

    if (cleanOptions.length === 0) return null;

    // 🌍 ترجمة عنوان وخيارات الاستطلاع قبل التشفير/الـ hash لو لغة البوت غير العربية عشان التصويت يشتغل 100% بكل اللغات
    let finalTitle = String(title || 'اختر أمراً:').slice(0, 240);
    const botLang = getBotLanguage(conn);
    if (botLang && botLang.code && botLang.code !== 'ar') {
        try {
            const toTranslate = [finalTitle, ...cleanOptions.map(o => o.label)];
            const translatedList = await translateTextArray(toTranslate, botLang.code);
            if (Array.isArray(translatedList) && translatedList.length === toTranslate.length) {
                finalTitle = String(translatedList[0] || finalTitle).slice(0, 240);
                const usedTrLabels = new Set();
                for (let i = 0; i < cleanOptions.length; i++) {
                    let lbl = String(translatedList[i + 1] || cleanOptions[i].label).trim().slice(0, 95);
                    if (!lbl) lbl = cleanOptions[i].label;
                    let dup = 2;
                    const baseLbl = lbl;
                    while (usedTrLabels.has(lbl)) {
                        lbl = `${baseLbl} (${dup++})`;
                    }
                    usedTrLabels.add(lbl);
                    cleanOptions[i].label = lbl;
                }
            }
        } catch (_) {}
    }

    const messageSecret = crypto.randomBytes(32);
    const optionMap = {};
    const values = [];
    for (const item of cleanOptions) {
        values.push(item.label);
        optionMap[hashPollOption(item.label)] = {
            label: item.label,
            command: item.command
        };
    }

    const sendOpts = quoted ? { quoted } : {};
    let sentMsg = null;
    try {
        sentMsg = await conn.sendMessage(jid, {
            poll: {
                name: finalTitle,
                values,
                selectableCount: Math.max(1, Math.min(selectableCount, values.length)),
                messageSecret
            }
        }, sendOpts);
    } catch (err) {
        console.error('⚠️ [Polls] تعذر إرسال الاستطلاع التفاعلي:', err?.message || err);
        return null;
    }

    const pollMsgId = sentMsg?.key?.id;
    if (!pollMsgId) return sentMsg;

    const creatorCandidates = [];
    try {
        if (sentMsg?.key?.participant) creatorCandidates.push(jidNormalizedUser(sentMsg.key.participant));
        if (conn.user?.id) creatorCandidates.push(jidNormalizedUser(conn.user.id));
        if (conn.user?.lid) creatorCandidates.push(jidNormalizedUser(conn.user.lid));
        if (jid && !jid.endsWith('@g.us')) creatorCandidates.push(jidNormalizedUser(conn.user?.id || jid));
    } catch (_) {}

    const creationKey = {
        remoteJid: sentMsg?.key?.remoteJid || jid,
        fromMe: true,
        id: pollMsgId
    };
    if (sentMsg?.key?.participant) {
        creationKey.participant = sentMsg.key.participant;
    }

    const resolvedAllowedVoters = await enrichAllowedVoters(conn, allowedVoters);

    const record = {
        pollMsgId,
        batchId: batchId || pollMsgId,
        chatScopeKey: chatScopeKey || null,
        deleteOnVote: deleteOnVote !== false,
        closeOnCommands: Array.isArray(closeOnCommands) ? closeOnCommands : [],
        allowedVoters: resolvedAllowedVoters,
        creationKey,
        botIdKey: resolvedBotIdKey,
        chatJid: jid,
        creatorJids: Array.from(new Set(creatorCandidates.filter(Boolean))),
        messageSecretB64: messageSecret.toString('base64'),
        optionMap,
        createdAt: Date.now()
    };

    sentPollsStore.set(pollMsgId, record);
    pruneOldPolls();
    savePollCacheSafe();
    return sentMsg;
}

/**
 * إرسال استطلاع مقسم تلقائياً لصفحات إذا زاد عدد الأوامر عن 12 خياراً
 */
export async function sendCommandPollPages(conn, jid, {
    title,
    options = [],
    quoted = null,
    botIdKey = null,
    backOption = null,
    deleteOnVote = true,
    closeOnCommands = [],
    allowedVoters = null,
    chatScopeKey = null
} = {}) {
    if (!Array.isArray(options) || options.length === 0) return [];
    const results = [];
    const batchId = `batch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const resolvedBotIdKey = botIdKey || getConnBotIdKey(conn);

    if (chatScopeKey) {
        await closePollsByScope(conn, jid, resolvedBotIdKey, chatScopeKey);
    }

    if (options.length <= 12) {
        const res = await sendCommandPoll(conn, jid, {
            title,
            options,
            quoted,
            botIdKey: resolvedBotIdKey,
            deleteOnVote,
            closeOnCommands,
            allowedVoters,
            batchId,
            chatScopeKey,
            _skipScopeCleanup: true
        });
        if (res) results.push(res);
        return results;
    }

    const pageSize = backOption ? 11 : 12;
    const totalPages = Math.ceil(options.length / pageSize);

    for (let i = 0; i < totalPages; i++) {
        const slice = options.slice(i * pageSize, (i + 1) * pageSize);
        if (backOption && !slice.some(o => o.command === backOption.command)) {
            slice.push(backOption);
        }
        const pageTitle = `${title} (${i + 1}/${totalPages})`;
        const res = await sendCommandPoll(conn, jid, {
            title: pageTitle,
            options: slice,
            quoted: i === 0 ? quoted : null,
            botIdKey: resolvedBotIdKey,
            deleteOnVote,
            closeOnCommands,
            allowedVoters,
            batchId,
            chatScopeKey,
            _skipScopeCleanup: true
        });
        if (res) results.push(res);
        if (i < totalPages - 1) {
            await new Promise((r) => setTimeout(r, 700));
        }
    }
    return results;
}

/**
 * فك تشفير ضغطة المستخدم على استطلاع تفاعلي وتحويلها لأمر نصي جاهز للتنفيذ
 */
export function decryptIncomingPollVote(mek, conn, botIdKey = null) {
    if (!mek || !mek.message) return null;
    const unwrapped = unwrapMessageContent(mek.message);
    const pollUpdate = unwrapped?.pollUpdateMessage;
    if (!pollUpdate || !pollUpdate.pollCreationMessageKey || !pollUpdate.vote) {
        return null;
    }

    loadPollCacheOnce();

    const creationKey = pollUpdate.pollCreationMessageKey;
    const pollMsgId = creationKey.id;
    if (!pollMsgId) return { ignored: true };

    const record = sentPollsStore.get(pollMsgId);
    if (!record) {
        // استطلاع عادي من عضو في الجروب لا يخص البوت
        return { ignored: true };
    }

    const myBotKey = botIdKey || getConnBotIdKey(conn);
    if (record.botIdKey && myBotKey && record.botIdKey !== myBotKey) {
        // الاستطلاع يخص بوت آخر في نفس الجروب (منع التكرار وتضارب البوتات)
        return { ignored: true };
    }
    if (Array.isArray(record.creatorJids) && record.creatorJids.length > 0 && conn?.user?.id) {
        const myPhone = cleanPhoneNum(conn.user.id);
        const myLidPhone = cleanPhoneNum(conn.user.lid);
        const matchesCreator = record.creatorJids.some(c => {
            const cp = cleanPhoneNum(c);
            return cp && (cp === myPhone || (myLidPhone && cp === myLidPhone));
        });
        if (!matchesCreator) {
            return { ignored: true };
        }
    }

    const pollEncKey = Buffer.from(record.messageSecretB64, 'base64');
    const mePn = conn?.user?.id ? jidNormalizedUser(conn.user.id) : '';
    const meLid = conn?.user?.lid ? jidNormalizedUser(conn.user.lid) : '';

    const creatorSet = new Set(record.creatorJids || []);
    if (creationKey.participant) {
        try { creatorSet.add(jidNormalizedUser(creationKey.participant)); } catch (_) {}
    }
    if (mePn) creatorSet.add(mePn);
    if (meLid) creatorSet.add(meLid);
    if (mek.key?.remoteJid && !mek.key.remoteJid.endsWith('@g.us')) {
        if (mePn) creatorSet.add(mePn);
    }

    const voterSet = new Set();
    const pushVoter = (v) => {
        if (!v) return;
        try { voterSet.add(jidNormalizedUser(v)); } catch (_) { voterSet.add(v); }
    };
    if (mePn) {
        try { pushVoter(getKeyAuthor(mek.key, mePn)); } catch (_) {}
    }
    if (meLid) {
        try { pushVoter(getKeyAuthor(mek.key, meLid)); } catch (_) {}
    }
    pushVoter(mek.key?.participant);
    pushVoter(mek.key?.participantAlt);
    pushVoter(mek.key?.remoteJidAlt);
    if (!mek.key?.remoteJid?.endsWith('@g.us')) {
        if (mek.key?.fromMe) {
            pushVoter(mePn);
            pushVoter(meLid);
        } else {
            pushVoter(mek.key?.remoteJid);
        }
    }

    let decryptedVote = null;
    let matchedVoterJid = '';

    for (const pollCreatorJid of creatorSet) {
        for (const voterJid of voterSet) {
            try {
                const candidate = decryptPollVote(pollUpdate.vote, {
                    pollEncKey,
                    pollCreatorJid,
                    pollMsgId,
                    voterJid
                });
                if (candidate) {
                    decryptedVote = candidate;
                    matchedVoterJid = voterJid;
                    break;
                }
            } catch (_) {}
        }
        if (decryptedVote) break;
    }

    if (!decryptedVote) {
        return { ignored: true };
    }

    const selectedOptions = Array.isArray(decryptedVote.selectedOptions) ? decryptedVote.selectedOptions : [];
    if (selectedOptions.length === 0) {
        // قام المستخدم بإلغاء تحديد اختياره فقط بدون اختيار أمر جديد
        return { ignored: true };
    }

    const voterCheckCandidates = [
        matchedVoterJid,
        mek.key?.participant,
        mek.key?.participantAlt,
        mek.key?.remoteJidAlt,
        ...(!mek.key?.remoteJid?.endsWith('@g.us')
            ? (mek.key?.fromMe ? [mePn, meLid] : [mek.key?.remoteJid])
            : [])
    ].filter(Boolean);

    if (isPollVoterBanned(conn, voterCheckCandidates, myBotKey)) {
        // تجاهل تصويت المستخدم المحظور بالكامل بدون رد أو رياكشن أو مسح الاستطلاع
        return { ignored: true };
    }

    if (!isVoterAllowed(record, voterCheckCandidates)) {
        // تجاهل تصويت غير صاحب الدور دون إغلاق أو مسح الاستطلاع
        return { ignored: true };
    }

    for (let i = selectedOptions.length - 1; i >= 0; i--) {
        const hashHex = Buffer.from(selectedOptions[i]).toString('hex');
        const matchedOpt = record.optionMap?.[hashHex];
        if (matchedOpt && matchedOpt.command) {
            const shouldCloseNow = Boolean(
                record.deleteOnVote !== false ||
                (Array.isArray(record.closeOnCommands) && record.closeOnCommands.includes(matchedOpt.command))
            );
            if (shouldCloseNow) {
                // إغلاق وحذف الاستطلاع (وكافة صفحاته) فوراً لمنع الزحمة وتكرار الضغط في الجروب
                void closePollsByBatch(conn, record.batchId, record.pollMsgId);
            }
            return {
                ignored: false,
                commandText: matchedOpt.command,
                selectedLabel: matchedOpt.label,
                voterJid: matchedVoterJid,
                closedPoll: shouldCloseNow,
                record
            };
        }
    }

    return { ignored: true };
}
