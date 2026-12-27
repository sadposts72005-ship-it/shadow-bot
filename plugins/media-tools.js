import fs from 'fs';
import path from 'path';
import { downloadContentFromMessage, downloadMediaMessage } from '@whiskeysockets/baileys';
import { sendCommandPoll, getConnBotIdKey } from '../core/polls.js';

// ═════════════════════════════════════════════════════════════════════════════
// 🕵️‍♂️ كاش خفيف جداً للرسائل المحذوفة (Anti-Delete) — محدود لحماية رام 256 MB
// لا يحفظ أي ملفات ميديا في الرام؛ فقط النص والبيانات الخفيفة (< 300 KB إجمالاً)
// ═════════════════════════════════════════════════════════════════════════════
const recentChatMsgsCache = new Map(); // chatScope -> Map<msgId, entry>
const recentMsgById = new Map();       // `${botKey}_${msgId}` -> { scope, entry }
const deletedMsgsCache = new Map();    // chatScope -> Array<deletedEntry>
const persistedViewOnceMap = new Map(); // msgId -> lightweight viewOnce metadata (survives restarts)

const MAX_TRACKED_CHATS = 150;
const MAX_MSGS_PER_CHAT = 40;
const MAX_BY_ID_ENTRIES = 2500;
const MAX_DELETED_CHATS = 100;
const MAX_DELETED_PER_CHAT = 15;
const MAX_PERSISTED_VIEWONCE = 40;
const VIEWONCE_META_FILE = path.join(process.cwd(), 'sessions', 'viewonce_meta.json');

function toBase64IfBuf(v) {
    if (!v) return '';
    if (Buffer.isBuffer(v)) return v.toString('base64');
    if (v instanceof Uint8Array) return Buffer.from(v).toString('base64');
    if (typeof v === 'string') return v;
    return '';
}

function hydrateMediaObj(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const mk = obj.mediaKeyB64
        ? Buffer.from(obj.mediaKeyB64, 'base64')
        : (Buffer.isBuffer(obj.mediaKey) ? obj.mediaKey : (obj.mediaKey instanceof Uint8Array ? Buffer.from(obj.mediaKey) : (typeof obj.mediaKey === 'string' ? Buffer.from(obj.mediaKey, 'base64') : null)));
    if (!mk || (!obj.directPath && !obj.url)) return null;
    return {
        url: obj.url || '',
        directPath: obj.directPath || '',
        mediaKey: mk,
        ...(obj.fileEncSha256B64 ? { fileEncSha256: Buffer.from(obj.fileEncSha256B64, 'base64') } : (obj.fileEncSha256 ? { fileEncSha256: obj.fileEncSha256 } : {})),
        ...(obj.fileSha256B64 ? { fileSha256: Buffer.from(obj.fileSha256B64, 'base64') } : (obj.fileSha256 ? { fileSha256: obj.fileSha256 } : {})),
        mimetype: obj.mimetype || '',
        ptt: Boolean(obj.ptt),
        seconds: Number(obj.seconds || 0)
    };
}

// تحميل مفاتيح آخر 40 رسالة (عرض لمرة واحدة) عند التشغيل عشان أمر (كشف) يشتغل حتى بعد ريستارت السيرفر
try {
    if (fs.existsSync(VIEWONCE_META_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(VIEWONCE_META_FILE, 'utf8') || '[]');
        if (Array.isArray(parsed)) {
            for (const item of parsed.slice(-MAX_PERSISTED_VIEWONCE)) {
                if (!item?.id) continue;
                const hydrated = hydrateMediaObj(item.mediaObj);
                if (hydrated) {
                    persistedViewOnceMap.set(item.id, { ...item, mediaObj: hydrated });
                }
            }
        }
    }
} catch (_) {}

let _voSaveTimer = null;
function schedulePersistViewOnceMeta() {
    if (_voSaveTimer) return;
    _voSaveTimer = setTimeout(() => {
        _voSaveTimer = null;
        try {
            const dir = path.dirname(VIEWONCE_META_FILE);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const arr = Array.from(persistedViewOnceMap.values()).slice(-MAX_PERSISTED_VIEWONCE).map(item => ({
                id: item.id,
                chatJid: item.chatJid,
                botKey: item.botKey,
                msgKey: item.msgKey,
                senderJid: item.senderJid,
                senderAltJid: item.senderAltJid,
                senderNum: item.senderNum,
                text: item.text,
                mediaType: item.mediaType,
                sentAt: item.sentAt,
                mediaObj: {
                    url: item.mediaObj?.url || '',
                    directPath: item.mediaObj?.directPath || '',
                    mediaKeyB64: toBase64IfBuf(item.mediaObj?.mediaKey),
                    fileEncSha256B64: toBase64IfBuf(item.mediaObj?.fileEncSha256),
                    fileSha256B64: toBase64IfBuf(item.mediaObj?.fileSha256),
                    mimetype: item.mediaObj?.mimetype || '',
                    ptt: Boolean(item.mediaObj?.ptt),
                    seconds: Number(item.mediaObj?.seconds || 0)
                }
            }));
            fs.writeFileSync(VIEWONCE_META_FILE, JSON.stringify(arr), 'utf8');
        } catch (_) {}
    }, 800);
}

function normalizeAr(text) {
    if (!text) return '';
    return String(text)
        .trim()
        .toLowerCase()
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي');
}

function cleanNum(jid) {
    if (!jid) return '';
    return String(jid).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function getChatScope(currentConn, from) {
    const botKey = getConnBotIdKey(currentConn) || 'main';
    return `${botKey}_${from}`;
}

function isViewOnceWrapper(m) {
    let cur = m;
    let depth = 0;
    while (cur && depth < 10) {
        depth++;
        if (cur.viewOnceMessage?.message || cur.viewOnceMessageV2?.message || cur.viewOnceMessageV2Extension?.message) {
            return true;
        }
        if (cur.imageMessage?.viewOnce || cur.videoMessage?.viewOnce || cur.audioMessage?.viewOnce || cur.ptvMessage?.viewOnce) {
            return true;
        }
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else break;
    }
    return false;
}

function unwrapMsg(m) {
    let cur = m;
    let depth = 0;
    while (cur && depth < 10) {
        depth++;
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else if (cur.associatedChildMessage?.message) cur = cur.associatedChildMessage.message;
        else if (cur.editedMessage?.message) cur = cur.editedMessage.message;
        else break;
    }
    return cur;
}

function toSafeByteLength(val) {
    if (!val) return 0;
    if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
    if (typeof val === 'bigint') return Number(val);
    if (typeof val === 'string') {
        const n = Number(val);
        return Number.isFinite(n) ? n : 0;
    }
    if (typeof val === 'object') {
        if (typeof val.toNumber === 'function') {
            try {
                const n = val.toNumber();
                return Number.isFinite(n) ? n : 0;
            } catch (_) {}
        }
        if (typeof val.low === 'number') return val.low >>> 0;
    }
    return 0;
}

function hasDownloadableMedia(obj) {
    return Boolean(obj && obj.mediaKey && (obj.directPath || obj.url));
}

function extractLightSummary(raw) {
    if (!raw || typeof raw !== 'object') return { text: '', mediaLabel: '', mediaType: '', mediaObj: null };
    if (raw.conversation) return { text: raw.conversation.slice(0, 350), mediaLabel: '', mediaType: '', mediaObj: null };
    if (raw.extendedTextMessage?.text) return { text: raw.extendedTextMessage.text.slice(0, 350), mediaLabel: '', mediaType: '', mediaObj: null };
    if (raw.imageMessage) {
        const im = raw.imageMessage;
        const sizeBytes = toSafeByteLength(im.fileLength);
        const mediaObj = (hasDownloadableMedia(im) && sizeBytes <= 15 * 1024 * 1024)
            ? {
                url: im.url,
                directPath: im.directPath,
                mediaKey: im.mediaKey,
                fileEncSha256: im.fileEncSha256,
                fileSha256: im.fileSha256,
                mimetype: im.mimetype || 'image/jpeg'
            }
            : null;
        return { text: (im.caption || '').slice(0, 300), mediaLabel: '🖼️ صورة', mediaType: mediaObj ? 'image' : '', mediaObj };
    }
    if (raw.videoMessage || raw.ptvMessage) {
        const vm = raw.videoMessage || raw.ptvMessage;
        const sizeBytes = toSafeByteLength(vm.fileLength);
        const mediaObj = (hasDownloadableMedia(vm) && sizeBytes <= 25 * 1024 * 1024)
            ? {
                url: vm.url,
                directPath: vm.directPath,
                mediaKey: vm.mediaKey,
                fileEncSha256: vm.fileEncSha256,
                fileSha256: vm.fileSha256,
                mimetype: vm.mimetype || 'video/mp4',
                seconds: Number(vm.seconds || 0)
            }
            : null;
        return { text: (vm.caption || '').slice(0, 300), mediaLabel: '🎥 فيديو', mediaType: mediaObj ? 'video' : '', mediaObj };
    }
    if (raw.audioMessage) {
        const am = raw.audioMessage;
        const sizeBytes = toSafeByteLength(am.fileLength);
        const mediaObj = (hasDownloadableMedia(am) && sizeBytes <= 8 * 1024 * 1024)
            ? {
                url: am.url,
                directPath: am.directPath,
                mediaKey: am.mediaKey,
                fileEncSha256: am.fileEncSha256,
                fileSha256: am.fileSha256,
                mimetype: am.mimetype || 'audio/ogg; codecs=opus',
                ptt: Boolean(am.ptt),
                seconds: Number(am.seconds || 0)
            }
            : null;
        return { text: '', mediaLabel: am.ptt ? '🎙️ فويس (رسالة صوتية)' : '🎵 ملف صوتي', mediaType: mediaObj ? 'audio' : '', mediaObj };
    }
    if (raw.stickerMessage) return { text: '', mediaLabel: '🎭 استيكر', mediaType: '', mediaObj: null };
    if (raw.documentMessage) return { text: (raw.documentMessage.fileName || raw.documentMessage.caption || '').slice(0, 200), mediaLabel: '📄 ملف', mediaType: '', mediaObj: null };
    if (raw.contactMessage || raw.contactsArrayMessage) return { text: '', mediaLabel: '👤 جهة اتصال', mediaType: '', mediaObj: null };
    if (raw.locationMessage) return { text: '', mediaLabel: '📍 موقع', mediaType: '', mediaObj: null };
    return { text: '', mediaLabel: '', mediaType: '', mediaObj: null };
}

/**
 * تنزيل الصورة أو الفويس المحذوف عند الطلب فقط (بدون تخزين ملفات ثقيلة في الرام)
 */
async function downloadRevokedMediaBuffer(item) {
    if (!item?.mediaObj || !item?.mediaType) return null;
    try {
        const stream = await downloadContentFromMessage(item.mediaObj, item.mediaType);
        const chunks = [];
        let total = 0;
        for await (const c of stream) {
            total += c.length;
            if (total > 6 * 1024 * 1024) return null;
            chunks.push(c);
        }
        const buf = Buffer.concat(chunks);
        return buf.length > 0 ? buf : null;
    } catch (_) {
        return null;
    }
}

/**
 * إرسال قائمة الرسائل المحذوفة مع إعادة إرسال الصور والفويسات المحذوفة فعلياً
 */
async function sendRecoveredDeletedItems(currentConn, from, mek, items, headerText) {
    const mentions = [...new Set(items.map(x => x.senderAltJid || x.senderJid).filter(Boolean))];
    const lines = items.map((item, idx) => formatDeletedItem(item, idx)).join('\n\n');
    await currentConn.sendMessage(from, {
        text: `${headerText}\n\n${lines}`,
        mentions
    }, { quoted: mek });

    // إعادة إرسال الصور والفويسات المحذوفة عند الطلب (بحد أقصى 3 ميديا في المرة لحماية السيرفر)
    let sentMedia = 0;
    for (const item of items) {
        if (sentMedia >= 3) break;
        if (!item?.mediaObj || (item.mediaType !== 'image' && item.mediaType !== 'audio')) continue;
        let buf = await downloadRevokedMediaBuffer(item);
        if (!buf) continue;
        try {
            const who = item.senderNum ? `@${item.senderNum}` : (item.pushName || 'مستخدم');
            const itemMentions = (item.senderAltJid || item.senderJid) ? [item.senderAltJid || item.senderJid] : [];
            if (item.mediaType === 'image') {
                await currentConn.sendMessage(from, {
                    image: buf,
                    caption: `🖼️ *صورة محذوفة من:* ${who}${item.text ? `\n💬 ${item.text}` : ''}`,
                    mentions: itemMentions
                }, { quoted: mek });
            } else if (item.mediaType === 'audio') {
                await currentConn.sendMessage(from, {
                    audio: buf,
                    mimetype: item.mediaObj.mimetype || 'audio/ogg; codecs=opus',
                    ptt: Boolean(item.mediaObj.ptt),
                    ...(item.mediaObj.seconds > 0 ? { seconds: item.mediaObj.seconds } : {})
                }, { quoted: mek });
            }
            sentMedia++;
        } catch (_) {}
        buf = null;
    }
}

function commitRevokedEntry(currentConn, fallbackFrom, targetId, revokedByJid = '') {
    if (!targetId) return false;
    const botKey = getConnBotIdKey(currentConn) || 'main';
    const byIdKey = `${botKey}_${targetId}`;
    let found = recentMsgById.get(byIdKey);
    let scope = found?.scope || (fallbackFrom ? `${botKey}_${fallbackFrom}` : '');
    let original = found?.entry || null;

    if (!original && scope) {
        const chatMap = recentChatMsgsCache.get(scope);
        if (chatMap && chatMap.has(targetId)) {
            original = chatMap.get(targetId);
        }
    }
    if (!original) return false;

    recentMsgById.delete(byIdKey);
    const chatMap = recentChatMsgsCache.get(scope);
    if (chatMap) chatMap.delete(targetId);

    // منع تكرار تسجيل نفس الرسالة المحذوفة إذا وصلت عبر messages.upsert و messages.update معاً
    let delList = deletedMsgsCache.get(scope);
    if (!delList) {
        delList = [];
        deletedMsgsCache.set(scope, delList);
        while (deletedMsgsCache.size > MAX_DELETED_CHATS) {
            deletedMsgsCache.delete(deletedMsgsCache.keys().next().value);
        }
    }
    if (delList.some(x => x.id === original.id)) return true;

    delList.push({
        ...original,
        deletedByNum: cleanNum(revokedByJid),
        deletedAt: Date.now()
    });
    if (delList.length > MAX_DELETED_PER_CHAT) {
        delList.shift();
    }
    return true;
}

/**
 * تسجيل الرسائل التي يرسلها البوت نفسه عبر sendMessage حتى يمكن استرجاعها بأمر (محذوف) لو تم حذفها
 */
export function recordOutgoingMessageForAntiDelete(res, currentConn, from, payload) {
    try {
        const msgId = res?.key?.id;
        const chatJid = res?.key?.remoteJid || from;
        if (!msgId || !chatJid || chatJid === 'status@broadcast' || chatJid.endsWith('@newsletter')) return;
        if (!payload || typeof payload !== 'object' || payload.react || payload.delete) return;

        let text = '';
        let mediaLabel = '';
        if (typeof payload.text === 'string') text = payload.text.slice(0, 350);
        else if (payload.image) { mediaLabel = '🖼️ صورة'; text = String(payload.caption || '').slice(0, 300); }
        else if (payload.video) { mediaLabel = '🎥 فيديو'; text = String(payload.caption || '').slice(0, 300); }
        else if (payload.audio) { mediaLabel = payload.ptt ? '🎙️ فويس' : '🎵 ملف صوتي'; }
        else if (payload.sticker) { mediaLabel = '🎭 استيكر'; }
        else if (payload.document) { mediaLabel = '📄 ملف'; text = String(payload.fileName || payload.caption || '').slice(0, 200); }
        else if (payload.poll?.name) { mediaLabel = '📊 استطلاع'; text = String(payload.poll.name).slice(0, 250); }
        if (!text && !mediaLabel) return;

        const botKey = getConnBotIdKey(currentConn) || 'main';
        const scope = `${botKey}_${chatJid}`;
        const botNum = cleanNum(currentConn?.user?.id || currentConn?.subBotPhone);
        const botJid = botNum ? `${botNum}@s.whatsapp.net` : (currentConn?.user?.id || '');

        let chatMap = recentChatMsgsCache.get(scope);
        if (!chatMap) chatMap = new Map();
        else recentChatMsgsCache.delete(scope);
        recentChatMsgsCache.set(scope, chatMap);
        while (recentChatMsgsCache.size > MAX_TRACKED_CHATS) {
            recentChatMsgsCache.delete(recentChatMsgsCache.keys().next().value);
        }

        const entry = {
            id: msgId,
            senderJid: botJid,
            senderAltJid: botJid,
            senderNum: botNum,
            senderLidNum: botNum,
            pushName: currentConn?.botName || 'البوت',
            text,
            mediaLabel,
            sentAt: Date.now()
        };
        chatMap.set(msgId, entry);
        while (chatMap.size > MAX_MSGS_PER_CHAT) {
            chatMap.delete(chatMap.keys().next().value);
        }
        recentMsgById.set(`${botKey}_${msgId}`, { scope, entry });
        while (recentMsgById.size > MAX_BY_ID_ENTRIES) {
            recentMsgById.delete(recentMsgById.keys().next().value);
        }
    } catch (_) {}
}

/**
 * التقاط أحداث الحذف من حدث messages.delete في Baileys 7
 */
export function recordRevokeFromDelete(deleteEvent, currentConn) {
    try {
        const keys = Array.isArray(deleteEvent?.keys) ? deleteEvent.keys : [];
        let hit = false;
        for (const k of keys) {
            if (k?.id) {
                if (commitRevokedEntry(currentConn, k.remoteJid, k.id, k.participant || k.remoteJid || '')) {
                    hit = true;
                }
            }
        }
        return hit;
    } catch (_) {
        return false;
    }
}

/**
 * التقاط أحداث الحذف للجميع من حدث messages.update في Baileys 7
 * (سواء حذفها صاحب الرسالة أو مشرف/أدمن الجروب)
 */
export function recordRevokeFromUpdate(updateItem, currentConn) {
    try {
        if (!updateItem?.key?.id) return false;
        const upd = updateItem.update || {};
        const isRevoke = upd.messageStubType === 1 || upd.messageStubType === 'REVOKE' || upd.message === null;
        if (!isRevoke) return false;
        const revokedBy = upd.key?.participant || updateItem.key?.participant || updateItem.key?.remoteJid || '';
        return commitRevokedEntry(currentConn, updateItem.key.remoteJid, updateItem.key.id, revokedBy);
    } catch (_) {
        return false;
    }
}

/**
 * تسجيل الرسائل الخفيفة + التقاط رسائل الحذف للجميع (protocolMessage.type === 0)
 */
export function recordMessageForAntiDelete(mek, currentConn) {
    try {
        if (!mek?.message || !mek?.key?.remoteJid) return false;
        const from = mek.key.remoteJid;
        if (from === 'status@broadcast' || from.endsWith('@newsletter')) return false;

        const raw = unwrapMsg(mek.message);
        if (!raw) return false;

        const botKey = getConnBotIdKey(currentConn) || 'main';
        const scope = `${botKey}_${from}`;

        // 1. التقاط رسالة حذف للجميع (REVOKE)
        const proto = raw.protocolMessage;
        if (proto && (proto.type === 0 || proto.type === 'REVOKE') && proto.key?.id) {
            const revokedBy = mek.key.participant || mek.key.remoteJid || '';
            commitRevokedEntry(currentConn, from, proto.key.id, revokedBy);
            return true;
        }

        // 2. تسجيل كل الرسائل الخفيفة الواردة (بما فيها رسائل البوت وصاحب الرقم + مؤشر الصور والفويسات بدون تحميلها للرام)
        if (!mek.key.id) return false;
        const { text, mediaLabel, mediaType, mediaObj } = extractLightSummary(raw);
        if (!text && !mediaLabel) return false;

        let chatMap = recentChatMsgsCache.get(scope);
        if (!chatMap) {
            chatMap = new Map();
        } else {
            // تحديث ترتيب LRU عشان الشات النشط ميتحذفش أبداً
            recentChatMsgsCache.delete(scope);
        }
        recentChatMsgsCache.set(scope, chatMap);
        while (recentChatMsgsCache.size > MAX_TRACKED_CHATS) {
            recentChatMsgsCache.delete(recentChatMsgsCache.keys().next().value);
        }
        const senderJid = mek.key.participant || mek.key.remoteJid;
        const altJid = mek.key.participantAlt || mek.key.remoteJidAlt || '';
        const entry = {
            id: mek.key.id,
            msgKey: {
                remoteJid: mek.key.remoteJid,
                id: mek.key.id,
                fromMe: Boolean(mek.key.fromMe),
                ...(mek.key.participant ? { participant: mek.key.participant } : {})
            },
            senderJid,
            senderAltJid: altJid,
            senderNum: cleanNum(altJid || senderJid) || cleanNum(senderJid),
            senderLidNum: cleanNum(senderJid),
            pushName: (mek.pushName || '').slice(0, 40),
            text,
            mediaLabel,
            mediaType,
            mediaObj,
            isViewOnce: isViewOnceWrapper(mek.message),
            sentAt: Date.now()
        };
        chatMap.set(mek.key.id, entry);
        while (chatMap.size > MAX_MSGS_PER_CHAT) {
            chatMap.delete(chatMap.keys().next().value);
        }

        recentMsgById.set(`${botKey}_${mek.key.id}`, { scope, entry });
        while (recentMsgById.size > MAX_BY_ID_ENTRIES) {
            recentMsgById.delete(recentMsgById.keys().next().value);
        }

        // حفظ مفاتيح رسائل العرض لمرة واحدة على القرص (< 15 KB) لتعمل بأمر (كشف) حتى بعد ريستارت السيرفر
        if (entry.isViewOnce && entry.mediaObj && ['image', 'video', 'audio'].includes(entry.mediaType)) {
            persistedViewOnceMap.set(mek.key.id, {
                id: mek.key.id,
                chatJid: from,
                botKey,
                msgKey: entry.msgKey,
                senderJid: entry.senderJid,
                senderAltJid: entry.senderAltJid,
                senderNum: entry.senderNum,
                text: entry.text,
                mediaType: entry.mediaType,
                mediaObj: entry.mediaObj,
                sentAt: entry.sentAt
            });
            while (persistedViewOnceMap.size > MAX_PERSISTED_VIEWONCE) {
                persistedViewOnceMap.delete(persistedViewOnceMap.keys().next().value);
            }
            schedulePersistViewOnceMeta();
        }
    } catch (_) {}
    return false;
}

export function trimAntiDeleteCaches() {
    while (recentChatMsgsCache.size > 80) {
        recentChatMsgsCache.delete(recentChatMsgsCache.keys().next().value);
    }
    while (recentMsgById.size > 1200) {
        recentMsgById.delete(recentMsgById.keys().next().value);
    }
    while (deletedMsgsCache.size > 60) {
        deletedMsgsCache.delete(deletedMsgsCache.keys().next().value);
    }
}

function formatTimeAgo(ts) {
    const diffSec = Math.max(1, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return `منذ ${diffSec} ثانية`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `منذ ${mins} دقيقة`;
    const hrs = Math.floor(mins / 60);
    return `منذ ${hrs} ساعة`;
}

function formatDeletedItem(item, index) {
    const who = item.senderNum ? `@${item.senderNum}` : (item.pushName || 'مستخدم');
    const when = formatTimeAgo(item.deletedAt || item.sentAt || Date.now());
    let contentLine = '';
    if (item.mediaLabel && item.text) {
        contentLine = `${item.mediaLabel}\n💬 النص: ${item.text}`;
    } else if (item.mediaLabel) {
        contentLine = item.mediaLabel;
    } else {
        contentLine = item.text || 'رسالة فارغة';
    }
    return `*${index + 1})* 👤 ${who}${item.pushName ? ` (${item.pushName})` : ''} — _${when}_\n📝 ${contentLine}`;
}

/**
 * تنزيل صورة من الرسالة الحالية أو من الريبلاي
 */
async function extractImageBuffer(mek, currentConn) {
    const raw = unwrapMsg(mek.message);
    if (raw?.imageMessage) {
        try {
            const buf = await downloadMediaMessage(mek, 'buffer', {}, { reuploadRequest: currentConn.updateMediaMessage });
            if (buf && buf.length > 0) return buf;
        } catch (_) {}
        try {
            const stream = await downloadContentFromMessage(raw.imageMessage, 'image');
            const chunks = [];
            for await (const c of stream) chunks.push(c);
            const buf = Buffer.concat(chunks);
            if (buf.length > 0) return buf;
        } catch (_) {}
    }

    const ctx = raw?.extendedTextMessage?.contextInfo ||
                mek.message?.extendedTextMessage?.contextInfo ||
                raw?.imageMessage?.contextInfo;
    const quoted = unwrapMsg(ctx?.quotedMessage);
    if (quoted?.imageMessage) {
        const quotedMek = {
            key: {
                remoteJid: mek.key?.remoteJid,
                id: ctx?.stanzaId,
                participant: ctx?.participant
            },
            message: quoted
        };
        try {
            const buf = await downloadMediaMessage(quotedMek, 'buffer', {}, { reuploadRequest: currentConn.updateMediaMessage });
            if (buf && buf.length > 0) return buf;
        } catch (_) {}
        try {
            const stream = await downloadContentFromMessage(quoted.imageMessage, 'image');
            const chunks = [];
            for await (const c of stream) chunks.push(c);
            const buf = Buffer.concat(chunks);
            if (buf.length > 0) return buf;
        } catch (_) {}
    }
    return null;
}

/**
 * معالج الأوامر: محذوف | تغيير خلفية | تغيير بروفايل
 */
export async function handleMediaToolsCommands({
    mek,
    currentConn,
    from,
    normalizedBody,
    rawBody,
    isRealGroup,
    isSleepOwner,
    isAbsoluteOwner,
    checkIsGroupAdmin,
    isHajj,
    lidMap,
    respondWithStrictTiming
}) {
    // ═══════════════════════════════════════════════════════════════════
    // 0️⃣ أمر (كشف / اكشف) — كشف الصور والفيديوهات المرسلة لمرة واحدة (View Once)
    // بدون تخزين أي ملفات في الرام (تحميل فوري عند الطلب فقط)
    // ═══════════════════════════════════════════════════════════════════
    const isRevealViewOnceCmd = /^(?:كشف|اكشف|كشف\s*(?:ال)?(?:صور[هة]|فيديو|ميديا|مره\s*واحده|مرة\s*واحدة)|vv|viewonce)$/i.test(normalizedBody);
    if (isRevealViewOnceCmd) {
        const botKey = getConnBotIdKey(currentConn) || 'main';
        const ctx = mek.message?.extendedTextMessage?.contextInfo ||
                    unwrapMsg(mek.message)?.extendedTextMessage?.contextInfo || null;
        const quotedRaw = ctx?.quotedMessage ? unwrapMsg(ctx.quotedMessage) : null;

        // بناء قائمة مرتبة بكل مصادر الميديا المحتملة (الريبلاي -> سجل stanzaId -> آخر viewOnce في الشات)
        const candidates = [];

        // 1) من الريبلاي مباشرة (فقط لو فيه mediaKey و directPath/url فعليين، مش stub فاضي من واتساب)
        const repliedToMediaStub = Boolean(
            ctx?.quotedMessage && (
                isViewOnceWrapper(ctx.quotedMessage) ||
                quotedRaw?.imageMessage ||
                quotedRaw?.videoMessage ||
                quotedRaw?.ptvMessage ||
                quotedRaw?.audioMessage
            )
        );
        if (quotedRaw?.imageMessage || quotedRaw?.videoMessage || quotedRaw?.ptvMessage || quotedRaw?.audioMessage) {
            const type = quotedRaw.imageMessage ? 'image' : ((quotedRaw.videoMessage || quotedRaw.ptvMessage) ? 'video' : 'audio');
            const mObj = quotedRaw.imageMessage || quotedRaw.videoMessage || quotedRaw.ptvMessage || quotedRaw.audioMessage;
            if (hasDownloadableMedia(mObj)) {
                candidates.push({
                    type,
                    mediaObj: mObj,
                    caption: (mObj.caption || '').trim(),
                    senderJid: ctx?.participant || '',
                    senderNum: cleanNum(ctx?.participant || ''),
                    fullMek: {
                        key: {
                            remoteJid: from,
                            id: ctx?.stanzaId,
                            participant: ctx?.participant
                        },
                        message: type === 'image' ? { imageMessage: mObj } : (type === 'video' ? { videoMessage: mObj } : { audioMessage: mObj })
                    }
                });
            }
        }

        // 2) من سجل الرسائل الخفيف / سجل ViewOnce المحفوظ على القرص / msgStore عبر stanzaId
        if (ctx?.stanzaId) {
            let foundById = recentMsgById.get(`${botKey}_${ctx.stanzaId}`)?.entry || persistedViewOnceMap.get(ctx.stanzaId) || null;
            if (!foundById) {
                const suffix = `_${ctx.stanzaId}`;
                for (const [k, v] of recentMsgById.entries()) {
                    if (k.endsWith(suffix) && v?.entry?.mediaObj) {
                        foundById = v.entry;
                        break;
                    }
                }
            }
            if (foundById?.mediaObj && hasDownloadableMedia(foundById.mediaObj) && ['image', 'video', 'audio'].includes(foundById.mediaType)) {
                candidates.push({
                    type: foundById.mediaType,
                    mediaObj: foundById.mediaObj,
                    caption: (foundById.text || '').trim(),
                    senderJid: foundById.senderAltJid || foundById.senderJid || '',
                    senderNum: foundById.senderNum || '',
                    fullMek: {
                        key: foundById.msgKey || { remoteJid: from, id: foundById.id, participant: foundById.senderJid },
                        message: foundById.mediaType === 'image'
                            ? { imageMessage: foundById.mediaObj }
                            : (foundById.mediaType === 'video' ? { videoMessage: foundById.mediaObj } : { audioMessage: foundById.mediaObj })
                    }
                });
            } else {
                // فحص _msgStore / mainMsgStore الخام كاحتياطي إضافي
                const rawStored = currentConn?._msgStore?.get(ctx.stanzaId) || global.mainMsgStore?.get(ctx.stanzaId);
                if (rawStored) {
                    const unwrappedStored = unwrapMsg(rawStored);
                    const sObj = unwrappedStored?.imageMessage || unwrappedStored?.videoMessage || unwrappedStored?.ptvMessage || unwrappedStored?.audioMessage;
                    const sType = unwrappedStored?.imageMessage ? 'image' : ((unwrappedStored?.videoMessage || unwrappedStored?.ptvMessage) ? 'video' : (unwrappedStored?.audioMessage ? 'audio' : ''));
                    if (sType && hasDownloadableMedia(sObj)) {
                        candidates.push({
                            type: sType,
                            mediaObj: sObj,
                            caption: (sObj.caption || '').trim(),
                            senderJid: ctx?.participant || '',
                            senderNum: cleanNum(ctx?.participant || ''),
                            fullMek: {
                                key: { remoteJid: from, id: ctx.stanzaId, participant: ctx?.participant },
                                message: sType === 'image' ? { imageMessage: sObj } : (sType === 'video' ? { videoMessage: sObj } : { audioMessage: sObj })
                            }
                        });
                    }
                }
            }
        }

        // 3) من آخر رسالة (عرض لمرة واحدة) مسجلة في الشات (في الرام أو على القرص)
        {
            const candidateScopes = new Set([`${botKey}_${from}`]);
            const candidateChatJids = new Set([from]);
            if (mek.key?.remoteJidAlt) {
                candidateScopes.add(`${botKey}_${mek.key.remoteJidAlt}`);
                candidateChatJids.add(mek.key.remoteJidAlt);
            }
            if (!isRealGroup && lidMap && typeof lidMap === 'object') {
                const fNum = cleanNum(from);
                if (fNum) {
                    if (lidMap[fNum]) {
                        const mapped = cleanNum(lidMap[fNum]);
                        if (mapped) {
                            candidateScopes.add(`${botKey}_${mapped}@s.whatsapp.net`);
                            candidateScopes.add(`${botKey}_${mapped}@lid`);
                            candidateChatJids.add(`${mapped}@s.whatsapp.net`);
                            candidateChatJids.add(`${mapped}@lid`);
                        }
                    }
                    for (const [k, v] of Object.entries(lidMap)) {
                        if (cleanNum(v) === fNum) {
                            const ck = cleanNum(k);
                            if (ck) {
                                candidateScopes.add(`${botKey}_${ck}@lid`);
                                candidateScopes.add(`${botKey}_${ck}@s.whatsapp.net`);
                                candidateChatJids.add(`${ck}@lid`);
                                candidateChatJids.add(`${ck}@s.whatsapp.net`);
                            }
                        }
                    }
                }
            }

            let latestVo = null;
            for (const sc of candidateScopes) {
                const chatMap = recentChatMsgsCache.get(sc);
                if (!chatMap) continue;
                for (const entry of chatMap.values()) {
                    if (entry?.isViewOnce && hasDownloadableMedia(entry.mediaObj) && ['image', 'video', 'audio'].includes(entry.mediaType)) {
                        if (!latestVo || (entry.sentAt || 0) > (latestVo.sentAt || 0)) {
                            latestVo = entry;
                        }
                    }
                }
            }
            for (const item of persistedViewOnceMap.values()) {
                if (candidateChatJids.has(item.chatJid) && hasDownloadableMedia(item.mediaObj) && ['image', 'video', 'audio'].includes(item.mediaType)) {
                    if (!latestVo || (item.sentAt || 0) > (latestVo.sentAt || 0)) {
                        latestVo = item;
                    }
                }
            }
            if (latestVo) {
                candidates.push({
                    type: latestVo.mediaType,
                    mediaObj: latestVo.mediaObj,
                    caption: (latestVo.text || '').trim(),
                    senderJid: latestVo.senderAltJid || latestVo.senderJid || '',
                    senderNum: latestVo.senderNum || '',
                    fullMek: {
                        key: latestVo.msgKey || { remoteJid: from, id: latestVo.id, participant: latestVo.senderJid },
                        message: latestVo.mediaType === 'image'
                            ? { imageMessage: latestVo.mediaObj }
                            : (latestVo.mediaType === 'video' ? { videoMessage: latestVo.mediaObj } : { audioMessage: latestVo.mediaObj })
                    }
                });
            }
        }

        if (candidates.length === 0) {
            await respondWithStrictTiming('👁️', async () => {
                await currentConn.sendMessage(from, {
                    text: repliedToMediaStub
                        ? '⚠️ *الرسالة دي اتبعتت قبل آخر ريستارت للبوت، وواتساب بيمسح مفتاح التشفير من الريبلاي!*\n\n' +
                          '💡 ابعت صورة أو فيديو مرة واحدة *جديد* دلوقتي وبعدين اعمل عليه ريبلاي واكتب *كشف* (وهيفضل محفوظ حتى لو السيرفر عمل ريستارت بعد كده) 📸🎥'
                        : '👁️ *طريقة استخدام أمر (كشف):*\n\n' +
                          '1️⃣ اعمل *ريبلاي* على أي صورة أو فيديو مبعوت لمرة واحدة واكتب: *كشف*\n' +
                          '2️⃣ أو اكتب *كشف* مباشرة في الشات بعد ما يتبعت وهكشفلك آخر صورة أو فيديو لمرة واحدة فوراً 📸🎥'
                }, { quoted: mek });
            });
            return true;
        }

        await respondWithStrictTiming('👁️', async () => {
            let buf = null;
            let chosen = null;
            let lastErr = '';
            try {
                for (const cand of candidates) {
                    const maxBytes = cand.type === 'video' ? 25 * 1024 * 1024 : 15 * 1024 * 1024;
                    // المحاولة 1: downloadContentFromMessage مباشرة
                    try {
                        const stream = await downloadContentFromMessage(cand.mediaObj, cand.type);
                        const chunks = [];
                        let total = 0;
                        for await (const chunk of stream) {
                            total += chunk.length;
                            if (total > maxBytes) {
                                chunks.length = 0;
                                break;
                            }
                            chunks.push(chunk);
                        }
                        if (chunks.length > 0) {
                            buf = Buffer.concat(chunks);
                            chosen = cand;
                            break;
                        }
                    } catch (e1) {
                        lastErr = e1?.message || String(e1);
                    }

                    // المحاولة 2: downloadMediaMessage مع reuploadRequest لاسترجاع الرابط من واتساب لو انتهت صلاحيته
                    if (cand.fullMek) {
                        try {
                            const altBuf = await downloadMediaMessage(
                                cand.fullMek,
                                'buffer',
                                {},
                                { reuploadRequest: currentConn.updateMediaMessage }
                            );
                            if (altBuf && altBuf.length > 0 && altBuf.length <= maxBytes) {
                                buf = altBuf;
                                chosen = cand;
                                break;
                            }
                        } catch (e2) {
                            lastErr = e2?.message || String(e2);
                        }
                    }
                }

                if (!buf || buf.length === 0 || !chosen) {
                    console.error('⚠️ [ViewOnce Reveal Failed]:', lastErr || 'empty buffer');
                    await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
                    await currentConn.sendMessage(from, {
                        text: '❌ *تعذر كشف هذه الميديا حالياً.*\n💡 تأكد إن الصورة أو الفيديو اتبعت بعد تشغيل البوت وإن صلاحية الرابط منتهتش.'
                    }, { quoted: mek });
                    return;
                }

                const whoLine = chosen.senderNum ? `\n👤 *المرسل:* @${chosen.senderNum}` : '';
                const capLine = chosen.caption ? `\n💬 *الوصف:* ${chosen.caption}` : '';
                const mentions = chosen.senderJid ? [chosen.senderJid] : [];

                if (chosen.type === 'image') {
                    await currentConn.sendMessage(from, {
                        image: buf,
                        caption: `👁️ *تم كشف الصورة المرسلة لمرة واحدة بنجاح!* 📸✨${whoLine}${capLine}`,
                        mentions
                    }, { quoted: mek });
                } else if (chosen.type === 'video') {
                    await currentConn.sendMessage(from, {
                        video: buf,
                        mimetype: chosen.mediaObj.mimetype || 'video/mp4',
                        caption: `👁️ *تم كشف الفيديو المرسل لمرة واحدة بنجاح!* 🎥✨${whoLine}${capLine}`,
                        mentions
                    }, { quoted: mek });
                } else {
                    await currentConn.sendMessage(from, {
                        audio: buf,
                        mimetype: chosen.mediaObj.mimetype || 'audio/ogg; codecs=opus',
                        ptt: Boolean(chosen.mediaObj.ptt)
                    }, { quoted: mek });
                }
                await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
            } catch (err) {
                console.error('⚠️ [ViewOnce Reveal Error]:', err?.message || err);
                await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
                await currentConn.sendMessage(from, {
                    text: '❌ *حصل خطأ أثناء كشف الميديا، حاول تاني بعد ثواني.*'
                }, { quoted: mek });
            } finally {
                buf = null;
            }
        });
        return true;
    }

    // ═══════════════════════════════════════════════════════════════════
    // 1️⃣ أمر (محذوف) — عرض الرسائل المحذوفة في الخاص أو الجروب
    // ═══════════════════════════════════════════════════════════════════
    const deletedMatch = normalizedBody.match(/^(?:محذوف|المحذوف|محذوفه|محزوف|المحزوف|محزوفه|رساله\s*محذوفه|رسايل\s*محذوفه|رسائل\s*محذوفه|الممسوح|ممسوح|اتمسح)(?:\s+(.+))?$/i);
    if (deletedMatch) {
        const botKey = getConnBotIdKey(currentConn) || 'main';
        const candidateScopes = new Set([`${botKey}_${from}`]);
        if (mek.key?.remoteJidAlt) candidateScopes.add(`${botKey}_${mek.key.remoteJidAlt}`);
        // في الخاص: دعم مطابقة الـ LID و الـ PN معاً عبر lidMap
        if (!isRealGroup && lidMap && typeof lidMap === 'object') {
            const fNum = cleanNum(from);
            if (fNum) {
                if (lidMap[fNum]) {
                    const mapped = cleanNum(lidMap[fNum]);
                    if (mapped) {
                        candidateScopes.add(`${botKey}_${mapped}@s.whatsapp.net`);
                        candidateScopes.add(`${botKey}_${mapped}@lid`);
                    }
                }
                for (const [k, v] of Object.entries(lidMap)) {
                    if (cleanNum(v) === fNum) {
                        const ck = cleanNum(k);
                        if (ck) {
                            candidateScopes.add(`${botKey}_${ck}@lid`);
                            candidateScopes.add(`${botKey}_${ck}@s.whatsapp.net`);
                        }
                    }
                }
            }
        }
        const seenDelIds = new Set();
        const delList = [];
        for (const sc of candidateScopes) {
            const arr = deletedMsgsCache.get(sc);
            if (!arr) continue;
            for (const item of arr) {
                if (item?.id && !seenDelIds.has(item.id)) {
                    seenDelIds.add(item.id);
                    delList.push(item);
                }
            }
        }
        delList.sort((a, b) => (a.deletedAt || 0) - (b.deletedAt || 0));
        const arg = (deletedMatch[1] || '').trim();

        if (delList.length === 0) {
            await respondWithStrictTiming('📭', async () => {
                await currentConn.sendMessage(from, {
                    text: '📭 *لا توجد رسائل محذوفة مسجلة في هذا الشات حتى الآن.*\n💡 أي رسالة تتحذف من هنا ورايح هيسجلها البوت وتقدر تشوفها فوراً بأمر *محذوف*.'
                }, { quoted: mek });
            });
            return true;
        }

        // فحص إذا كان المستخدم عامل منشن أو ريبلاي على شخص معين
        const ctx = mek.message?.extendedTextMessage?.contextInfo;
        const mentionedJids = Array.isArray(ctx?.mentionedJid) ? ctx.mentionedJid : [];
        const quotedParticipant = ctx?.participant || '';
        const argDigits = arg.replace(/[^0-9]/g, '');

        const targetNums = new Set();
        const addWithLid = (val) => {
            const n = cleanNum(val);
            if (!n) return;
            targetNums.add(n);
            if (lidMap && typeof lidMap === 'object') {
                if (lidMap[n]) targetNums.add(cleanNum(lidMap[n]));
                for (const [k, v] of Object.entries(lidMap)) {
                    if (cleanNum(v) === n) targetNums.add(cleanNum(k));
                }
            }
        };
        for (const j of mentionedJids) addWithLid(j);
        if (quotedParticipant && !arg) addWithLid(quotedParticipant);
        if (argDigits.length >= 7) addWithLid(argDigits);

        // حالة المنشن / الريبلاي على شخص محدد
        if (targetNums.size > 0) {
            const matched = delList
                .filter(item =>
                    targetNums.has(item.senderNum) ||
                    targetNums.has(item.senderLidNum) ||
                    (item.senderJid && mentionedJids.includes(item.senderJid))
                )
                .slice(-3)
                .reverse();

            if (matched.length === 0) {
                await respondWithStrictTiming('🔍', async () => {
                    await currentConn.sendMessage(from, {
                        text: '🔍 *لم يتم العثور على رسائل محذوفة مسجلة لهذا الشخص مؤخراً في هذا الشات.*'
                    }, { quoted: mek });
                });
                return true;
            }

            await respondWithStrictTiming('🕵️‍♂️', async () => {
                await sendRecoveredDeletedItems(currentConn, from, mek, matched, '🕵️‍♂️ *آخر الرسائل اللي حذفها الشخص ده:*');
            });
            return true;
        }

        // حالة تحديد العدد مباشرة (محذوف 1 / محذوف 2 / محذوف 3 / محذوف الكل)
        let requestedCount = 0;
        if (/^(?:1|١|اخر\s*رساله|واحد)$/i.test(arg)) requestedCount = 1;
        else if (/^(?:2|٢|اخر\s*رسالتين|اتنين|اثنين)$/i.test(arg)) requestedCount = 2;
        else if (/^(?:3|٣|تلاته|ثلاثه)$/i.test(arg)) requestedCount = 3;
        else if (/^(?:4|٤|5|٥)$/i.test(arg)) requestedCount = Number(arg.replace(/[٤]/g, '4').replace(/[٥]/g, '5'));
        else if (/^(?:الكل|كل|جميع)$/i.test(arg)) requestedCount = Math.min(5, delList.length);

        if (requestedCount > 0) {
            const picked = delList.slice(-requestedCount).reverse();
            await respondWithStrictTiming('🕵️‍♂️', async () => {
                await sendRecoveredDeletedItems(
                    currentConn,
                    from,
                    mek,
                    picked,
                    `🕵️‍♂️ *آخر ${picked.length === 1 ? 'رسالة محذوفة' : `${picked.length} رسائل محذوفة`} في الشات:*`
                );
            });
            return true;
        }

        // حالة كتابة (محذوف) لوحدها -> عرض استطلاع اختيار العدد
        const options = [
            { label: '1️⃣ آخر رسالة محذوفة', command: 'محذوف 1' }
        ];
        if (delList.length >= 2) {
            options.push({ label: '2️⃣ آخر رسالتين محذوفتين', command: 'محذوف 2' });
        }
        if (delList.length >= 3) {
            options.push({ label: '3️⃣ آخر 3 رسائل محذوفة', command: 'محذوف 3' });
        }
        if (delList.length >= 4) {
            options.push({ label: `📋 عرض آخر ${Math.min(5, delList.length)} رسائل محذوفة`, command: `محذوف ${Math.min(5, delList.length)}` });
        }

        await currentConn.sendMessage(from, { react: { text: '🕵️‍♂️', key: mek.key } }).catch(() => {});
        const botIdKey = getConnBotIdKey(currentConn);
        const sentPoll = await sendCommandPoll(currentConn, from, {
            title: `🕵️‍♂️ يوجد ${delList.length} رسالة محذوفة — اختار عايز تشوف كام رسالة؟ (أو اكتب: محذوف @منشن)`,
            options,
            quoted: mek,
            botIdKey,
            chatScopeKey: 'deleted_msgs'
        });
        if (!sentPoll) {
            await respondWithStrictTiming('🕵️‍♂️', async () => {
                await currentConn.sendMessage(from, {
                    text: `🕵️‍♂️ *يوجد (${delList.length}) رسالة محذوفة مسجلة هنا.*\n\n` +
                          `• اكتب *محذوف 1* لآخر رسالة\n` +
                          `• اكتب *محذوف 2* لآخر رسالتين\n` +
                          `• اكتب *محذوف @منشن* لآخر رسالة حذفها شخص معين`
                }, { quoted: mek });
            });
        }
        return true;
    }

    // ═══════════════════════════════════════════════════════════════════
    // 2️⃣ أمر (تغيير بروفايل) — تغيير صورة البروفايل الخاصة برقم البوت
    // ═══════════════════════════════════════════════════════════════════
    const isBotPfpCmd = /^(?:تغيير|تغير|غير|تعديل)\s*(?:ال)?(?:بروفايل|صوره\s*البروفايل|صورة\s*البروفايل|بروفايلي|صوره\s*البوت|صورة\s*البوت)(?:\s|$)/i.test(normalizedBody);
    if (isBotPfpCmd) {
        if (!isSleepOwner && !isAbsoluteOwner && !mek.key?.fromMe) {
            await respondWithStrictTiming('❌', async () => {
                await currentConn.sendMessage(from, {
                    text: '❌ هذا الأمر مخصص لصاحب البوت والحج الأساسي فقط! 👑'
                }, { quoted: mek });
            });
            return true;
        }

        const imgBuf = await extractImageBuffer(mek, currentConn);
        if (!imgBuf) {
            await respondWithStrictTiming('💡', async () => {
                await currentConn.sendMessage(from, {
                    text: '👤 *طريقة تغيير صورة بروفايل رقم البوت:*\n\n' +
                          '1️⃣ ابعت الصورة واكتب في الكابشن: *تغيير بروفايل*\n' +
                          '2️⃣ أو اعمل *ريبلاي* على أي صورة واكتب: *تغيير بروفايل* 📸'
                }, { quoted: mek });
            });
            return true;
        }

        await respondWithStrictTiming('⏳', async () => {
            try {
                const myNum = cleanNum(currentConn.user?.id);
                const myJid = myNum ? `${myNum}@s.whatsapp.net` : currentConn.user?.id;
                await currentConn.updateProfilePicture(myJid, imgBuf);
                await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                await currentConn.sendMessage(from, {
                    text: '✅ *تم تغيير صورة البروفايل الخاصة بالبوت بنجاح!* 👤✨'
                }, { quoted: mek });
            } catch (err) {
                console.error('⚠️ [Change Bot PFP Error]:', err?.message || err);
                await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
                await currentConn.sendMessage(from, {
                    text: '❌ تعذر تغيير صورة البروفايل حالياً، تأكد إن الصورة سليمة وحاول تاني.'
                }, { quoted: mek });
            }
        });
        return true;
    }

    // ═══════════════════════════════════════════════════════════════════
    // 3️⃣ أمر (تغيير خلفية / تغيير صورة الجروب)
    // ═══════════════════════════════════════════════════════════════════
    const isGroupPicCmd = /^(?:تغيير|تغير|غير|تعديل)\s*(?:خلفي[هة]|خلفية|صور[هة]|صورة)\s*(?:ال)?(?:جروب|قروب|روم|مجموع[هة])(?:\s|$)|^(?:تغيير|تغير|غير)\s*(?:خلفي[هة]|خلفية)(?:\s|$)/i.test(normalizedBody);
    if (isGroupPicCmd) {
        if (!isRealGroup) {
            await respondWithStrictTiming('💡', async () => {
                await currentConn.sendMessage(from, {
                    text: '💡 أمر *تغيير خلفية* يُستخدم داخل الجروبات لتغيير صورة الجروب عند الجميع.\n👤 لو عايز تغيّر صورة البروفايل بتاعة رقم البوت اكتب: *تغيير بروفايل* على الصورة.'
                }, { quoted: mek });
            });
            return true;
        }

        let isGroupAdmin = false;
        if (!isHajj && !isAbsoluteOwner && !isSleepOwner && !mek.key?.fromMe && typeof checkIsGroupAdmin === 'function') {
            try { isGroupAdmin = Boolean(await checkIsGroupAdmin()); } catch (_) {}
        }
        if (!isGroupAdmin && !isHajj && !isAbsoluteOwner && !isSleepOwner && !mek.key?.fromMe) {
            await respondWithStrictTiming('❌', async () => {
                await currentConn.sendMessage(from, {
                    text: '❌ هذا الأمر مخصص لمشرفي الجروب والحج فقط! 🛡️'
                }, { quoted: mek });
            });
            return true;
        }

        const imgBuf = await extractImageBuffer(mek, currentConn);
        if (!imgBuf) {
            await respondWithStrictTiming('💡', async () => {
                await currentConn.sendMessage(from, {
                    text: '🖼️ *طريقة تغيير صورة الجروب:*\n\n' +
                          '1️⃣ ابعت الصورة واكتب في الكابشن: *تغيير خلفية*\n' +
                          '2️⃣ أو اعمل *ريبلاي* على أي صورة واكتب: *تغيير خلفية* ✨'
                }, { quoted: mek });
            });
            return true;
        }

        await respondWithStrictTiming('⏳', async () => {
            try {
                await currentConn.updateProfilePicture(from, imgBuf);
                await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                await currentConn.sendMessage(from, {
                    text: '✅ *تم تغيير صورة الجروب بنجاح عند الجميع!* 🖼️✨'
                }, { quoted: mek });
            } catch (err) {
                const errStr = String(err?.message || err || '').toLowerCase();
                console.error('⚠️ [Change Group Pic Error]:', errStr);
                await currentConn.sendMessage(from, { react: { text: '⚠️', key: mek.key } }).catch(() => {});
                const needAdmin = errStr.includes('not-authorized') || errStr.includes('forbidden') || errStr.includes('401') || errStr.includes('403');
                await currentConn.sendMessage(from, {
                    text: needAdmin
                        ? '⚠️ *لازم ترفع البوت أدمن في الجروب عشان يقدر يغيّر صورة الجروب عند الكل!*\n💡 _ملاحظة: واتساب لا يسمح لأي بوت بتغيير خلفية الشات الداخلية على جهاز الشخص، فقط صورة الجروب._'
                        : '❌ تعذر تغيير صورة الجروب حالياً، تأكد إن البوت أدمن والصورة سليمة وحاول تاني.'
                }, { quoted: mek });
            }
        });
        return true;
    }

    return false;
}
