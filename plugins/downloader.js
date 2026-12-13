// ============================================================================
// 📥 موديل التحميل والتحويل المباشر الشامل (تيك توك / إنستغرام / فيسبوك / يوتيوب / ميديا) - Shadow Bot
// ============================================================================

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import axios from 'axios';
import btchDownloader from 'btch-downloader';
import { downloadContentFromMessage } from '@whiskeysockets/baileys';
import { ytmp4 } from 'ytdl-lite';
import {
    pipeReadableToTempFile,
    streamUrlToTempFile as sharedStreamUrlToTempFile,
    getSongYtdlClient,
    isVisionOsBlocked,
    markVisionOsBlocked,
    resolveFfmpegBinary,
    convertMp4FileToMp3File,
    fetchFullSongMp3File
} from './datels.js';

const { igdl, fbdown, youtube: btchYoutube } = btchDownloader;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_MEDIA_STREAM_BYTES = 48 * 1024 * 1024;
const MAX_WHATSAPP_INLINE_BYTES = 45 * 1024 * 1024;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// إدارة جلسات اختيار الصيغة التفاعلية (فيديو MP4 أو صوت MP3 أو انتظار إرسال الرابط)
const convertSessions = new Map();
const convertTimers = new Map();

let _lastTikWmRequestAt = 0;

/**
 * تنظيف جلسة التحويل
 */
function clearConvertSession(cleanSender) {
    if (convertTimers.has(cleanSender)) {
        clearTimeout(convertTimers.get(cleanSender));
        convertTimers.delete(cleanSender);
    }
    const prev = convertSessions.get(cleanSender);
    if (prev?.chat && global.__shadowConvertAwaitingUrl) {
        global.__shadowConvertAwaitingUrl.delete(`${prev.chat}_${cleanSender}`);
    }
    convertSessions.delete(cleanSender);
}

function cleanupStaleDownloadTempFiles() {
    try {
        const tmpDir = os.tmpdir();
        const now = Date.now();
        for (const name of fs.readdirSync(tmpDir)) {
            if (!name.startsWith('shadow_dl_') && !name.startsWith('dl_in_') && !name.startsWith('dl_out_')) continue;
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

function safeUnlink(filePath) {
    if (!filePath) return;
    try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (_) {}
}

/**
 * توحيد ومعالجة النصوص العربية
 */
function normalizeArabic(text) {
    if (!text) return '';
    return text
        .replace(/[أإآ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/[\u064B-\u065F]/g, '')
        .trim();
}

/**
 * تنظيف واستخراج الرابط من نص الرسالة أو الريبلاي
 */
function extractAndCleanUrl(text) {
    if (!text) return null;
    const match = text.match(/(https?:\/\/[^\s]+)/i);
    if (!match) return null;
    let url = match[0].trim();
    url = url.replace(/[>\]\)\}\"\'\,\.\;]+$/, '');
    return url;
}

/**
 * فك payload روابط RapidCDN JWT لاستخراج الاسم والرابط الأصلي بدقة
 */
function decodeRapidCdnPayload(rawUrl) {
    const raw = String(rawUrl || '');
    if (!raw.includes('token=')) return null;
    try {
        const tokenPart = raw.split('token=')[1].split('&')[0];
        const seg = tokenPart.split('.')[1];
        if (!seg) return null;
        const jsonStr = Buffer.from(seg, 'base64url').toString('utf8');
        return JSON.parse(jsonStr);
    } catch (_) {
        try {
            const seg = raw.split('token=')[1].split('.')[1];
            return JSON.parse(Buffer.from(seg, 'base64').toString('utf8'));
        } catch (_) {
            return null;
        }
    }
}

function isLikelyVideoMediaUrl(u, explicitType = '') {
    if (explicitType === 'video') return true;
    if (explicitType === 'image') return false;
    const raw = String(u || '');
    const payload = decodeRapidCdnPayload(raw);
    if (payload) {
        const fname = String(payload.filename || '').toLowerCase();
        const inner = String(payload.url || '').toLowerCase();
        if (/\.(jpg|jpeg|png|webp)(\?|$)/i.test(fname) || /\/thumb\?/i.test(raw)) return false;
        if (/\.mp4(\?|$)/i.test(fname) || /\.mp4(\?|$)/i.test(inner)) return true;
        if (/\.(jpg|jpeg|png|webp)(\?|$)/i.test(inner)) return false;
    }
    if (/\.(jpg|jpeg|png|webp)(\?|$)/i.test(raw) || /\/thumb\?/i.test(raw)) return false;
    return /\.(mp4|mov|webm)(\?|$)/i.test(raw) || raw.includes('rapidcdn.app/v2');
}

/**
 * فك تشفير استجابة SnapSave واستخراج روابط التحميل
 */
function decodeSnapSavePayload(data) {
    try {
        function _0xe48c(d, e, f) {
            const g = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ+/'.split('');
            const h = g.slice(0, e);
            const i = g.slice(0, f);
            let j = d.split('').reverse().reduce((a, b, c) => {
                const idx = h.indexOf(b);
                return idx !== -1 ? a + idx * Math.pow(e, c) : a;
            }, 0);
            let k = '';
            while (j > 0) {
                k = i[j % f] + k;
                j = (j - (j % f)) / f;
            }
            return k || '0';
        }
        const m = String(data || '').match(/}\("([^"]+)",(\d+),"([^"]+)",(\d+),(\d+),(\d+)\)/);
        if (!m) return null;
        const [, h, , n, tStr, eStr] = m;
        const t = parseInt(tStr, 10);
        const e = parseInt(eStr, 10);
        let r = '';
        for (let i = 0; i < h.length; i++) {
            let s = '';
            while (i < h.length && h[i] !== n[e]) {
                s += h[i];
                i++;
            }
            for (let j = 0; j < n.length; j++) {
                s = s.replace(new RegExp(n[j], 'g'), j.toString());
            }
            r += String.fromCharCode(Number(_0xe48c(s, e, 10)) - t);
        }
        return decodeURIComponent(escape(r));
    } catch (_) {
        return null;
    }
}

async function fetchSnapSaveLinks(targetUrl) {
    try {
        const home = await axios.get('https://snapsave.app/', {
            timeout: 10000,
            headers: { 'User-Agent': BROWSER_UA }
        });
        const cookies = (home.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
        const actionMatch = String(home.data).match(/action="([^"]+action\.php[^"]*)"/)?.[1] || '/action.php?lang=en';
        const postUrl = actionMatch.startsWith('http') ? actionMatch : `https://snapsave.app${actionMatch}`;
        const form = new URLSearchParams({ url: targetUrl });
        const res = await axios.post(postUrl, form.toString(), {
            timeout: 12000,
            headers: {
                'User-Agent': BROWSER_UA,
                'Content-Type': 'application/x-www-form-urlencoded',
                'Origin': 'https://snapsave.app',
                'Referer': 'https://snapsave.app/',
                ...(cookies ? { Cookie: cookies } : {})
            }
        });
        const decoded = decodeSnapSavePayload(res.data);
        if (!decoded) return [];
        const htmlMatch = decoded.match(/innerHTML\s*=\s*"([\s\S]*?)";/);
        const cleanHtml = (htmlMatch ? htmlMatch[1] : decoded).replace(/\\"/g, '"').replace(/\\\//g, '/').replace(/\\n/g, '\n');
        return [...cleanHtml.matchAll(/href="(https?:\/\/[^"]+)"/g)]
            .map(x => x[1])
            .filter(u => !u.includes('snapsave.app'));
    } catch (_) {
        return [];
    }
}

/**
 * استدعاء Clipto API الشامل (يدعم تيك توك وإنستغرام وفيسبوك ويوتيوب)
 */
async function fetchViaClipto(targetUrl) {
    try {
        const res = await axios.post('https://www.clipto.com/api/youtube', { url: targetUrl }, {
            timeout: 10000,
            headers: {
                'User-Agent': BROWSER_UA,
                'Content-Type': 'application/json',
                'Origin': 'https://www.clipto.com',
                'Referer': 'https://www.clipto.com/'
            }
        });
        if (res.data?.success && Array.isArray(res.data.medias) && res.data.medias.length > 0) {
            return res.data;
        }
    } catch (e) {
        console.error('⚠️ [Downloader Clipto Error]:', e?.response?.status || e?.message || e);
    }
    return null;
}

/**
 * استخراج معرّف فيديو يوتيوب من أي صيغة رابط
 */
function extractYouTubeVideoId(rawUrl) {
    const s = String(rawUrl || '');
    const m = s.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
    return m ? m[1] : null;
}

/**
 * فك روابط التوجيه القصيرة (تيك توك / إنستا / فيسبوك share)
 */
async function resolveRedirectUrl(url) {
    try {
        const hopRes = await axios.get(url, {
            maxRedirects: 0,
            validateStatus: () => true,
            timeout: 8000,
            headers: { 'User-Agent': BROWSER_UA }
        });
        const loc = hopRes.headers?.location;
        if (loc && /^https?:\/\//i.test(loc) && !loc.includes('/login') && !loc.includes('/share/')) {
            return loc;
        }
    } catch (_) {}

    try {
        const res = await axios.get(url, {
            maxRedirects: 8,
            timeout: 10000,
            responseType: 'text',
            maxContentLength: 2 * 1024 * 1024,
            headers: {
                'User-Agent': BROWSER_UA,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            }
        });
        const finalUrl = res.request?.res?.responseUrl || url;
        if (!finalUrl.includes('/login') && !finalUrl.includes('/share/')) {
            return finalUrl;
        }
        const html = String(res.data || '');
        const canonical = html.match(/<link[^>]+rel="canonical"[^>]+href="([^"]+)"/i)?.[1] ||
                          html.match(/<meta[^>]+property="og:url"[^>]+content="([^"]+)"/i)?.[1];
        if (canonical && /^https?:\/\//i.test(canonical) && !canonical.includes('/login') && !canonical.includes('/share/')) {
            return canonical.replace(/&amp;/g, '&');
        }
        return finalUrl.includes('/login') ? url : finalUrl;
    } catch (_) {
        try {
            const f = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(10000) });
            if (f.url && !f.url.includes('/login')) return f.url;
        } catch (_) {}
        return url;
    }
}

/**
 * دمج فيديو + صوت من القرص بدون إعادة ترميز (-c copy) في أقل من ثانية وبدون ضغط على المعالج والرام
 */
function muxVideoAndAudioToMp4(videoPath, audioPath) {
    return new Promise((resolve) => {
        const ffBin = resolveFfmpegBinary();
        if (!videoPath || !audioPath || !ffBin) return resolve(null);
        const randId = Math.random().toString(36).substring(2, 8);
        const outPath = path.join(os.tmpdir(), `shadow_dl_${Date.now()}_${randId}.mp4`);
        let ff = null;
        let killTimer = null;
        const finish = (ok) => {
            if (killTimer) clearTimeout(killTimer);
            safeUnlink(videoPath);
            safeUnlink(audioPath);
            if (!ok) {
                safeUnlink(outPath);
                return resolve(null);
            }
            try {
                const st = fs.statSync(outPath);
                if (st.size > 16 * 1024 && st.size <= MAX_MEDIA_STREAM_BYTES) {
                    return resolve({ filePath: outPath, size: st.size });
                }
            } catch (_) {}
            safeUnlink(outPath);
            resolve(null);
        };
        try {
            ff = spawn(ffBin, [
                '-y',
                '-threads', '1',
                '-i', videoPath,
                '-i', audioPath,
                '-c', 'copy',
                '-movflags', '+faststart',
                outPath
            ]);
            killTimer = setTimeout(() => {
                try { ff?.kill('SIGKILL'); } catch (_) {}
            }, 35000);
            ff.on('close', (code) => finish(code === 0));
            ff.on('error', () => finish(false));
        } catch (_) {
            finish(false);
        }
    });
}

/**
 * تحميل أي رابط من قائمة روابط بديلة بالستريمنج للقرص بدون استهلاك الرام
 */
async function streamFirstValidCandidate(urls, ext = 'mp4', headers = {}, minBytes = 8 * 1024) {
    const unique = [...new Set((urls || []).filter(u => typeof u === 'string' && /^https?:\/\//i.test(u)))];
    for (const u of unique) {
        const res = await sharedStreamUrlToTempFile(u, ext, minBytes, MAX_MEDIA_STREAM_BYTES, headers);
        if (res && res.filePath && fs.existsSync(res.filePath)) {
            return res;
        }
    }
    return null;
}

/**
 * إرسال فيديو عبر ملف مؤقت على القرص أو إرساله كمستند عند تجاوز الحد، مع الحذف التلقائي بعد الإرسال
 */
async function sendVideoSafely(currentConn, from, result, caption, mek) {
    if (!result) return false;

    if (result.filePath && fs.existsSync(result.filePath)) {
        try {
            const sz = result.size || fs.statSync(result.filePath).size;
            if (sz > MAX_WHATSAPP_INLINE_BYTES) {
                await currentConn.sendMessage(from, {
                    document: { url: result.filePath },
                    mimetype: 'video/mp4',
                    fileName: `${(result.title || 'video').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)}.mp4`,
                    caption
                }, { quoted: mek });
            } else {
                await currentConn.sendMessage(from, {
                    video: { url: result.filePath },
                    caption
                }, { quoted: mek });
            }
            return true;
        } catch (e) {
            console.log('⚠️ [Send streamed video error]:', e?.message || e);
            return false;
        } finally {
            safeUnlink(result.filePath);
            try { if (typeof global.gc === 'function') global.gc(); } catch (_) {}
        }
    }

    const candidates = result.candidateUrls || (result.directUrl ? [result.directUrl] : []);
    const streamed = await streamFirstValidCandidate(candidates, 'mp4', result.fetchHeaders || {});
    if (streamed) {
        return await sendVideoSafely(currentConn, from, { ...result, ...streamed }, caption, mek);
    }

    return false;
}

/**
 * إرسال مقطع صوتي عبر ملف مؤقت على القرص بصيغة ملف صوتي وليس فويس، مع الحذف التلقائي
 */
async function sendAudioSafely(currentConn, from, result, mek) {
    if (!result) return false;

    if (result.filePath && fs.existsSync(result.filePath)) {
        try {
            const mime = result.mimetype || 'audio/mpeg';
            const ext = result.ext || (mime === 'audio/mp4' ? 'm4a' : 'mp3');
            const sz = result.size || fs.statSync(result.filePath).size;
            const durationOpt = result.durationSec > 0 ? { seconds: result.durationSec } : {};
            const fileName = `${(result.title || 'audio').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)}.${ext}`;
            if (sz > MAX_WHATSAPP_INLINE_BYTES) {
                await currentConn.sendMessage(from, {
                    document: { url: result.filePath },
                    mimetype: mime,
                    fileName
                }, { quoted: mek });
            } else {
                await currentConn.sendMessage(from, {
                    audio: { url: result.filePath },
                    mimetype: mime,
                    ptt: false,
                    ...durationOpt,
                    fileName
                }, { quoted: mek });
            }
            return true;
        } catch (e) {
            console.log('⚠️ [Send streamed audio error]:', e?.message || e);
            return false;
        } finally {
            safeUnlink(result.filePath);
            try { if (typeof global.gc === 'function') global.gc(); } catch (_) {}
        }
    }

    const candidates = result.candidateUrls || (result.directUrl ? [result.directUrl] : []);
    const targetExt = result.ext || (result.mimetype === 'audio/mp4' ? 'm4a' : 'mp3');
    const streamed = await streamFirstValidCandidate(candidates, targetExt, result.fetchHeaders || {});
    if (streamed) {
        return await sendAudioSafely(currentConn, from, { ...result, ...streamed, mimetype: result.mimetype || (targetExt === 'm4a' ? 'audio/mp4' : 'audio/mpeg'), ext: targetExt }, mek);
    }

    return false;
}

async function waitTikWmRateLimit() {
    const elapsed = Date.now() - _lastTikWmRequestAt;
    if (elapsed < 1150) {
        await delay(1150 - elapsed);
    }
    _lastTikWmRequestAt = Date.now();
}

/**
 * 1. 🎵 تحميل تيك توك بدون علامة مائية (فيديو MP4 أو صوت MP3 أو صور)
 */
let _tikWmBlockedUntil = 0;

async function downloadTikTok(url, format = 'video') {
    const wantAudio = (format === 'audio');
    const cleanTtUrl = String(url || '').trim();

    // المحاولة 1: TikWM بمهلة سريعة (5 ثواني) وتوقف مؤقت 10 دقائق إذا رجع 403/timeout
    if (Date.now() >= _tikWmBlockedUntil) {
        try {
            await waitTikWmRateLimit();
            const res = await axios.get(`https://www.tikwm.com/api/?url=${encodeURIComponent(cleanTtUrl)}&hd=1`, {
                headers: {
                    'User-Agent': BROWSER_UA,
                    'Accept': 'application/json, text/javascript, */*; q=0.01',
                    'Referer': 'https://www.tikwm.com/',
                    'Origin': 'https://www.tikwm.com'
                },
                timeout: 5000
            });

            const data = res.data;
            if (data && data.code === 0 && data.data) {
                const title = data.data.title || 'تيك توك';
                const musicUrl = data.data.music || data.data.music_info?.play;
                const videoUrls = [data.data.play, data.data.hdplay, data.data.wmplay].filter(Boolean);
                const images = data.data.images;

                if (wantAudio && musicUrl) {
                    return { type: 'audio', directUrl: musicUrl, mimetype: 'audio/mpeg', ext: 'mp3', title, fetchHeaders: { Referer: 'https://www.tikwm.com/' } };
                }
                if (videoUrls.length > 0) {
                    return { type: 'video', candidateUrls: videoUrls, directUrl: videoUrls[0], title, musicUrl, fetchHeaders: { Referer: 'https://www.tikwm.com/' } };
                }
                if (images && Array.isArray(images) && images.length > 0) {
                    return { type: 'images', list: images, title };
                }
            }
        } catch (e) {
            const msg = String(e?.message || e);
            if (e?.response?.status === 403 || msg.includes('403') || msg.includes('timeout')) {
                _tikWmBlockedUntil = Date.now() + (10 * 60 * 1000);
            }
            console.error('⚠️ [TikTok TikWM Error]:', msg);
        }
    }

    // المحاولة 2: TikVideo.app (يعيد MP4 بدون علامة مائية + MP3 مباشر + يدعم vt.tiktok.com)
    try {
        const tv = await axios.post('https://tikvideo.app/api/ajaxSearch', new URLSearchParams({ q: cleanTtUrl, lang: 'en' }).toString(), {
            headers: {
                'User-Agent': BROWSER_UA,
                'Content-Type': 'application/x-www-form-urlencoded',
                'Referer': 'https://tikvideo.app/'
            },
            timeout: 9000
        });
        const rawHtml = String(tv.data?.data || '');
        const rawLinks = [...rawHtml.matchAll(/href="(https?:\/\/[^"]+)"/g)].map(m => m[1].replace(/&amp;/g, '&'));
        if (rawLinks.length > 0) {
            const mp3Links = [];
            const directCdnMp4s = [];
            const proxyMp4s = [];
            for (const link of rawLinks) {
                const payload = decodeRapidCdnPayload(link);
                const fname = String(payload?.filename || '').toLowerCase();
                if (fname.endsWith('.mp3') || link.includes('audio_mpeg')) {
                    mp3Links.push(link);
                } else if (link.includes('tiktokcdn')) {
                    directCdnMp4s.push(link);
                } else {
                    proxyMp4s.push(link);
                }
            }
            const mp4Links = [...directCdnMp4s, ...proxyMp4s];
            if (wantAudio && mp3Links.length > 0) {
                return { type: 'audio', candidateUrls: mp3Links, directUrl: mp3Links[0], mimetype: 'audio/mpeg', ext: 'mp3', title: 'تيك توك' };
            }
            if (mp4Links.length > 0) {
                return { type: 'video', candidateUrls: mp4Links, directUrl: mp4Links[0], title: 'تيك توك' };
            }
        }
    } catch (e) {
        console.error('⚠️ [TikTok TikVideo Error]:', e.message);
    }

    // المحاولة 3: TikMate API (مستقل عن TikWM ولا يتأثر بحد الطلب الواحد)
    try {
        const form = new URLSearchParams({ url: cleanTtUrl });
        const tm = await axios.post('https://api.tikmate.app/api/lookup', form.toString(), {
            headers: {
                'User-Agent': BROWSER_UA,
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            timeout: 10000
        });
        if (tm.data?.token && tm.data?.id) {
            const sdUrl = `https://tikmate.app/download/${tm.data.token}/${tm.data.id}.mp4`;
            const hdUrl = tm.data.hd_token ? `https://tikmate.app/download/${tm.data.hd_token}/${tm.data.id}.mp4?hd=1` : null;
            const candidates = [sdUrl, hdUrl].filter(Boolean);
            return { type: 'video', candidateUrls: candidates, directUrl: candidates[0], title: tm.data.desc || 'تيك توك' };
        }
    } catch (e) {
        console.error('⚠️ [TikTok TikMate Error]:', e.message);
    }

    // المحاولة 4: Clipto (يعيد No-Watermark و HD و MP3 مباشر)
    const clipto = await fetchViaClipto(cleanTtUrl);
    if (clipto) {
        const title = clipto.title || 'تيك توك';
        const medias = clipto.medias || [];
        if (wantAudio) {
            const audioItem = medias.find(m => m.type === 'audio' && m.url);
            if (audioItem?.url) {
                const ext = (audioItem.ext || audioItem.extension) === 'm4a' ? 'm4a' : 'mp3';
                return { type: 'audio', directUrl: audioItem.url, mimetype: ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg', ext, title };
            }
        }
        const videos = medias
            .filter(m => m.type === 'video' && m.url)
            .sort((a, b) => (a.quality === 'no_watermark' ? -1 : b.quality === 'no_watermark' ? 1 : 0))
            .map(m => m.url);
        if (videos.length > 0) {
            return { type: 'video', candidateUrls: videos, directUrl: videos[0], title };
        }
    }

    return null;
}

/**
 * 2. 📸 تحميل إنستغرام (ريلز / بوستات / صور / صوت)
 */
async function downloadInstagram(url, format = 'video') {
    const cleanUrl = /(?:instagr\.am|instagram\.com\/share\/)/i.test(url) ? await resolveRedirectUrl(url) : url;
    const wantAudio = (format === 'audio');

    // عند طلب صوت إنستغرام: نجرب Clipto أولاً لأنه يوفر M4A مباشر بدون ffmpeg
    if (wantAudio) {
        const cliptoAudio = await fetchViaClipto(cleanUrl);
        const audioItem = cliptoAudio?.medias?.find(m => m.type === 'audio' && m.url);
        if (audioItem?.url) {
            return {
                type: 'audio',
                directUrl: audioItem.url,
                mimetype: 'audio/mp4',
                ext: audioItem.ext || 'm4a',
                title: cliptoAudio.title || 'صوت إنستغرام'
            };
        }
    }

    // المحاولة 1: btch-downloader igdl (مع إزالة التكرار وفحص نوع الملف الحقيقي)
    try {
        const igRes = await Promise.race([
            igdl(cleanUrl),
            new Promise((_, rej) => setTimeout(() => rej(new Error('igdl timeout')), 10000))
        ]);
        const items = Array.isArray(igRes?.result) ? igRes.result : (Array.isArray(igRes?.data) ? igRes.data : []);
        if (igRes?.status && items.length > 0) {
            const seen = new Set();
            const validItems = [];
            for (const it of items) {
                const u = typeof it === 'string' ? it : (it?.url || it?.downloadUrl || '');
                if (!/^https?:\/\//i.test(u)) continue;
                const payload = decodeRapidCdnPayload(u);
                const dedupKey = payload?.url || u;
                if (seen.has(dedupKey)) continue;
                seen.add(dedupKey);
                validItems.push({ url: u, isVideo: isLikelyVideoMediaUrl(u, it?.type) });
            }

            if (validItems.length > 0) {
                const videoItems = validItems.filter(x => x.isVideo);
                if (videoItems.length > 0) {
                    const urls = videoItems.map(x => x.url);
                    return { type: 'video', candidateUrls: urls, directUrl: urls[0], title: 'ميديا إنستغرام' };
                }
                if (validItems.length > 1) {
                    return { type: 'images', list: validItems.map(x => x.url), title: 'صور إنستغرام' };
                }
                return { type: 'image', directUrl: validItems[0].url, title: 'صورة إنستغرام' };
            }
        }
    } catch (e) {
        console.error('⚠️ [Instagram btch Error]:', e.message);
    }

    // المحاولة 2: SnapSave المباشر لإنستغرام (مع فرز الفيديوهات عن الصور المصغرة بدقة)
    try {
        const links = await fetchSnapSaveLinks(cleanUrl);
        if (links.length > 0) {
            const videoLinks = links.filter(l => isLikelyVideoMediaUrl(l));
            if (videoLinks.length > 0) {
                return { type: 'video', candidateUrls: videoLinks, directUrl: videoLinks[0], title: 'ميديا إنستغرام' };
            }
            const imgLinks = links.filter(l => !/\/thumb\?/i.test(l));
            if (imgLinks.length > 1) {
                return { type: 'images', list: imgLinks, title: 'صور إنستغرام' };
            }
            return { type: 'image', directUrl: imgLinks[0] || links[0], title: 'صورة إنستغرام' };
        }
    } catch (e) {
        console.error('⚠️ [Instagram SnapSave Error]:', e.message);
    }

    // المحاولة 3: Clipto كبديل ثالث لإنستغرام (ريلز / فيديو)
    const clipto = await fetchViaClipto(cleanUrl);
    if (clipto) {
        const videos = (clipto.medias || []).filter(m => m.type === 'video' && m.url).map(m => m.url);
        if (videos.length > 0) {
            return { type: 'video', candidateUrls: videos, directUrl: videos[0], title: clipto.title || 'ميديا إنستغرام' };
        }
        const images = (clipto.medias || []).filter(m => m.type === 'image' && m.url).map(m => m.url);
        if (images.length > 1) return { type: 'images', list: images, title: clipto.title || 'صور إنستغرام' };
        if (images.length === 1) return { type: 'image', directUrl: images[0], title: clipto.title || 'صورة إنستغرام' };
    }

    return null;
}

/**
 * 3. 📽️ تحميل فيسبوك عالي الجودة (الروابط العادية والريلز وروابط المشاركة)
 */
async function downloadFacebook(url, format = 'video') {
    const cleanUrl = /(?:fb\.watch|fb\.com|fb\.me|\/share\/)/i.test(url) ? await resolveRedirectUrl(url) : url;
    const wantAudio = (format === 'audio');

    // عند طلب صوت فيسبوك: نجرب Clipto أولاً لأنه يوفر MP3 مباشر بدون ffmpeg
    if (wantAudio) {
        const cliptoAudio = await fetchViaClipto(cleanUrl);
        const audioItem = cliptoAudio?.medias?.find(m => m.type === 'audio' && m.url);
        if (audioItem?.url) {
            return {
                type: 'audio',
                directUrl: audioItem.url,
                mimetype: audioItem.ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg',
                ext: audioItem.ext || 'mp3',
                title: cliptoAudio.title || 'صوت فيسبوك'
            };
        }
    }

    // المحاولة 1: btch-downloader fbdown (أسرع مصدر مستقر مع بديل SD/HD)
    try {
        const fb = await Promise.race([
            fbdown(cleanUrl),
            new Promise((_, rej) => setTimeout(() => rej(new Error('fbdown timeout')), 10000))
        ]);
        if (fb?.status) {
            const candidates = [fb.Normal_video, fb.HD, fb.sd, fb.hd].filter(v => v && /^https?:\/\//i.test(v));
            if (candidates.length > 0) {
                return { type: 'video', candidateUrls: candidates, directUrl: candidates[0], title: fb.title || 'فيديو فيسبوك' };
            }
        }
    } catch (e) {
        console.error('⚠️ [Facebook btch Error]:', e.message);
    }

    // المحاولة 2: SnapSave المباشر لفيسبوك
    try {
        const links = await fetchSnapSaveLinks(cleanUrl);
        const vidLinks = links.filter(u => isLikelyVideoMediaUrl(u) || !/\.(jpg|png|webp)(\?|$)/i.test(u));
        if (vidLinks.length > 0) {
            return { type: 'video', candidateUrls: vidLinks, directUrl: vidLinks[0], title: 'فيديو فيسبوك' };
        }
    } catch (e) {
        console.error('⚠️ [Facebook SnapSave Error]:', e.message);
    }

    // المحاولة 3: Clipto لفيسبوك (SD + HD)
    const clipto = await fetchViaClipto(cleanUrl);
    if (clipto) {
        const videos = (clipto.medias || [])
            .filter(m => m.type === 'video' && m.url)
            .sort((a, b) => (a.quality === 'SD' ? -1 : b.quality === 'SD' ? 1 : 0))
            .map(m => m.url);
        if (videos.length > 0) {
            return { type: 'video', candidateUrls: videos, directUrl: videos[0], title: clipto.title || 'فيديو فيسبوك' };
        }
    }

    // المحاولة 4: استخراج مباشر من HTML فيسبوك بمهلة قصيرة (6 ثواني)
    try {
        const fbRes = await axios.get(cleanUrl, {
            timeout: 6000,
            headers: {
                'User-Agent': BROWSER_UA,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9',
                'Sec-Fetch-Site': 'none',
                'Sec-Fetch-Mode': 'navigate'
            }
        });
        const html = String(fbRes.data || '');
        const cleanEscaped = (raw) => raw
            .replace(/\\u0025/g, '%')
            .replace(/\\u0026/g, '&')
            .replace(/\\\//g, '/')
            .replace(/\\/g, '');
        const sdMatch = html.match(/"browser_native_sd_url":"([^"]+)"/) || html.match(/"playable_url":"([^"]+)"/);
        const hdMatch = html.match(/"browser_native_hd_url":"([^"]+)"/) || html.match(/"playable_url_quality_hd":"([^"]+)"/);
        const candidates = [sdMatch?.[1], hdMatch?.[1]].filter(Boolean).map(cleanEscaped);
        if (candidates.length > 0) {
            return { type: 'video', candidateUrls: candidates, directUrl: candidates[0], title: 'فيديو فيسبوك' };
        }
    } catch (e) {
        console.error('⚠️ [Facebook Direct HTML Error]:', e.message);
    }

    return null;
}

async function fetchYouTubeTitleQuick(canonicalUrl) {
    try {
        const res = await axios.get(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`, {
            timeout: 4000,
            headers: { 'User-Agent': BROWSER_UA }
        });
        if (res.data?.title) return res.data.title;
    } catch (_) {}
    return '';
}

async function fetchYouTubeViaLoaderTo(canonicalUrl, format = '360') {
    try {
        const initRes = await axios.get(`https://loader.to/ajax/download.php?format=${encodeURIComponent(format)}&url=${encodeURIComponent(canonicalUrl)}`, {
            timeout: 9000,
            headers: { 'User-Agent': BROWSER_UA, Referer: 'https://loader.to/' }
        });
        const progressUrl = initRes.data?.progress_url;
        const title = initRes.data?.title || (format === 'mp3' ? 'صوت يوتيوب' : 'فيديو يوتيوب');
        if (!progressUrl) return null;

        for (let i = 0; i < 10; i++) {
            await delay(1500);
            const pRes = await axios.get(progressUrl, { timeout: 6000, headers: { 'User-Agent': BROWSER_UA } });
            if (pRes.data?.download_url) {
                const ext = format === 'mp3' ? 'mp3' : 'mp4';
                const streamed = await sharedStreamUrlToTempFile(pRes.data.download_url, ext, 16 * 1024, MAX_MEDIA_STREAM_BYTES, {});
                if (streamed?.filePath) {
                    return { ...streamed, title };
                }
                return null;
            }
            if (Number(pRes.data?.success) === 1 && !pRes.data?.download_url) break;
        }
    } catch (e) {
        console.error(`⚠️ [YouTube loader.to (${format}) Error]:`, e?.message || e);
    }
    return null;
}

/**
 * 4. 🎬 تحميل يوتيوب (صوت وفيديو مقاوم لحظر الاستضافة مع دعم العمل بدون ffmpeg)
 */
async function downloadYouTube(url, preferAudio = false) {
    const videoId = extractYouTubeVideoId(url);
    const canonicalUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : url;
    const ffmpegBin = resolveFfmpegBinary();

    if (preferAudio) {
        const ytTitle = await fetchYouTubeTitleQuick(canonicalUrl);
        // 1. المحرك السريع الموحد (VisionOS ~70MB ثم SoundCloud AAC/MP3 ثم بدائل أخرى)
        try {
            const audioRes = await fetchFullSongMp3File(canonicalUrl, ytTitle, videoId, 0, ytTitle);
            if (audioRes && audioRes.filePath && fs.existsSync(audioRes.filePath)) {
                return { type: 'audio', ...audioRes, title: ytTitle || 'صوت يوتيوب' };
            }
        } catch (e) {
            console.error('⚠️ [YouTube Audio Shared Engine Error]:', e?.message || e);
        }

        // 2. بديل Clipto للصوت بنطاق Range (يعمل مباشرة مع googlevideo.com بدون ffmpeg)
        const clipto = await fetchViaClipto(canonicalUrl);
        const cAudio = clipto?.medias?.filter(m => m.type === 'audio' && (m.ext || m.extension) === 'm4a' && m.url) || [];
        for (const aud of cAudio) {
            const len = Number(aud.contentLength || 0);
            const headers = len > 0 ? { Range: `bytes=0-${len - 1}` } : { Range: 'bytes=0-' };
            const streamed = await sharedStreamUrlToTempFile(aud.url, 'm4a', 16 * 1024, MAX_MEDIA_STREAM_BYTES, headers);
            if (streamed?.filePath) {
                return { type: 'audio', ...streamed, mimetype: 'audio/mp4', ext: 'm4a', title: clipto.title || ytTitle || 'صوت يوتيوب' };
            }
        }

        // 3. بديل Loader.to MP3 المباشر
        const loaderMp3 = await fetchYouTubeViaLoaderTo(canonicalUrl, 'mp3');
        if (loaderMp3?.filePath) {
            return { type: 'audio', ...loaderMp3, mimetype: 'audio/mpeg', ext: 'mp3' };
        }
        return null;
    }

    // فيديو MP4 من يوتيوب (يدعم watch / shorts / youtu.be)
    // المحاولة 1: VisionOS + دمج ffmpeg (-c copy بدون إعادة ترميز) إذا توفر ffmpeg ولم يكن محظوراً
    const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    if (ffmpegBin && rssMb < 185 && !isVisionOsBlocked()) {
        try {
            const ytdl = await getSongYtdlClient();
            const info = await ytdl.getInfo(canonicalUrl);
            const title = info.videoDetails?.title || 'فيديو يوتيوب';
            const videoFormats = (info.formats || []).filter(f => f.hasVideo && !f.hasAudio && f.container === 'mp4');
            const vFmt = videoFormats.find(f => f.qualityLabel === '480p' && (!f.contentLength || Number(f.contentLength) < 38 * 1024 * 1024))
                      || videoFormats.find(f => f.qualityLabel === '360p')
                      || videoFormats.find(f => f.qualityLabel === '720p' && Number(f.contentLength || 0) < 35 * 1024 * 1024)
                      || videoFormats[videoFormats.length - 1];
            const aFmt = (info.formats || []).find(f => !f.hasVideo && f.hasAudio && f.container === 'mp4');

            if (vFmt && aFmt) {
                const vCtrl = new AbortController();
                const aCtrl = new AbortController();
                const [vFile, aFile] = await Promise.all([
                    pipeReadableToTempFile(ytdl.download(info, { format: vFmt, signal: vCtrl.signal }), { ext: 'mp4', minBytes: 16 * 1024, maxBytes: 38 * 1024 * 1024, abortCtrl: vCtrl }),
                    pipeReadableToTempFile(ytdl.download(info, { format: aFmt, signal: aCtrl.signal }), { ext: 'm4a', minBytes: 8 * 1024, maxBytes: 15 * 1024 * 1024, abortCtrl: aCtrl })
                ]);
                if (vFile?.filePath && aFile?.filePath) {
                    const muxed = await muxVideoAndAudioToMp4(vFile.filePath, aFile.filePath);
                    if (muxed?.filePath) {
                        return { type: 'video', filePath: muxed.filePath, size: muxed.size, title };
                    }
                } else {
                    safeUnlink(vFile?.filePath);
                    safeUnlink(aFile?.filePath);
                }
            }
        } catch (e) {
            const msg = String(e?.message || e);
            const code = String(e?.code || '');
            if (code === 'BOT_CHECK' || code === 'RATE_LIMITED' || msg.includes('Sign in') || msg.includes('403') || msg.includes('bot')) {
                markVisionOsBlocked();
            }
            console.error('⚠️ [YouTube VisionOS Video Error]:', msg);
        }
    }

    // المحاولة 2: Clipto YT (يرسل MP4 مدمج أو يدمج 360p/480p + m4a عبر Range إذا توفر ffmpeg)
    const clipto = await fetchViaClipto(canonicalUrl);
    if (clipto?.medias?.length) {
        const title = clipto.title || 'فيديو يوتيوب';
        const muxed = clipto.medias.find(m => m.itag === 18 || m.itag === 22 || ((m.mimeType || '').includes('video/mp4') && (m.mimeType || '').includes('mp4a')));
        if (muxed?.url) {
            const len = Number(muxed.contentLength || 0);
            const streamedMuxed = await sharedStreamUrlToTempFile(muxed.url, 'mp4', 16 * 1024, MAX_MEDIA_STREAM_BYTES, len > 0 ? { Range: `bytes=0-${len - 1}` } : { Range: 'bytes=0-' });
            if (streamedMuxed?.filePath) return { type: 'video', ...streamedMuxed, title };
        }
        if (ffmpegBin && rssMb < 185) {
            // أولوية لصيغ H.264 القياسية (itag 134/135/136) لضمان التشغيل على كل الهواتف في واتساب
            const vidItem = clipto.medias.find(m => m.itag === 134 && m.url)
                         || clipto.medias.find(m => m.itag === 135 && m.url)
                         || clipto.medias.find(m => m.itag === 136 && m.url && Number(m.contentLength || 0) < 35 * 1024 * 1024)
                         || clipto.medias.find(m => m.type === 'video' && (m.ext || m.extension) === 'mp4' && (m.quality === '360p' || m.quality === '480p'))
                         || clipto.medias.find(m => m.type === 'video' && (m.ext || m.extension) === 'mp4');
            const audItem = clipto.medias.find(m => m.itag === 139 && m.url)
                         || clipto.medias.find(m => m.type === 'audio' && (m.ext || m.extension) === 'm4a');
            if (vidItem?.url && audItem?.url) {
                const vLen = Number(vidItem.contentLength || 0);
                const aLen = Number(audItem.contentLength || 0);
                const [vFile, aFile] = await Promise.all([
                    sharedStreamUrlToTempFile(vidItem.url, 'mp4', 16 * 1024, 38 * 1024 * 1024, vLen > 0 ? { Range: `bytes=0-${vLen - 1}` } : { Range: 'bytes=0-' }),
                    sharedStreamUrlToTempFile(audItem.url, 'm4a', 8 * 1024, 15 * 1024 * 1024, aLen > 0 ? { Range: `bytes=0-${aLen - 1}` } : { Range: 'bytes=0-' })
                ]);
                if (vFile?.filePath && aFile?.filePath) {
                    const muxedFile = await muxVideoAndAudioToMp4(vFile.filePath, aFile.filePath);
                    if (muxedFile?.filePath) return { type: 'video', filePath: muxedFile.filePath, size: muxedFile.size, title };
                } else {
                    safeUnlink(vFile?.filePath);
                    safeUnlink(aFile?.filePath);
                }
            }
        }
    }

    // المحاولة 3: Loader.to MP4 360p (ملف جاهز بالصوت ولا يحتاج ffmpeg)
    const loaderMp4 = await fetchYouTubeViaLoaderTo(canonicalUrl, '360');
    if (loaderMp4?.filePath) {
        return { type: 'video', ...loaderMp4 };
    }

    // المحاولة 4: ytdl-lite ytmp4 بفشل سريع عند 403
    for (const q of ['360', '720']) {
        try {
            const res = await ytmp4(canonicalUrl, q, { timeout: 10000, maxWaitMs: 25000, retries: 0 });
            if (res && res.status && res.url) {
                const streamed = await sharedStreamUrlToTempFile(res.url, 'mp4', 32 * 1024, MAX_MEDIA_STREAM_BYTES, { Referer: 'https://y2down.cc/' });
                if (streamed?.filePath) {
                    return { type: 'video', filePath: streamed.filePath, size: streamed.size, title: res.title || 'فيديو يوتيوب' };
                }
            }
        } catch (e) {
            console.error(`⚠️ [YouTube ytmp4 ${q} Error]:`, e.message);
            if (String(e?.message || '').includes('403')) break;
        }
    }

    // المحاولة 5: btch-downloader youtube mp4
    try {
        const bt = await Promise.race([
            btchYoutube(canonicalUrl),
            new Promise((_, rej) => setTimeout(() => rej(new Error('btch timeout')), 8000))
        ]);
        if (bt?.status && bt.mp4) {
            return { type: 'video', directUrl: bt.mp4, title: bt.title || 'فيديو يوتيوب' };
        }
    } catch (_) {}

    return null;
}

/**
 * تسليم الميديا المحملة للمستخدم بأمان عبر القرص (فيديو أو صوت أو صور)
 */
async function deliverDownloadedMedia(mek, currentConn, from, quotedMek, platformTitle, result, chosenFormat) {
    if (!result) return false;

    if (chosenFormat === 'audio') {
        if (result.type === 'audio') {
            return await sendAudioSafely(currentConn, from, result, quotedMek || mek);
        }
        if (result.type === 'video') {
            let vidFile = result.filePath && fs.existsSync(result.filePath)
                ? { filePath: result.filePath, size: result.size || fs.statSync(result.filePath).size }
                : await streamFirstValidCandidate(result.candidateUrls || (result.directUrl ? [result.directUrl] : []), 'mp4', result.fetchHeaders || {});
            if (!vidFile?.filePath) return false;

            const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
            if (resolveFfmpegBinary() && rssMb < 185) {
                const mp3Res = await convertMp4FileToMp3File(vidFile.filePath);
                if (mp3Res?.filePath) {
                    return await sendAudioSafely(currentConn, from, { ...mp3Res, mimetype: 'audio/mpeg', ext: 'mp3', title: result.title }, quotedMek || mek);
                }
            }
            return await sendAudioSafely(currentConn, from, { filePath: vidFile.filePath, size: vidFile.size, mimetype: 'audio/mp4', ext: 'm4a', title: result.title }, quotedMek || mek);
        }
        return false;
    }

    const caption = `🎬 *تم تحميل ${platformTitle} بنجاح!* ✨\n\n📌 *العنوان:* ${result.title || platformTitle}\n\n🤖 *Shadow Bot*`;
    if (result.type === 'video') {
        return await sendVideoSafely(currentConn, from, result, caption, quotedMek || mek);
    }
    if (result.type === 'images' && Array.isArray(result.list)) {
        let sentCount = 0;
        for (const itemUrl of result.list.slice(0, 6)) {
            if (isLikelyVideoMediaUrl(itemUrl)) {
                const ok = await sendVideoSafely(currentConn, from, { directUrl: itemUrl }, caption, quotedMek || mek);
                if (ok) sentCount++;
            } else {
                const imgFile = await sharedStreamUrlToTempFile(itemUrl, 'jpg', 2048, MAX_MEDIA_STREAM_BYTES, result.fetchHeaders || {});
                if (imgFile?.filePath) {
                    try {
                        await currentConn.sendMessage(from, { image: { url: imgFile.filePath }, caption }, { quoted: quotedMek || mek });
                        sentCount++;
                    } catch (_) {
                    } finally {
                        safeUnlink(imgFile.filePath);
                    }
                }
            }
        }
        return sentCount > 0;
    }
    if (result.type === 'image') {
        const imgFile = await sharedStreamUrlToTempFile(result.directUrl, 'jpg', 2048, MAX_MEDIA_STREAM_BYTES, result.fetchHeaders || {});
        if (imgFile?.filePath) {
            try {
                await currentConn.sendMessage(from, { image: { url: imgFile.filePath }, caption }, { quoted: quotedMek || mek });
                return true;
            } catch (_) {
            } finally {
                safeUnlink(imgFile.filePath);
            }
        }
    }
    return false;
}

/**
 * تنفيذ عملية التحميل الفعلية للميديا وإرسالها للمستخدم بحسب الصيغة المختارة
 */
async function executeDownloadProcess(mek, currentConn, targetUrl, chosenFormat, quotedMek) {
    cleanupStaleDownloadTempFiles();
    const from = mek.key?.remoteJid || mek.chat;
    const formatName = (chosenFormat === 'audio') ? 'صوت MP3 🎵' : 'فيديو MP4 🎬';

    await delay(400);
    await currentConn.sendMessage(from, { react: { text: '⏳', key: mek.key } }).catch(() => {});
    await currentConn.sendMessage(from, {
        text: `⏳ *جاري جلب ومعالجة الميديا بصيغة (${formatName})، ثواني يا غالي...*`
    }, { quoted: quotedMek || mek }).catch(() => {});

    try {
        const lowerUrl = targetUrl.toLowerCase();

        const platformHandlers = [
            {
                match: () => lowerUrl.includes('tiktok.com') || lowerUrl.includes('douyin.com'),
                label: 'فيديو تيك توك',
                run: () => downloadTikTok(targetUrl, chosenFormat)
            },
            {
                match: () => lowerUrl.includes('youtube.com') || lowerUrl.includes('youtu.be'),
                label: 'فيديو يوتيوب',
                run: () => downloadYouTube(targetUrl, chosenFormat === 'audio')
            },
            {
                match: () => lowerUrl.includes('instagram.com') || lowerUrl.includes('instagr.am'),
                label: 'ميديا إنستغرام',
                run: () => downloadInstagram(targetUrl, chosenFormat)
            },
            {
                match: () => lowerUrl.includes('facebook.com') || lowerUrl.includes('fb.watch') || lowerUrl.includes('fb.com') || lowerUrl.includes('fb.me'),
                label: 'فيديو فيسبوك',
                run: () => downloadFacebook(targetUrl, chosenFormat)
            }
        ];

        for (const handler of platformHandlers) {
            if (!handler.match()) continue;
            const res = await handler.run();
            if (res) {
                const ok = await deliverDownloadedMedia(mek, currentConn, from, quotedMek, handler.label, res, chosenFormat);
                if (ok) {
                    await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                    return true;
                }
            }
        }

        // 5. روابط الميديا المباشرة (.mp4 / .mp3 / .jpg / etc.)
        const cleanPathUrl = lowerUrl.split('?')[0];
        const isDirectExt = /\.(mp4|mkv|webm|mp3|m4a|wav|jpg|jpeg|png|webp)$/i.test(cleanPathUrl);
        if (isDirectExt) {
            const extMatch = cleanPathUrl.match(/\.([a-z0-9]+)$/i)?.[1] || 'mp4';
            const directFile = await sharedStreamUrlToTempFile(targetUrl, extMatch, 2048, MAX_MEDIA_STREAM_BYTES, {});
            if (directFile?.filePath) {
                try {
                    if (chosenFormat === 'audio') {
                        const isAudio = ['mp3', 'm4a', 'wav'].includes(extMatch);
                        if (isAudio) {
                            const ok = await sendAudioSafely(currentConn, from, { ...directFile, mimetype: extMatch === 'm4a' ? 'audio/mp4' : 'audio/mpeg', ext: extMatch }, quotedMek || mek);
                            if (ok) {
                                await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                                return true;
                            }
                        } else {
                            const ok = await deliverDownloadedMedia(mek, currentConn, from, quotedMek, 'الميديا', { type: 'video', ...directFile }, 'audio');
                            if (ok) {
                                await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                                return true;
                            }
                        }
                    } else {
                        const isVideo = ['mp4', 'mkv', 'webm'].includes(extMatch);
                        if (isVideo) {
                            const ok = await sendVideoSafely(currentConn, from, { ...directFile, title: 'فيديو مباشر' }, `🎬 *تم تحميل الفيديو بنجاح!* ✨\n\n🤖 *Shadow Bot*`, quotedMek || mek);
                            if (ok) {
                                await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                                return true;
                            }
                        } else {
                            await currentConn.sendMessage(from, {
                                image: { url: directFile.filePath },
                                caption: `🖼️ *تم تحميل الصورة بنجاح!* ✨\n\n🤖 *Shadow Bot*`
                            }, { quoted: quotedMek || mek });
                            await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                            return true;
                        }
                    }
                } finally {
                    safeUnlink(directFile.filePath);
                }
            }
        }

        await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
        await currentConn.sendMessage(from, {
            text: `❌ *تعذر تحميل الميديا من هذا الرابط حالياً!*\n\n💡 *تأكد من الآتي:*\n1️⃣ أن المنشور أو الحساب عام (Public) وليس خاصاً (Private).\n2️⃣ أن الرابط يعمل ومفتوح للجميع.\n3️⃣ المنصات المدعومة حالياً: *تيك توك*، *يوتيوب*، *إنستغرام*، *فيسبوك*، وروابط الميديا المباشرة.`
        }, { quoted: quotedMek || mek });

    } catch (err) {
        console.error('⚠️ [Downloader General Error]:', err.message);
        await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
        await currentConn.sendMessage(from, { text: '❌ حدث خطأ أثناء محاولة تنزيل الرابط، يرجى التأكد من الرابط والمحاولة مجدداً.' }, { quoted: quotedMek || mek });
    }

    return true;
}

/**
 * فحص الرد لاختيار صيغة التحويل أثناء الجلسة التفاعلية النشطة
 */
export async function checkConvertSession(mek, currentConn, rawBody, cleanSender, from) {
    if (!cleanSender || !convertSessions.has(cleanSender)) return false;

    const session = convertSessions.get(cleanSender);
    if (!session || session.chat !== from) return false;

    const text = (rawBody || '').trim().toLowerCase();
    const norm = normalizeArabic(text);

    if (['الغاء', 'إلغاء', 'cancel', 'خروج', 'stop', 'لا'].includes(norm)) {
        clearConvertSession(cleanSender);
        await currentConn.sendMessage(from, { text: '❌ تم إلغاء عملية التحويل بنجاح.' }, { quoted: mek });
        return true;
    }

    // في حالة انتظار رابط بعد كتابة (تحويل) بدون رابط: نلتقط الرابط تلقائياً لو المستخدم بعته مباشرة
    if (session.awaitingUrl) {
        const pastedUrl = extractAndCleanUrl(rawBody || '');
        if (!pastedUrl) {
            return false;
        }
        clearConvertSession(cleanSender);
        return await handleConvertCommand(mek, currentConn, rawBody, cleanSender);
    }

    let chosenFormat = null;
    if (['1', '١', 'فيديو', 'فديو', 'mp4', 'video', 'vid'].includes(norm)) {
        chosenFormat = 'video';
    } else if (['2', '٢', 'صوت', 'اغنية', 'اغنيه', 'أغنية', 'أغنيه', 'mp3', 'audio', 'sound'].includes(norm)) {
        chosenFormat = 'audio';
    }

    if (!chosenFormat) {
        await currentConn.sendMessage(from, {
            text: `⚠️ *برجاء اختيار صيغة صحيحة!* 📥\n\n1️⃣ - أرسل *(1)* أو *(فيديو)* للتحميل بصيغة MP4 🎬\n2️⃣ - أرسل *(2)* أو *(صوت)* للتحميل بصيغة MP3 🎵\n❌ - أو اكتب *(الغاء)* لإلغاء الطلب.`
        }, { quoted: mek });
        return true;
    }

    const targetUrl = session.url;
    const quotedMek = session.quotedMek;
    clearConvertSession(cleanSender);

    await executeDownloadProcess(mek, currentConn, targetUrl, chosenFormat, quotedMek);
    return true;
}

/**
 * معالج أمر التحويل والتحميل المباشر
 */
export async function handleConvertCommand(mek, currentConn, rawBody, customSender) {
    const from = mek.key?.remoteJid || mek.chat;
    const body = rawBody || '';
    const sender = customSender || mek.key?.participant || mek.key?.remoteJid || mek.participant || '';
    const cleanSender = String(sender).split('@')[0].split(':')[0];

    const ctx = mek.message?.extendedTextMessage?.contextInfo ||
                mek.message?.imageMessage?.contextInfo ||
                mek.message?.videoMessage?.contextInfo ||
                mek.message?.documentMessage?.contextInfo ||
                mek.message?.stickerMessage?.contextInfo;

    const quotedText = ctx?.quotedMessage?.conversation ||
                       ctx?.quotedMessage?.extendedTextMessage?.text ||
                       ctx?.quotedMessage?.imageMessage?.caption ||
                       ctx?.quotedMessage?.videoMessage?.caption ||
                       ctx?.quotedMessage?.documentWithCaptionMessage?.message?.documentMessage?.caption || '';

    const textToSearch = `${body} ${quotedText}`;
    const targetUrl = extractAndCleanUrl(textToSearch);

    // إذا لم يتوفر رابط في الرسالة ولا في الريبلاي
    if (!targetUrl) {
        const quotedVideo = ctx?.quotedMessage?.videoMessage ||
                            ctx?.quotedMessage?.viewOnceMessage?.message?.videoMessage ||
                            ctx?.quotedMessage?.viewOnceMessageV2?.message?.videoMessage;
        if (quotedVideo) {
            await delay(400);
            await currentConn.sendMessage(from, { react: { text: '⏳', key: mek.key } }).catch(() => {});
            try {
                const stream = await downloadContentFromMessage(quotedVideo, 'video');
                const piped = await pipeReadableToTempFile(stream, { ext: 'mp4', minBytes: 4096, maxBytes: MAX_MEDIA_STREAM_BYTES });
                if (piped?.filePath) {
                    const ok = await deliverDownloadedMedia(mek, currentConn, from, mek, 'فيديو', { type: 'video', ...piped, title: 'صوت الفيديو' }, 'audio');
                    if (ok) {
                        await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                        return true;
                    }
                }
            } catch (_) {}
        }

        clearConvertSession(cleanSender);
        if (cleanSender) {
            if (!global.__shadowConvertAwaitingUrl) global.__shadowConvertAwaitingUrl = new Set();
            global.__shadowConvertAwaitingUrl.add(`${from}_${cleanSender}`);
            convertSessions.set(cleanSender, {
                awaitingUrl: true,
                chat: from,
                timestamp: Date.now()
            });
            const timer = setTimeout(() => {
                clearConvertSession(cleanSender);
            }, 120000);
            convertTimers.set(cleanSender, timer);
        }

        const guideMsg =
            `📥 *أمر التحويل والتحميل المباشر:* ✨\n\n` +
            `ابعت رابط الفيديو أو الصورة أو الأغنية بعد الأمر (أو ابعته الآن في الرسالة القادمة)، أو اعمل ريبلاي على الرابط واكتب: *تحويل*!\n\n` +
            `💡 *المنصات المدعومة:* \n` +
            `• *تيك توك* ➔ تحميل فيديوهات بدون علامة مائية + صور وأغاني 🎬\n` +
            `• *يوتيوب* ➔ تحميل فيديوهات وأغاني يوتيوب المباشرة 🎵\n` +
            `• *إنستغرام* ➔ تحميل ريلز وبوستات وصور إنستا بدقة عالية 📸\n` +
            `• *فيسبوك* ➔ تحميل ريلز وفيديوهات بدقة HD عالية 📽️\n` +
            `• *روابط الميديا المباشرة* (.mp4 / .mp3 / .jpg / .png) فوراً ⚡\n` +
            `• *تحويل الفيديو لصوت* ➔ اعمل ريبلاي على أي فيديو واكتب *تحويل* 🎙️\n\n` +
            `👑 *Shadow Bot*`;

        await currentConn.sendMessage(from, { text: guideMsg }, { quoted: mek });
        return true;
    }

    const commandWordsOnly = body.replace(/https?:\/\/[^\s]+/gi, '').toLowerCase();
    let explicitFormat = null;
    if (commandWordsOnly.includes('صوت') || commandWordsOnly.includes('اغني') || commandWordsOnly.includes('أغني') || commandWordsOnly.includes('mp3') || commandWordsOnly.includes('audio')) {
        explicitFormat = 'audio';
    } else if (commandWordsOnly.includes('فيديو') || commandWordsOnly.includes('فديو') || commandWordsOnly.includes('mp4') || commandWordsOnly.includes('video')) {
        explicitFormat = 'video';
    }

    if (explicitFormat) {
        await executeDownloadProcess(mek, currentConn, targetUrl, explicitFormat, mek);
        return true;
    }

    clearConvertSession(cleanSender);
    convertSessions.set(cleanSender, {
        url: targetUrl,
        chat: from,
        quotedMek: mek,
        timestamp: Date.now()
    });

    const timer = setTimeout(() => {
        clearConvertSession(cleanSender);
    }, 120000);
    convertTimers.set(cleanSender, timer);

    const promptMsg =
        `🎬 *اختر صيغة التحميل المطلوبة:* 📥\n\n` +
        `1️⃣ - *فيديو (MP4)* 🎬\n` +
        `2️⃣ - *صوت (MP3)* 🎵\n\n` +
        `💡 *أرسل رقم (1) أو كلمة (فيديو) للتحميل كفيديو.*\n` +
        `💡 *أرسل رقم (2) أو كلمة (صوت) للتحميل كصوت.*\n` +
        `❌ *أو أرسل (الغاء) لإلغاء العملية.*\n\n` +
        `👑 *Shadow Bot*`;

    await currentConn.sendMessage(from, { text: promptMsg }, { quoted: mek });
    return true;
}

export default {
    handleConvertCommand,
    checkConvertSession
};
