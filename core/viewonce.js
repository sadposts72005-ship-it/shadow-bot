import fs from 'fs';
import path from 'path';
import { downloadContentFromMessage } from '@whiskeysockets/baileys';

const VIEW_ONCE_TTL_MS = 24 * 60 * 60 * 1000; // 24 ساعة صلاحية ميتاداتا رسائل المرة الواحدة
const MAX_VIEW_ONCE_ENTRIES = 150;

// تخزين ميتاداتا رسائل الـ View-Once فقط (حجم مهمل بالكيلوبايت ومحدود بـ 150 رسالة)
const viewOnceMetaCache = new Map();
const latestViewOnceByChat = new Map();
let voCacheLoaded = false;

function getViewOnceCachePath() {
    return path.join(process.cwd(), 'sessions', 'viewonce_cache.json');
}

function encodeBinFields(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
            out[k] = { __b64: Buffer.from(v).toString('base64') };
        } else if (Array.isArray(v)) {
            out[k] = v;
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
            const keys = Object.keys(v);
            if (keys.length > 0 && keys.every(n => /^\d+$/.test(n))) {
                out[k] = { __b64: Buffer.from(Object.values(v)).toString('base64') };
            } else {
                out[k] = v;
            }
        } else {
            out[k] = v;
        }
    }
    return out;
}

function decodeMediaMsg(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    const out = { ...obj };
    for (const binKey of ['mediaKey', 'fileSha256', 'fileEncSha256', 'jpegThumbnail']) {
        const val = out[binKey];
        if (!val) continue;
        if (Buffer.isBuffer(val)) continue;
        if (val instanceof Uint8Array) {
            out[binKey] = Buffer.from(val);
        } else if (typeof val === 'string') {
            out[binKey] = Buffer.from(val, 'base64');
        } else if (val && typeof val === 'object') {
            if (typeof val.__b64 === 'string') {
                out[binKey] = Buffer.from(val.__b64, 'base64');
            } else if (Array.isArray(val.data)) {
                out[binKey] = Buffer.from(val.data);
            } else {
                const keys = Object.keys(val);
                if (keys.length > 0 && keys.every(n => /^\d+$/.test(n))) {
                    out[binKey] = Buffer.from(Object.values(val));
                }
            }
        }
    }
    return out;
}

function loadVoCacheOnce() {
    if (voCacheLoaded) return;
    voCacheLoaded = true;
    try {
        const p = getViewOnceCachePath();
        if (!fs.existsSync(p)) return;
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8') || '{}');
        const now = Date.now();
        if (parsed && typeof parsed === 'object') {
            for (const [id, entry] of Object.entries(parsed)) {
                if (!entry?.info?.mediaMsg || (now - (entry.capturedAt || 0)) > VIEW_ONCE_TTL_MS) continue;
                viewOnceMetaCache.set(id, {
                    ...entry,
                    info: {
                        ...entry.info,
                        mediaMsg: decodeMediaMsg(entry.info.mediaMsg)
                    }
                });
                if (entry.chatJid) latestViewOnceByChat.set(entry.chatJid, id);
            }
        }
    } catch (_) {}
}

function saveVoCacheSafe() {
    try {
        const sessionsDir = path.join(process.cwd(), 'sessions');
        if (!fs.existsSync(sessionsDir)) return;
        const now = Date.now();
        const serializable = {};
        for (const [id, entry] of viewOnceMetaCache.entries()) {
            if (!entry || (now - (entry.capturedAt || 0)) > VIEW_ONCE_TTL_MS) continue;
            serializable[id] = {
                ...entry,
                info: {
                    ...entry.info,
                    mediaMsg: encodeBinFields(entry.info.mediaMsg)
                }
            };
        }
        fs.writeFileSync(getViewOnceCachePath(), JSON.stringify(serializable), 'utf8');
    } catch (_) {}
}

function pruneViewOnceCache() {
    const now = Date.now();
    for (const [id, entry] of viewOnceMetaCache.entries()) {
        if (!entry || (now - entry.capturedAt) > VIEW_ONCE_TTL_MS) {
            viewOnceMetaCache.delete(id);
        }
    }
    while (viewOnceMetaCache.size > MAX_VIEW_ONCE_ENTRIES) {
        const oldestKey = viewOnceMetaCache.keys().next().value;
        if (!oldestKey) break;
        viewOnceMetaCache.delete(oldestKey);
    }
    for (const [chatId, msgId] of latestViewOnceByChat.entries()) {
        if (!viewOnceMetaCache.has(msgId)) {
            latestViewOnceByChat.delete(chatId);
        }
    }
}

export function extractMediaFromMessage(rawMessage) {
    if (!rawMessage || typeof rawMessage !== 'object') return null;

    let current = rawMessage;
    let isViewOnce = false;
    let guard = 0;

    while (current && typeof current === 'object' && guard < 8) {
        if (
            current.viewOnceMessage ||
            current.viewOnceMessageV2 ||
            current.viewOnceMessageV2Extension
        ) {
            isViewOnce = true;
            current = current.viewOnceMessage?.message ||
                      current.viewOnceMessageV2?.message ||
                      current.viewOnceMessageV2Extension?.message ||
                      current;
            guard++;
            continue;
        }
        if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message;
            guard++;
            continue;
        }
        if (current.documentWithCaptionMessage?.message) {
            current = current.documentWithCaptionMessage.message;
            guard++;
            continue;
        }
        if (current.editedMessage?.message) {
            current = current.editedMessage.message;
            guard++;
            continue;
        }
        if (current.associatedChildMessage?.message) {
            current = current.associatedChildMessage.message;
            guard++;
            continue;
        }
        if (current.message && typeof current.message === 'object') {
            current = current.message;
            guard++;
            continue;
        }
        break;
    }

    if (!current || typeof current !== 'object') return null;

    if (current.imageMessage) {
        const mediaMsg = decodeMediaMsg(current.imageMessage);
        return {
            type: 'image',
            mediaMsg,
            caption: mediaMsg.caption || '',
            mimetype: mediaMsg.mimetype || 'image/jpeg',
            isViewOnce: isViewOnce || Boolean(mediaMsg.viewOnce)
        };
    }

    if (current.videoMessage) {
        const mediaMsg = decodeMediaMsg(current.videoMessage);
        return {
            type: 'video',
            mediaMsg,
            caption: mediaMsg.caption || '',
            mimetype: mediaMsg.mimetype || 'video/mp4',
            isViewOnce: isViewOnce || Boolean(mediaMsg.viewOnce)
        };
    }

    return null;
}

function hasDownloadableKeys(mediaInfo) {
    const m = mediaInfo?.mediaMsg;
    return Boolean(m && m.mediaKey && (m.url || m.directPath));
}

export async function captureViewOnceMessage(mek) {
    try {
        if (!mek || !mek.message || !mek.key?.id) return;
        loadVoCacheOnce();
        const info = extractMediaFromMessage(mek.message);
        if (!info || !info.isViewOnce) return;

        viewOnceMetaCache.set(mek.key.id, {
            id: mek.key.id,
            chatJid: mek.key.remoteJid || '',
            info,
            capturedAt: Date.now()
        });
        if (mek.key.remoteJid) {
            latestViewOnceByChat.set(mek.key.remoteJid, mek.key.id);
        }
        pruneViewOnceCache();
        saveVoCacheSafe();
    } catch (_) {}
}

export async function resolveViewOnceMedia(mek, currentConn = null) {
    try {
        loadVoCacheOnce();
        pruneViewOnceCache();

        const ctxInfo =
            mek?.message?.extendedTextMessage?.contextInfo ||
            mek?.message?.imageMessage?.contextInfo ||
            mek?.message?.videoMessage?.contextInfo ||
            mek?.message?.buttonsResponseMessage?.contextInfo ||
            null;

        const stanzaId = ctxInfo?.stanzaId || '';
        const quotedMessage = ctxInfo?.quotedMessage || null;
        const chatJid = mek?.key?.remoteJid || '';

        const candidates = [];

        // 1. الأولوية القصوى: الكاش الكامل بالـ stanzaId (لأن واتساب يحذف المفاتيح/الروابط داخل quotedMessage للعرض مرة واحدة!)
        if (stanzaId) {
            const cachedVo = viewOnceMetaCache.get(stanzaId);
            if (hasDownloadableKeys(cachedVo?.info)) {
                candidates.push(cachedVo.info);
            }
            const storedRaw = currentConn?._msgStore?.get(stanzaId) || global.mainMsgStore?.get(stanzaId);
            if (storedRaw) {
                const sInfo = extractMediaFromMessage(storedRaw);
                if (hasDownloadableKeys(sInfo)) {
                    candidates.push(sInfo);
                }
            }
        }

        // 2. الرسالة المقتبسة مباشرة إذا كانت تحتوي فعلاً على mediaKey و url/directPath
        let qInfo = null;
        if (quotedMessage) {
            qInfo = extractMediaFromMessage(quotedMessage);
            if (hasDownloadableKeys(qInfo)) {
                candidates.push(qInfo);
            }
        }

        // 3. احتياطي: آخر رسالة مرة واحدة وصلت في نفس الشات (إذا لم يُذكر ريبلاي أو كان الريبلاي مجرد stub منزوع المفاتيح)
        if (chatJid && (candidates.length === 0 && (!stanzaId && !quotedMessage || qInfo?.isViewOnce))) {
            const lastId = latestViewOnceByChat.get(chatJid);
            const lastEntry = lastId ? viewOnceMetaCache.get(lastId) : null;
            if (hasDownloadableKeys(lastEntry?.info)) {
                candidates.push(lastEntry.info);
            }
        }

        for (const mediaInfo of candidates) {
            try {
                const normalizedMedia = decodeMediaMsg(mediaInfo.mediaMsg);
                const stream = await downloadContentFromMessage(normalizedMedia, mediaInfo.type);
                const chunks = [];
                for await (const chunk of stream) {
                    chunks.push(chunk);
                }
                const buffer = Buffer.concat(chunks);
                if (buffer && buffer.length > 0) {
                    return {
                        type: mediaInfo.type,
                        buffer,
                        caption: mediaInfo.caption || '',
                        mimetype: mediaInfo.mimetype || (mediaInfo.type === 'video' ? 'video/mp4' : 'image/jpeg')
                    };
                }
            } catch (dlErr) {
                console.error('⚠️ [ViewOnce Candidate Error]:', dlErr?.message || dlErr);
            }
        }

        return null;
    } catch (err) {
        console.error('⚠️ [ViewOnce Reveal Error]:', err?.message || err);
        return null;
    }
}
