// plugins/shadow-media.js
// 🎵📸 ميديا وتأثيرات شادو بوت: برات | تأثير (صوت) | لصورة | لصوت
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import axios from 'axios';
import { downloadContentFromMessage } from '@whiskeysockets/baileys';
import { addExif, convertImageToWebp } from './sticker.js';

let _ffmpegBin = null;
function getFfmpegBin() {
    if (_ffmpegBin) return _ffmpegBin;
    try {
        const req = createRequire(import.meta.url);
        const installer = req('@ffmpeg-installer/ffmpeg');
        if (installer?.path && fs.existsSync(installer.path)) {
            try { fs.chmodSync(installer.path, 0o755); } catch (_) {}
            _ffmpegBin = installer.path;
            return _ffmpegBin;
        }
    } catch (_) {}
    _ffmpegBin = 'ffmpeg';
    return _ffmpegBin;
}

function normalizeAr(text) {
    if (!text) return '';
    return String(text).trim().toLowerCase()
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/\s+/g, ' ');
}

function unwrapMsg(m) {
    let cur = m;
    for (let i = 0; i < 8 && cur; i++) {
        const next = cur.ephemeralMessage?.message ||
            cur.viewOnceMessage?.message ||
            cur.viewOnceMessageV2?.message ||
            cur.viewOnceMessageV2Extension?.message ||
            cur.documentWithCaptionMessage?.message;
        if (!next) break;
        cur = next;
    }
    return cur;
}

function getQuotedMessage(mek) {
    const msg = unwrapMsg(mek?.message);
    const ctx = msg?.extendedTextMessage?.contextInfo ||
        msg?.imageMessage?.contextInfo ||
        msg?.videoMessage?.contextInfo ||
        mek?.message?.extendedTextMessage?.contextInfo;
    return unwrapMsg(ctx?.quotedMessage) || null;
}

async function downloadWaStream(mediaObj, type) {
    const stream = await downloadContentFromMessage(mediaObj, type);
    const chunks = [];
    let total = 0;
    for await (const c of stream) {
        total += c.length;
        if (total > 20 * 1024 * 1024) throw new Error('حجم الملف كبير جداً (الحد الأقصى 20MB)');
        chunks.push(c);
    }
    return Buffer.concat(chunks);
}

function runFfmpeg(args, timeoutMs = 35000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(getFfmpegBin(), ['-y', '-threads', '1', ...args], { windowsHide: true });
        let stderr = '';
        const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch (_) {}
            reject(new Error('انتهى وقت المعالجة'));
        }, timeoutMs);
        timer.unref?.();
        proc.stderr.on('data', d => { stderr += d.toString().slice(-300); });
        proc.on('error', err => { clearTimeout(timer); reject(err); });
        proc.on('close', code => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else reject(new Error(stderr || `ffmpeg exited with code ${code}`));
        });
    });
}

// ═══════════════════════════════════════════════════
// فلاتر الصوت (تأثير)
// ═══════════════════════════════════════════════════
const AUDIO_EFFECTS = {
    'روبوت': { label: 'روبوت 🤖', filter: 'afftfilt=real=\'hypot(re,im)*sin(0)\':imag=\'hypot(re,im)*cos(0)\':win_size=512:overlap=0.75' },
    'سنجاب': { label: 'سنجاب 🐿️', filter: 'asetrate=44100*1.45,aresample=44100,atempo=0.95' },
    'عميق':  { label: 'عميق 🗣️', filter: 'asetrate=44100*0.72,aresample=44100,atempo=1.15' },
    'سريع':  { label: 'سريع ⚡', filter: 'atempo=1.45' },
    'بطيء':  { label: 'بطيء 🐢', filter: 'atempo=0.75' },
    'بطئ':   { label: 'بطيء 🐢', filter: 'atempo=0.75' },
    'صدى':   { label: 'صدى 🔊', filter: 'aecho=0.8:0.88:60:0.4' },
    'صدي':   { label: 'صدى 🔊', filter: 'aecho=0.8:0.88:60:0.4' },
    'بيس':   { label: 'بيس قوي 🎵', filter: 'equalizer=f=60:width_type=o:width=2:g=14' }
};

async function fetchBratImageBuffer(text) {
    const encoded = encodeURIComponent(text);
    const urls = [
        `https://aqul-brat.hf.space/?text=${encoded}`,
        `https://brat.caliphdev.com/api/brat?text=${encoded}`,
        `https://api.siputzx.my.id/api/m/brat?text=${encoded}`
    ];
    for (const url of urls) {
        try {
            const res = await axios.get(url, {
                responseType: 'arraybuffer',
                timeout: 15000,
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });
            const buf = Buffer.from(res.data || '');
            if (buf.length > 1000) return buf;
        } catch (_) {}
    }
    return null;
}

export async function handleShadowMediaCommands({
    mek,
    currentConn,
    from,
    normalizedBody,
    rawBody,
    botName = 'شادو بوت',
    respondWithStrictTiming
}) {
    const norm = normalizeAr(normalizedBody || rawBody);
    const replyText = async (emoji, text) => {
        await respondWithStrictTiming(emoji, async () => {
            await currentConn.sendMessage(from, { text }, { quoted: mek });
        });
    };

    // ═══════════════════════════════════════════════════
    // 1. أمر برات [النص] ➔ ملصق Brat بحقوق Shadow Bot
    // ═══════════════════════════════════════════════════
    const bratMatch = (rawBody || '').trim().match(/^(?:\.|\/|!)?(?:برات|brat)(?:\s+([\s\S]+))?$/i);
    if (bratMatch) {
        const quoted = getQuotedMessage(mek);
        const qText = quoted?.conversation || quoted?.extendedTextMessage?.text || '';
        const text = (bratMatch[1] || qText || '').trim();
        if (!text) {
            await replyText('🎨', `🎨 *ملصق برات (Brat) — ${botName}*\n\n📌 *الاستخدام:* اكتب *برات [النص]* أو اعمل ريبلاي على رسالة واكتب *برات*\n• _مثال:_ *برات شادو بوت عم الكل*`);
            return true;
        }

        await respondWithStrictTiming('🎨', async () => {
            try {
                const rawBuf = await fetchBratImageBuffer(text.slice(0, 140));
                if (!rawBuf) {
                    await currentConn.sendMessage(from, { text: '❌ تعذر إنشاء ملصق برات حالياً، جرب مرة تانية بعد لحظات.' }, { quoted: mek });
                    return;
                }
                const webpBuf = await convertImageToWebp(rawBuf);
                if (!webpBuf) {
                    await currentConn.sendMessage(from, { image: rawBuf, caption: `🎨 *${botName}*` }, { quoted: mek });
                    return;
                }
                const finalSticker = await addExif(webpBuf, botName || 'Shadow Bot', 'Shadow Bot');
                await currentConn.sendMessage(from, { sticker: finalSticker }, { quoted: mek });
            } catch (err) {
                console.error('[Shadow Brat Error]:', err?.message || err);
                await currentConn.sendMessage(from, { text: '❌ حصل خطأ أثناء إنشاء ملصق برات.' }, { quoted: mek });
            }
        });
        return true;
    }

    // ═══════════════════════════════════════════════════
    // 2. أمر تأثير [النوع] (بالرد على فويس/أغنية)
    // ═══════════════════════════════════════════════════
    const effectMatch = norm.match(/^(?:\.|\/|!)?(?:تاثير|تأثير|فلتر\s*صوت)(?:\s+(.+))?$/i);
    if (effectMatch) {
        const effectName = (effectMatch[1] || '').trim();
        const effect = AUDIO_EFFECTS[effectName];
        const quoted = getQuotedMessage(mek);
        const audioMsg = quoted?.audioMessage || unwrapMsg(mek?.message)?.audioMessage;

        if (!effect || !audioMsg) {
            await replyText(
                '🎛️',
                `🎛️ *تأثيرات الصوت — ${botName}*\n` +
                `─── 𖤐 ──── 𖤐 ───\n` +
                `📌 اعمل ريبلاي على أي *فويس أو أغنية* واكتب:\n` +
                `• *تأثير روبوت* 🤖\n` +
                `• *تأثير سنجاب* 🐿️\n` +
                `• *تأثير عميق* 🗣️\n` +
                `• *تأثير سريع* ⚡\n` +
                `• *تأثير بطيء* 🐢\n` +
                `• *تأثير صدى* 🔊\n` +
                `• *تأثير بيس* 🎵`
            );
            return true;
        }

        await respondWithStrictTiming('🎛️', async () => {
            const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            const inFile = path.join(os.tmpdir(), `fx_in_${id}.ogg`);
            const outFile = path.join(os.tmpdir(), `fx_out_${id}.ogg`);
            try {
                const buf = await downloadWaStream(audioMsg, 'audio');
                fs.writeFileSync(inFile, buf);
                await runFfmpeg(['-i', inFile, '-af', effect.filter, '-c:a', 'libopus', '-b:a', '64k', outFile]);
                const outBuf = fs.readFileSync(outFile);
                await currentConn.sendMessage(from, {
                    audio: outBuf,
                    mimetype: 'audio/ogg; codecs=opus',
                    ptt: true
                }, { quoted: mek });
            } catch (err) {
                console.error('[Shadow Audio Effect Error]:', err?.message || err);
                await currentConn.sendMessage(from, { text: `❌ تعذر تطبيق التأثير (${effect.label}): ${err?.message || 'خطأ غير متوقع'}` }, { quoted: mek });
            } finally {
                try { if (fs.existsSync(inFile)) fs.unlinkSync(inFile); } catch (_) {}
                try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch (_) {}
            }
        });
        return true;
    }

    // ═══════════════════════════════════════════════════
    // 3. أمر لصورة (بالرد على استيكر ➔ صورة PNG)
    // ═══════════════════════════════════════════════════
    if (/^(?:\.|\/|!)?(?:لصوره|لصورة|تو\s*صوره|toimg)$/i.test(norm)) {
        const quoted = getQuotedMessage(mek);
        const stkMsg = quoted?.stickerMessage;
        if (!stkMsg) {
            await replyText('🖼️', `🖼️ اعمل ريبلاي على أي *استيكر* واكتب *لصورة* عشان أحوّله لصورة!`);
            return true;
        }
        await respondWithStrictTiming('🖼️', async () => {
            const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            const inFile = path.join(os.tmpdir(), `toimg_in_${id}.webp`);
            const outFile = path.join(os.tmpdir(), `toimg_out_${id}.png`);
            try {
                const buf = await downloadWaStream(stkMsg, 'sticker');
                fs.writeFileSync(inFile, buf);
                await runFfmpeg(['-i', inFile, '-frames:v', '1', outFile]);
                const pngBuf = fs.readFileSync(outFile);
                await currentConn.sendMessage(from, {
                    image: pngBuf,
                    caption: `✅ تم تحويل الاستيكر لصورة — *${botName}* 🖼️`
                }, { quoted: mek });
            } catch (err) {
                console.error('[Shadow ToImg Error]:', err?.message || err);
                await currentConn.sendMessage(from, { text: '❌ تعذر تحويل هذا الاستيكر لصورة (جرب استيكر ثابت).' }, { quoted: mek });
            } finally {
                try { if (fs.existsSync(inFile)) fs.unlinkSync(inFile); } catch (_) {}
                try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch (_) {}
            }
        });
        return true;
    }

    // ═══════════════════════════════════════════════════
    // 4. أمر لصوت (بالرد على فيديو ➔ فويس/صوت)
    // ═══════════════════════════════════════════════════
    if (/^(?:\.|\/|!)?(?:لصوت|تحويل\s*لصوت|استخراج\s*صوت|tomp3)$/i.test(norm)) {
        const quoted = getQuotedMessage(mek);
        const vidMsg = quoted?.videoMessage || unwrapMsg(mek?.message)?.videoMessage;
        if (!vidMsg) {
            await replyText('🎵', `🎵 ابعت فيديو أو اعمل ريبلاي على *فيديو* واكتب *لصوت* عشان أستخرج الصوت منه!`);
            return true;
        }
        await respondWithStrictTiming('🎵', async () => {
            const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            const inFile = path.join(os.tmpdir(), `toaud_in_${id}.mp4`);
            const outFile = path.join(os.tmpdir(), `toaud_out_${id}.mp3`);
            try {
                const buf = await downloadWaStream(vidMsg, 'video');
                fs.writeFileSync(inFile, buf);
                await runFfmpeg(['-i', inFile, '-vn', '-acodec', 'libmp3lame', '-b:a', '128k', outFile]);
                const mp3Buf = fs.readFileSync(outFile);
                await currentConn.sendMessage(from, {
                    audio: mp3Buf,
                    mimetype: 'audio/mpeg',
                    ptt: false
                }, { quoted: mek });
            } catch (err) {
                console.error('[Shadow ToAudio Error]:', err?.message || err);
                await currentConn.sendMessage(from, { text: '❌ تعذر استخراج الصوت من الفيديو.' }, { quoted: mek });
            } finally {
                try { if (fs.existsSync(inFile)) fs.unlinkSync(inFile); } catch (_) {}
                try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch (_) {}
            }
        });
        return true;
    }

    return false;
}
