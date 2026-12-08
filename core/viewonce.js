import { downloadContentFromMessage } from '@whiskeysockets/baileys';

const VIEW_ONCE_TTL_MS = 30 * 60 * 1000; // 30 دقيقة (ميتاداتا خفيفة فقط بدون بافر في الرام)
const MAX_VIEW_ONCE_ENTRIES = 150;

// تخزين ميتاداتا رسائل الـ View-Once فقط (حجم مهمل بالكيلوبايت ومحدود بـ 150 رسالة)
const viewOnceMetaCache = new Map();
const latestViewOnceByChat = new Map();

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
        break;
    }

    if (!current || typeof current !== 'object') return null;

    if (current.imageMessage) {
        return {
            type: 'image',
            mediaMsg: current.imageMessage,
            caption: current.imageMessage.caption || '',
            mimetype: current.imageMessage.mimetype || 'image/jpeg',
            isViewOnce: isViewOnce || Boolean(current.imageMessage.viewOnce)
        };
    }

    if (current.videoMessage) {
        return {
            type: 'video',
            mediaMsg: current.videoMessage,
            caption: current.videoMessage.caption || '',
            mimetype: current.videoMessage.mimetype || 'video/mp4',
            isViewOnce: isViewOnce || Boolean(current.videoMessage.viewOnce)
        };
    }

    return null;
}

export async function captureViewOnceMessage(mek) {
    try {
        if (!mek || !mek.message || !mek.key?.id) return;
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
    } catch (_) {}
}

export async function resolveViewOnceMedia(mek, currentConn = null) {
    try {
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

        let mediaInfo = null;

        // 1. من الرسالة المقتبسة مباشرة (إن كانت مرفقة)
        if (quotedMessage) {
            const qInfo = extractMediaFromMessage(quotedMessage);
            if (qInfo && (qInfo.type === 'image' || qInfo.type === 'video')) {
                mediaInfo = qInfo;
            }
        }

        // 2. من كاش الميتاداتا بالـ stanzaId (إذا أخفى واتساب تفاصيل الميديا في الاقتباس)
        if (!mediaInfo && stanzaId) {
            const cachedVo = viewOnceMetaCache.get(stanzaId);
            if (cachedVo?.info) {
                mediaInfo = cachedVo.info;
            } else {
                const storedRaw = currentConn?._msgStore?.get(stanzaId) || global.mainMsgStore?.get(stanzaId);
                if (storedRaw) {
                    const sInfo = extractMediaFromMessage(storedRaw);
                    if (sInfo && (sInfo.type === 'image' || sInfo.type === 'video')) {
                        mediaInfo = sInfo;
                    }
                }
            }
        }

        // 3. في حال عدم الرد (ريبلاي): فحص آخر رسالة مرة واحدة وصلت في نفس الشات خلال المدة القريبة
        if (!mediaInfo && !stanzaId && !quotedMessage && chatJid) {
            const lastId = latestViewOnceByChat.get(chatJid);
            const lastEntry = lastId ? viewOnceMetaCache.get(lastId) : null;
            if (lastEntry?.info && (Date.now() - lastEntry.capturedAt) <= VIEW_ONCE_TTL_MS) {
                mediaInfo = lastEntry.info;
            }
        }

        if (!mediaInfo || !mediaInfo.mediaMsg || !mediaInfo.type) {
            return null;
        }

        const stream = await downloadContentFromMessage(mediaInfo.mediaMsg, mediaInfo.type);
        const chunks = [];
        for await (const chunk of stream) {
            chunks.push(chunk);
        }
        const buffer = Buffer.concat(chunks);
        if (!buffer || buffer.length === 0) {
            return null;
        }

        return {
            type: mediaInfo.type,
            buffer,
            caption: mediaInfo.caption || '',
            mimetype: mediaInfo.mimetype || (mediaInfo.type === 'video' ? 'video/mp4' : 'image/jpeg')
        };
    } catch (err) {
        console.error('⚠️ [ViewOnce Reveal Error]:', err?.message || err);
        return null;
    }
}
