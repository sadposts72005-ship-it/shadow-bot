import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import webp from 'node-webpmux';

let _stickerFfmpegBinCache = null;
function getStickerFfmpegBin() {
    if (_stickerFfmpegBinCache) return _stickerFfmpegBinCache;
    try {
        const req = createRequire(import.meta.url);
        const installer = req('@ffmpeg-installer/ffmpeg');
        if (installer?.path && fs.existsSync(installer.path)) {
            try { fs.chmodSync(installer.path, 0o755); } catch (_) {}
            _stickerFfmpegBinCache = installer.path;
            return _stickerFfmpegBinCache;
        }
    } catch (_) {}
    _stickerFfmpegBinCache = 'ffmpeg';
    return _stickerFfmpegBinCache;
}
import { 
    downloadContentFromMessage, 
    downloadMediaMessage, 
    prepareWAMessageMedia, 
    generateWAMessageFromContent, 
    proto 
} from '@whiskeysockets/baileys';

// 🔊 تفعيل تشفير ملصقات الصوت الرسمية (Sound Stickers) في بروتوكول بايلز
if (proto?.Message?.StickerMessage && !proto.Message.StickerMessage._audioPatched) {
    const origStickerEncode = proto.Message.StickerMessage.encode;
    proto.Message.StickerMessage.encode = function encode(m, w) {
        w = origStickerEncode.call(this, m, w);
        if (m.audioMessage != null) {
            proto.Message.AudioMessage.encode(m.audioMessage, w.uint32(210).fork()).ldelim();
        }
        return w;
    };
    proto.Message.StickerMessage._audioPatched = true;
}

if (proto?.Message && !proto.Message._audioStickerPatched) {
    const origMessageEncode = proto.Message.encode;
    proto.Message.encode = function encode(m, w) {
        w = origMessageEncode.call(this, m, w);
        if (m.audioStickerMessage != null) {
            proto.Message.FutureProofMessage.encode(m.audioStickerMessage, w.uint32(1074).fork()).ldelim();
        }
        return w;
    };
    proto.Message._audioStickerPatched = true;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * دالة تنظيف النص العربي
 */
function normalizeArabic(text) {
    if (!text) return '';
    return text.trim().toLowerCase()
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي');
}

/**
 * إضافة حقوق الستيكر (Pack Name & Author) عبر EXIF WebP
 */
export async function addExif(webpBuffer, packname = 'Shadow Bot', author = 'Shadow Bot') {
    try {
        const json = {
            'sticker-pack-id': crypto.randomBytes(16).toString('hex'),
            'sticker-pack-name': packname,
            'sticker-pack-publisher': author,
            'emojis': ['❤️', '🔥', '✨']
        };

        const exifAttr = Buffer.from([
            0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00,
            0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00,
            0x00, 0x00
        ]);

        const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
        const exif = Buffer.concat([exifAttr, jsonBuffer]);
        exif.writeUIntLE(jsonBuffer.length, 14, 4);

        const img = new webp.Image();
        await img.load(webpBuffer);
        img.exif = exif;
        return await img.save(null);
    } catch (e) {
        console.error('⚠️ [Sticker EXIF Error]:', e.message);
        return webpBuffer;
    }
}

/**
 * تحويل الصورة (JPG/PNG) إلى WebP بدقة 512x512 مع شفافية
 */
export function convertImageToWebp(imgBuffer) {
    return new Promise((resolve) => {
        const randId = Math.random().toString(36).substring(2, 8);
        const tmpInput = path.join(os.tmpdir(), `stk_img_in_${Date.now()}_${randId}.img`);
        const tmpOutput = path.join(os.tmpdir(), `stk_img_out_${Date.now()}_${randId}.webp`);

        try {
            fs.writeFileSync(tmpInput, imgBuffer);
            const ff = spawn(getStickerFfmpegBin(), [
                '-y',
                '-threads', '1',
                '-i', tmpInput,
                '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
                '-c:v', 'libwebp',
                '-preset', 'default',
                '-loop', '0',
                '-an',
                '-vsync', '0',
                '-s', '512:512',
                tmpOutput
            ]);

            ff.on('close', (code) => {
                try { if (fs.existsSync(tmpInput)) fs.unlinkSync(tmpInput); } catch (_) {}
                if (code === 0 && fs.existsSync(tmpOutput)) {
                    try {
                        const outBuf = fs.readFileSync(tmpOutput);
                        try { fs.unlinkSync(tmpOutput); } catch (_) {}
                        if (outBuf && outBuf.length > 0) return resolve(outBuf);
                    } catch (_) {}
                }
                try { if (fs.existsSync(tmpOutput)) fs.unlinkSync(tmpOutput); } catch (_) {}
                resolve(null);
            });

            ff.on('error', (err) => {
                try { if (fs.existsSync(tmpInput)) fs.unlinkSync(tmpInput); } catch (_) {}
                try { if (fs.existsSync(tmpOutput)) fs.unlinkSync(tmpOutput); } catch (_) {}
                console.error('⚠️ FFmpeg error during image-to-webp:', err.message);
                resolve(null);
            });
        } catch (e) {
            try { if (fs.existsSync(tmpInput)) fs.unlinkSync(tmpInput); } catch (_) {}
            try { if (fs.existsSync(tmpOutput)) fs.unlinkSync(tmpOutput); } catch (_) {}
            console.error('⚠️ Exception during image-to-webp conversion:', e.message);
            resolve(null);
        }
    });
}

/**
 * استخراج مدة الفيديو بالثواني عبر ffmpeg عند عدم توفرها في بيانات الرسالة
 */
function probeVideoFileDuration(filePath) {
    return new Promise((resolve) => {
        try {
            const ff = spawn(getStickerFfmpegBin(), ['-i', filePath]);
            let stderr = '';
            const timer = setTimeout(() => {
                try { ff.kill('SIGKILL'); } catch (_) {}
                resolve(0);
            }, 5000);
            ff.stderr.on('data', (chunk) => {
                if (stderr.length < 8192) stderr += chunk.toString();
            });
            ff.on('close', () => {
                clearTimeout(timer);
                const m = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/i);
                if (!m) return resolve(0);
                const total = (parseInt(m[1], 10) * 3600) + (parseInt(m[2], 10) * 60) + parseFloat(m[3]);
                return resolve(Number.isFinite(total) && total > 0 ? total : 0);
            });
            ff.on('error', () => {
                clearTimeout(timer);
                resolve(0);
            });
        } catch (_) {
            resolve(0);
        }
    });
}

function runFfmpegVideoToWebp(tmpInput, tmpOutput, { size, fps, quality, maxSeconds = 40 }) {
    return new Promise((resolve) => {
        let settled = false;
        let killTimer = null;
        const done = (res) => {
            if (settled) return;
            settled = true;
            if (killTimer) clearTimeout(killTimer);
            resolve(res);
        };
        try {
            const args = ['-y', '-threads', '1'];
            if (maxSeconds && maxSeconds > 0) {
                args.push('-t', String(maxSeconds));
            }
            args.push(
                '-i', tmpInput,
                // تطبيق fps أولاً قبل scale/pad يقلل عمل المعالج 4-5 أضعاف، وبدون -vsync 0 لضمان توقيت إطارات ثابت وسلس في واتساب
                '-vf', `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
                '-c:v', 'libwebp',
                '-lossless', '0',
                '-compression_level', '1',
                '-q:v', String(quality),
                '-loop', '0',
                '-an',
                tmpOutput
            );

            const ff = spawn(getStickerFfmpegBin(), args);
            killTimer = setTimeout(() => {
                try { ff.kill('SIGKILL'); } catch (_) {}
                done(null);
            }, 45000);
            ff.on('close', (code) => {
                if (code === 0 && fs.existsSync(tmpOutput)) {
                    try {
                        const outBuf = fs.readFileSync(tmpOutput);
                        if (outBuf && outBuf.length > 0) return done(outBuf);
                    } catch (_) {}
                }
                done(null);
            });
            ff.on('error', (err) => {
                console.error('⚠️ FFmpeg error during video-to-webp:', err.message);
                done(null);
            });
        } catch (e) {
            console.error('⚠️ Exception during video-to-webp conversion:', e.message);
            done(null);
        }
    });
}

/**
 * تحويل فيديو أو GIF إلى ستيكر متحرك WebP سلس وسريع حتى 40 ثانية دون تعليق
 */
export async function convertVideoToWebp(vidBuffer, options = {}) {
    if (!vidBuffer || vidBuffer.length > 14 * 1024 * 1024) {
        return null;
    }
    const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    if (rssMb >= 205 || global.__shadowVideoStickerBusy) {
        return null;
    }
    global.__shadowVideoStickerBusy = true;
    const randId = Math.random().toString(36).substring(2, 8);
    const tmpInput = path.join(os.tmpdir(), `stk_vid_in_${Date.now()}_${randId}.mp4`);
    const tmpOutput = path.join(os.tmpdir(), `stk_vid_out_${Date.now()}_${randId}.webp`);
    const MAX_STICKER_SECONDS = Math.min(40, Number(options.maxSecondsCap) || 40);

    const cleanup = () => {
        global.__shadowVideoStickerBusy = false;
        try { if (fs.existsSync(tmpInput)) fs.unlinkSync(tmpInput); } catch (_) {}
        try { if (fs.existsSync(tmpOutput)) fs.unlinkSync(tmpOutput); } catch (_) {}
    };

    try {
        fs.writeFileSync(tmpInput, vidBuffer);

        let dur = Number(options.durationSec || 0);
        if (!dur || dur <= 0) {
            dur = await probeVideoFileDuration(tmpInput);
        }
        const effectiveDur = dur > 0 ? Math.min(dur, MAX_STICKER_SECONDS) : MAX_STICKER_SECONDS;

        // تدرّج ذكي من خطوة واحدة (1-pass) حسب مدة الفيديو ليصل دائماً لحجم سلس (< 750 KB) بدون تجميد أو إعادة ترميز طويلة
        const tiers = [
            { size: 384, fps: 12, quality: 36 },
            { size: 320, fps: 10, quality: 28 },
            { size: 256, fps: 8, quality: 22 },
            { size: 224, fps: 7, quality: 18 },
            { size: 192, fps: 6, quality: 16 },
            { size: 160, fps: 5, quality: 14 }
        ];

        let startIdx = 2;
        if (effectiveDur <= 8) startIdx = 0;
        else if (effectiveDur <= 15) startIdx = 1;
        else if (effectiveDur <= 22) startIdx = 2;
        else if (effectiveDur <= 30) startIdx = 3;
        else startIdx = 4;

        const maxAllowedBytes = 780 * 1024;
        let bestBuf = null;
        let attempts = 0;
        for (let i = startIdx; i < tiers.length && attempts < 2; i++, attempts++) {
            try { if (fs.existsSync(tmpOutput)) fs.unlinkSync(tmpOutput); } catch (_) {}
            const outBuf = await runFfmpegVideoToWebp(tmpInput, tmpOutput, {
                ...tiers[i],
                maxSeconds: MAX_STICKER_SECONDS
            });
            if (outBuf && outBuf.length > 0) {
                if (!bestBuf || outBuf.length < bestBuf.length) {
                    bestBuf = outBuf;
                }
                if (outBuf.length <= maxAllowedBytes) {
                    cleanup();
                    return outBuf;
                }
            }
        }
        cleanup();
        return bestBuf;
    } catch (e) {
        cleanup();
        console.error('⚠️ Exception during video-to-webp conversion:', e.message);
        return null;
    }
}

export function convertVideoToAudio(vidBuffer, options = {}) {
    return new Promise((resolve) => {
        const randId = Math.random().toString(36).substring(2, 8);
        const tmpInput = path.join(os.tmpdir(), `stk_aud_in_${Date.now()}_${randId}.mp4`);
        const tmpOutput = path.join(os.tmpdir(), `stk_aud_out_${Date.now()}_${randId}.ogg`);
        const maxSeconds = Math.min(40, Number(options.maxSeconds) || 40);
        const bitrate = options.bitrate || '32k';
        let settled = false;
        let killTimer = null;
        const done = (res) => {
            if (settled) return;
            settled = true;
            if (killTimer) clearTimeout(killTimer);
            try { if (fs.existsSync(tmpInput)) fs.unlinkSync(tmpInput); } catch (_) {}
            try { if (fs.existsSync(tmpOutput)) fs.unlinkSync(tmpOutput); } catch (_) {}
            resolve(res);
        };

        try {
            fs.writeFileSync(tmpInput, vidBuffer);
            const args = ['-y', '-threads', '1'];
            if (maxSeconds && maxSeconds > 0) {
                args.push('-t', String(maxSeconds));
            }
            args.push(
                '-i', tmpInput,
                '-vn',
                '-c:a', 'libopus',
                '-b:a', String(bitrate),
                '-ac', '1',
                '-avoid_negative_ts', 'make_zero',
                tmpOutput
            );

            const ff = spawn(getStickerFfmpegBin(), args);
            killTimer = setTimeout(() => {
                try { ff.kill('SIGKILL'); } catch (_) {}
                done(null);
            }, 30000);

            ff.on('close', (code) => {
                if (code === 0 && fs.existsSync(tmpOutput)) {
                    try {
                        const outBuf = fs.readFileSync(tmpOutput);
                        if (outBuf && outBuf.length > 0) return done(outBuf);
                    } catch (_) {}
                }
                done(null);
            });

            ff.on('error', (err) => {
                console.error('⚠️ FFmpeg error during video-to-audio:', err.message);
                done(null);
            });
        } catch (e) {
            console.error('⚠️ Exception during video-to-audio conversion:', e.message);
            done(null);
        }
    });
}

/**
 * تنزيل ميديا من رسالة Baileys
 */
async function downloadMedia(mediaMessage, type, targetMek = null, currentConn = null) {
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
        for await (const chunk of stream) {
            chunks.push(chunk);
        }
        return Buffer.concat(chunks);
    } catch (e) {
        console.error(`⚠️ Error downloading media (${type}):`, e.message);
        return null;
    }
}

/**
 * استخراج الميديا من الرسالة الحالية أو من الريبلاي
 */
async function extractMediaFromMessageOrQuoted(mek, currentConn = null) {
    let msg = mek.message;
    while (msg?.ephemeralMessage || msg?.viewOnceMessage || msg?.viewOnceMessageV2 || msg?.documentWithCaptionMessage) {
        msg = msg.ephemeralMessage?.message ||
              msg.viewOnceMessage?.message ||
              msg.viewOnceMessageV2?.message ||
              msg.documentWithCaptionMessage?.message || msg;
    }

    // 1. فحص الرسالة نفسها
    if (msg?.imageMessage) {
        const buf = await downloadMedia(msg.imageMessage, 'image', mek, currentConn);
        if (buf && buf.length > 0) return { buffer: buf, type: 'image' };
    }
    if (msg?.stickerMessage) {
        const buf = await downloadMedia(msg.stickerMessage, 'sticker', mek, currentConn);
        if (buf && buf.length > 0) return { buffer: buf, type: 'sticker' };
    }
    if (msg?.videoMessage && (!msg.videoMessage.seconds || msg.videoMessage.seconds <= 300)) {
        const buf = await downloadMedia(msg.videoMessage, 'video', mek, currentConn);
        if (buf && buf.length > 0) return { buffer: buf, type: 'video', seconds: Number(msg.videoMessage.seconds || 0) };
    }

    // 2. فحص الريبلاي المقتبس
    const ctxInfo = msg?.extendedTextMessage?.contextInfo ||
                    mek.message?.extendedTextMessage?.contextInfo ||
                    msg?.imageMessage?.contextInfo ||
                    msg?.videoMessage?.contextInfo ||
                    msg?.stickerMessage?.contextInfo;
    let quoted = ctxInfo?.quotedMessage;
    if (quoted) {
        while (quoted.ephemeralMessage || quoted.viewOnceMessage || quoted.viewOnceMessageV2 || quoted.documentWithCaptionMessage) {
            quoted = quoted.ephemeralMessage?.message ||
                     quoted.viewOnceMessage?.message ||
                     quoted.viewOnceMessageV2?.message ||
                     quoted.documentWithCaptionMessage?.message || quoted;
        }

        const quotedMek = {
            key: {
                remoteJid: mek.key?.remoteJid || mek.chat,
                id: ctxInfo?.stanzaId,
                participant: ctxInfo?.participant
            },
            message: quoted
        };

        if (quoted.imageMessage) {
            const buf = await downloadMedia(quoted.imageMessage, 'image', quotedMek, currentConn);
            if (buf && buf.length > 0) return { buffer: buf, type: 'image' };
        }
        if (quoted.stickerMessage) {
            const buf = await downloadMedia(quoted.stickerMessage, 'sticker', quotedMek, currentConn);
            if (buf && buf.length > 0) return { buffer: buf, type: 'sticker' };
        }
        if (quoted.videoMessage && (!quoted.videoMessage.seconds || quoted.videoMessage.seconds <= 300)) {
            const buf = await downloadMedia(quoted.videoMessage, 'video', quotedMek, currentConn);
            if (buf && buf.length > 0) return { buffer: buf, type: 'video', seconds: Number(quoted.videoMessage.seconds || 0) };
        }
    }

    return null;
}

/**
 * معالج أمر الاستيكر (العادي والاستيكر بالصوت)
 */
export async function handleStickerCommand(mek, currentConn, rawBody) {
    try {
        const body = rawBody || '';
        const normalized = normalizeArabic(body.trim().toLowerCase());

        // فحص هل النص يمثل أمر استيكر صوت أو استيكر فيديو (بدون صوت)
        const isSoundStickerCmd = /^(?:استيكر\s*صوت|استيكر\s*بالصوت|ستيكر\s*صوت|ستيكر\s*بالصوت|ملصق\s*صوت|ملصق\s*بالصوت|sound\s*sticker|sticker\s*sound)(\s|$)/i.test(normalized);
        const isVideoStickerCmd = !isSoundStickerCmd && /^(?:استيكر\s*فيديو|ستيكر\s*فيديو|ملصق\s*فيديو|فيديو\s*استيكر|video\s*sticker|sticker\s*video)(\s|$)/i.test(normalized);

        // فحص هل النص يمثل أمر استيكر عادي أو سرقة وتعديل حقوق
        const isStickerCmd = !isSoundStickerCmd && !isVideoStickerCmd && /^(?:استيكر|ستيكر|ملصق|sticker|s|سرق[هة]|اسرق|تعديل\s*(?:حقوق|حقيق)(?:\s*استيكر)?|استيكر\s*(?:حقوق|حقيق)|ستيكر\s*(?:حقوق|حقيق)|سرقة\s*استيكر|سرقة\s*الاستيكر|سرقه\s*استيكر|سرقه\s*الاستيكر)(\s|$)/i.test(normalized);

        if (!isSoundStickerCmd && !isVideoStickerCmd && !isStickerCmd) return false;

        const from = mek.key?.remoteJid || mek.chat;
        if (!from) return false;

        // ══════════════════════════════════════════════════════════════════
        // 🔊🎬 [مسار أوامر استيكر صوت / استيكر فيديو - تحويل كامل مدة الفيديو إلى استيكر متحرك]
        // ══════════════════════════════════════════════════════════════════
        if (isSoundStickerCmd || isVideoStickerCmd) {
            let customAuthor = null;
            const rightsPattern = isSoundStickerCmd
                ? /^(?:استيكر|ستيكر|ملصق)\s*(?:صوت|بالصوت)\s*(?:حقوق|حقيق|حقوقه|حقوقي|حقوقها)?\s*[:\-]?\s*(.+)$/i
                : /^(?:(?:استيكر|ستيكر|ملصق)\s*فيديو|فيديو\s*استيكر)\s*(?:حقوق|حقيق|حقوقه|حقوقي|حقوقها)?\s*[:\-]?\s*(.+)$/i;
            const matchVideoRights = body.match(rightsPattern);
            if (matchVideoRights && matchVideoRights[1]) {
                const parsed = matchVideoRights[1].trim();
                if (parsed && !/^(حقوق|حقوقه|حقوقي|صوت|بالصوت|فيديو)$/i.test(parsed)) {
                    customAuthor = parsed;
                }
            }
            if (!customAuthor && normalized.includes('شادو')) {
                customAuthor = 'شادو';
            }

            const packname = 'Shadow Bot';
            const author = customAuthor ? customAuthor : 'Shadow Bot';

            const mediaObj = await extractMediaFromMessageOrQuoted(mek, currentConn);

            if (!mediaObj || !mediaObj.buffer) {
                await delay(1500);
                await currentConn.sendMessage(from, { react: { text: '💡', key: mek.key } }).catch(() => {});
                await delay(1500);
                const guideMsg = isSoundStickerCmd
                    ? `🔊 *طريقة عمل استيكر بصوت:* ✨\n\n` +
                      `1️⃣ ابعت فيديو واكتب في الكابشن: *استيكر صوت* 🎥\n` +
                      `2️⃣ أو اعمل ريبلاي (رد) على أي فيديو واكتب: *استيكر صوت* 💬\n\n` +
                      `🏷️ *عايز تكتب اسمك في الحقوق تحت شادو بوت؟*\n` +
                      `اكتب: *استيكر صوت حقوق [اسمك]*\n` +
                      `💡 _مثال:_ *استيكر صوت حقوق شادو* 👑`
                    : `🎬 *طريقة عمل استيكر فيديو متحرك (بدون صوت):* ✨\n\n` +
                      `1️⃣ ابعت فيديو واكتب في الكابشن: *استيكر فيديو* 🎥\n` +
                      `2️⃣ أو اعمل ريبلاي (رد) على أي فيديو واكتب: *استيكر فيديو* 💬\n\n` +
                      `🏷️ *عايز تكتب اسمك في الحقوق تحت شادو بوت؟*\n` +
                      `اكتب: *استيكر فيديو حقوق [اسمك]*\n` +
                      `💡 _مثال:_ *استيكر فيديو حقوق شادو* 👑`;
                await currentConn.sendMessage(from, { text: guideMsg }, { quoted: mek });
                return true;
            }

            if (mediaObj.type !== 'video') {
                await delay(1000);
                await currentConn.sendMessage(from, { react: { text: '⚠️', key: mek.key } }).catch(() => {});
                const cmdLabel = isSoundStickerCmd ? 'استيكر صوت' : 'استيكر فيديو';
                await currentConn.sendMessage(from, { 
                    text: `⚠️ *أمر ${cmdLabel} مخصص للفيديوهات فقط.*\n` +
                          `💡 لتحويل الصورة أو الاستيكر العادي اكتب: *استيكر* 🖼️` 
                }, { quoted: mek });
                return true;
            }

            await delay(1500);
            await currentConn.sendMessage(from, { react: { text: '⏳', key: mek.key } }).catch(() => {});

            // تحويل الفيديو بالتسلسل (الفيديو ثم الصوت) لتخفيف الـ CPU والرام على سيرفرات 256 MB ومنع التعليق
            const videoDurSec = Math.min(40, Number(mediaObj.seconds || 0) || 0);
            const webpBuf = await convertVideoToWebp(mediaObj.buffer, { fullDuration: true, durationSec: Number(mediaObj.seconds || 0), maxSecondsCap: 40 });
            const audioBuf = (webpBuf && isSoundStickerCmd)
                ? await convertVideoToAudio(mediaObj.buffer, { maxSeconds: 40 })
                : null;

            if (!webpBuf) {
                await delay(1000);
                await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
                await currentConn.sendMessage(from, { text: '❌ فشل تحويل الفيديو إلى استيكر، تأكد من صحة الفيديو وحاول مرة أخرى.' }, { quoted: mek });
                return true;
            }

            const stampedSticker = await addExif(webpBuf, packname, author);

            await delay(1500);

            // إرسال الاستيكر بالصوت المدمج لأمر (استيكر صوت)، أو استيكر متحرك صامت لأمر (استيكر فيديو)
            let sentSuccessfully = false;
            if (isSoundStickerCmd && audioBuf && audioBuf.length > 0 && typeof currentConn.waUploadToServer === 'function' && typeof currentConn.relayMessage === 'function') {
                try {
                    const audioMediaPayload = {
                        audio: audioBuf,
                        mimetype: 'audio/ogg; codecs=opus',
                        ptt: true,
                        ...(videoDurSec > 0 ? { seconds: Math.max(1, Math.round(videoDurSec)) } : {})
                    };
                    const [resStk, resAud] = await Promise.all([
                        prepareWAMessageMedia({ sticker: stampedSticker }, { upload: currentConn.waUploadToServer }),
                        prepareWAMessageMedia(audioMediaPayload, { upload: currentConn.waUploadToServer })
                    ]);

                    if (resStk?.stickerMessage && resAud?.audioMessage) {
                        const stickerMsg = {
                            ...resStk.stickerMessage,
                            isAnimated: true,
                            audioMessage: resAud.audioMessage
                        };

                        const soundStickerContent = {
                            stickerMessage: stickerMsg,
                            audioStickerMessage: {
                                message: {
                                    stickerMessage: stickerMsg
                                }
                            }
                        };

                        const waMsg = generateWAMessageFromContent(from, soundStickerContent, {
                            quoted: mek,
                            userJid: currentConn.user?.id
                        });

                        await currentConn.relayMessage(from, waMsg.message, { messageId: waMsg.key.id });
                        sentSuccessfully = true;
                    }
                } catch (relayErr) {
                    console.error('⚠️ [Sound Sticker native packaging error]:', relayErr.message);
                }
            }

            // الإرسال الاعتيادي للاستيكر المتحرك (لأمر استيكر فيديو أو عند تعذر تغليف الصوت)
            if (!sentSuccessfully) {
                await currentConn.sendMessage(from, { sticker: stampedSticker }, { quoted: mek });
            }

            await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});

            if (mediaObj) mediaObj.buffer = null;
            if (typeof global.gc === 'function') {
                try { global.gc(); } catch (_) {}
            }

            return true;
        }

        // ══════════════════════════════════════════════════════════════════
        // 📸 [مسار أمر الاستيكر العادي وتعديل وسرقة الحقوق]
        // ══════════════════════════════════════════════════════════════════
        // استخراج حقوق مخصصة إن وُجدت
        let customAuthor = null;
        const matchRights = body.match(/^(?:استيكر|ستيكر|ملصق|sticker|s|سرق[هة]|اسرق|تعديل\s*(?:حقوق|حقيق)(?:\s*استيكر)?|سرقة\s*استيكر|سرقة\s*الاستيكر|سرقه\s*استيكر|سرقه\s*الاستيكر)\s*(?:حقوق|حقيق|حقوقه|حقوقي|حقوقها)?\s*[:\-]?\s*(.+)$/i);
        if (matchRights && matchRights[1]) {
            const parsed = matchRights[1].trim();
            if (parsed && !/^(حقوق|حقوقه|حقوقي)$/i.test(parsed)) {
                customAuthor = parsed;
            }
        }
        if (!customAuthor && normalized.includes('شادو')) {
            customAuthor = 'شادو';
        }

        const packname = 'Shadow Bot';
        const author = customAuthor ? customAuthor : 'Shadow Bot';

        // محاولة استخراج الميديا
        const mediaObj = await extractMediaFromMessageOrQuoted(mek, currentConn);

        // إذا لم تكن هناك صورة أو استيكر
        if (!mediaObj || !mediaObj.buffer) {
            await delay(1500);
            await currentConn.sendMessage(from, { react: { text: '💡', key: mek.key } }).catch(() => {});
            await delay(1500);
            const guideMsg = `📸 *طريقة تحويل صورة إلى استيكر:* ✨\n\n` +
                             `1️⃣ ابعت صورة واكتب في الوصف (الكابشن): *استيكر* 🖼️\n` +
                             `2️⃣ أو اعمل ريبلاي (رد) على أي صورة أو ستيكر واكتب: *استيكر* 💬\n\n` +
                             `🔊 *عايز استيكر بالصوت من فيديو؟*\n` +
                             `ابعت فيديو واكتب: *استيكر صوت* 🎥\n\n` +
                             `🏷️ *عايز تكتب اسمك في الحقوق تحت شادو بوت؟*\n` +
                             `اكتب: *استيكر حقوق [اسمك]*\n` +
                             `💡 _مثال:_ *استيكر حقوق أحمد* أو *ستيكر حقوق الملك شادو* 👑`;
            await currentConn.sendMessage(from, { text: guideMsg }, { quoted: mek });
            return true;
        }

        // تأخير طبيعي مثل باقي أوامر البوت والتفاعل بالانتظار
        await delay(1500);
        await currentConn.sendMessage(from, { react: { text: '⏳', key: mek.key } }).catch(() => {});

        let webpBuf = null;
        if (mediaObj.type === 'sticker') {
            // ستيكر أصلي، نستخدم الـ buffer مباشرة لإعادة وضع الحقوق
            webpBuf = mediaObj.buffer;
        } else if (mediaObj.type === 'image') {
            webpBuf = await convertImageToWebp(mediaObj.buffer);
        } else if (mediaObj.type === 'video') {
            webpBuf = await convertVideoToWebp(mediaObj.buffer, {
                durationSec: Number(mediaObj.seconds || 0),
                maxSecondsCap: 40
            });
        }

        if (!webpBuf) {
            await delay(1000);
            await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
            await currentConn.sendMessage(from, { text: '❌ فشل تحويل الصورة إلى ستيكر، تأكد من صحة الصورة وحاول مرة أخرى.' }, { quoted: mek });
            return true;
        }

        // إضافة حقوق EXIF
        const stampedSticker = await addExif(webpBuf, packname, author);

        // تأخير واقعي وطبيعي قبل الإرسال لمحاكاة المعالجة الطبيعية وتجنب السرعة الزائدة
        await delay(2000);

        // إرسال الستيكر
        await currentConn.sendMessage(from, { sticker: stampedSticker }, { quoted: mek });
        await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});

        // 🧹 تحرير وتفريغ الذاكرة فوراً لمنع تراكم الرام
        webpBuf = null;
        if (mediaObj) mediaObj.buffer = null;
        if (typeof global.gc === 'function') {
            try { global.gc(); } catch (_) {}
        }

        return true;
    } catch (err) {
        console.error('⚠️ [Error handling sticker command]:', err);
        return false;
    }
}

export default handleStickerCommand;
