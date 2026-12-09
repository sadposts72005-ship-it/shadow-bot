// ============================================================================
// 📥 موديل التحميل والتحويل المباشر الشامل (تيك توك / إنستغرام / فيسبوك / يوتيوب / ميديا) - Shadow Bot
// ============================================================================

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import axios from 'axios';
import ffmpegPath from 'ffmpeg-static';
import btchDownloader from 'btch-downloader';
import { downloadContentFromMessage } from '@whiskeysockets/baileys';
import { ytmp4, ytmp3 } from 'ytdl-lite';

const { igdl, fbdown, ttdl, youtube: btchYoutube } = btchDownloader;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// إدارة جلسات اختيار الصيغة التفاعلية (فيديو MP4 أو صوت MP3)
const convertSessions = new Map();
const convertTimers = new Map();

/**
 * تنظيف جلسة التحويل
 */
function clearConvertSession(cleanSender) {
    if (convertTimers.has(cleanSender)) {
        clearTimeout(convertTimers.get(cleanSender));
        convertTimers.delete(cleanSender);
    }
    convertSessions.delete(cleanSender);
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
        .replace(/[\u064B-\u065F]/g, '') // إزالة التشكيل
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
    // إزالة أي علامات ترقيم أو أقواس ملتصقة بالرابط من النهاية
    url = url.replace(/[>\]\)\}\"\'\,\.\;]+$/, '');
    return url;
}

/**
 * جلب بافر ملف من رابط مباشر بأمان وتوقيت مناسب مع حد أقصى للذاكرة
 */
async function fetchBufferFromUrl(url, customHeaders = {}) {
    if (!url) return null;
    try {
        const res = await axios.get(url, {
            responseType: 'arraybuffer',
            timeout: 60000,
            maxRedirects: 8,
            maxContentLength: 60 * 1024 * 1024,
            headers: {
                'User-Agent': BROWSER_UA,
                ...customHeaders
            }
        });
        const buffer = Buffer.from(res.data);
        if (!buffer || buffer.length < 1024) return null;
        const head = buffer.subarray(0, 200).toString('utf8').toLowerCase();
        if (head.includes('<!doctype') || head.includes('<html')) return null;
        const contentType = (res.headers['content-type'] || '').toLowerCase();
        return { buffer, contentType };
    } catch (e) {
        console.error('⚠️ [Downloader Fetch Buffer Error]:', e.message);
        return null;
    }
}

/**
 * تحويل بافر فيديو/صوت إلى MP3 عبر ffmpeg-static
 */
function convertMediaBufferToMp3(inputBuffer, ext = 'mp4') {
    if (!inputBuffer || inputBuffer.length === 0) return Promise.resolve(null);
    return new Promise((resolve) => {
        const randId = Math.random().toString(36).substring(2, 8);
        const tmpIn = path.join(os.tmpdir(), `dl_in_${Date.now()}_${randId}.${ext}`);
        const tmpOut = path.join(os.tmpdir(), `dl_out_${Date.now()}_${randId}.mp3`);
        const bin = ffmpegPath || 'ffmpeg';
        try {
            fs.writeFileSync(tmpIn, inputBuffer);
            const ff = spawn(bin, ['-y', '-i', tmpIn, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', tmpOut]);
            ff.on('close', (code) => {
                try { if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn); } catch (_) {}
                if (code === 0 && fs.existsSync(tmpOut)) {
                    try {
                        const out = fs.readFileSync(tmpOut);
                        try { fs.unlinkSync(tmpOut); } catch (_) {}
                        if (out && out.length > 8 * 1024) return resolve(out);
                    } catch (_) {}
                }
                try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (_) {}
                resolve(null);
            });
            ff.on('error', () => {
                try { if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn); } catch (_) {}
                try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (_) {}
                resolve(null);
            });
        } catch (_) {
            try { if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn); } catch (_) {}
            try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (_) {}
            resolve(null);
        }
    });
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
        const home = await axios.get('https://snapsave.app/', { timeout: 12000, headers: { 'User-Agent': BROWSER_UA } });
        const cookies = (home.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
        const actionMatch = String(home.data).match(/action="([^"]+action\.php[^"]*)"/)?.[1] || '/action.php?lang=en';
        const postUrl = actionMatch.startsWith('http') ? actionMatch : `https://snapsave.app${actionMatch}`;
        const form = new URLSearchParams({ url: targetUrl });
        const res = await axios.post(postUrl, form.toString(), {
            timeout: 20000,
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
 * استخراج معرّف فيديو يوتيوب من أي صيغة رابط (watch / youtu.be / shorts / live / embed)
 */
function extractYouTubeVideoId(rawUrl) {
    const s = String(rawUrl || '');
    const m = s.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
    return m ? m[1] : null;
}

/**
 * فك روابط التوجيه القصيرة (مثل vt.tiktok.com أو vm.tiktok.com أو fb.watch أو facebook.com/share)
 */
async function resolveRedirectUrl(url) {
    try {
        const res = await axios.get(url, {
            maxRedirects: 8,
            timeout: 15000,
            responseType: 'stream',
            headers: { 'User-Agent': BROWSER_UA }
        });
        const final = res.request?.res?.responseUrl || url;
        try { res.data?.destroy?.(); } catch (_) {}
        return final;
    } catch (_) {
        try {
            const f = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(12000) });
            if (f.url) return f.url;
        } catch (_) {}
        return url;
    }
}

/**
 * إرسال فيديو بشكل آمن ومقاوم للأخطاء (محاولة البث المباشر ثم البافر كبديل تلقائي)
 */
async function sendVideoSafely(currentConn, from, result, caption, mek) {
    if (!result) return false;

    // 1. إذا كان البافر جاهزاً مسبقاً
    if (result.buffer) {
        try {
            await currentConn.sendMessage(from, { video: result.buffer, caption }, { quoted: mek });
            return true;
        } catch (e) {
            console.log('⚠️ [Send buffer video error]:', e.message);
        }
    }

    // 2. إذا كان الرابط المباشر متوفراً
    if (result.directUrl) {
        // محاولة إرساله كبث مباشر فوري (بدون استهلاك رام)
        try {
            await currentConn.sendMessage(from, { video: { url: result.directUrl }, caption }, { quoted: mek });
            return true;
        } catch (e) {
            console.log('⚠️ [Baileys direct url streaming failed, fetching buffer...]:', e.message);
        }

        // في حال تعذر على بايلز سحبه كـ URL، نجلبه كبافر ونرسله
        const bufRes = await fetchBufferFromUrl(result.directUrl, result.fetchHeaders || {});
        if (bufRes?.buffer) {
            try {
                await currentConn.sendMessage(from, { video: bufRes.buffer, caption }, { quoted: mek });
                return true;
            } catch (e) {
                console.log('⚠️ [Send fetched buffer video error]:', e.message);
            }
        }
    }

    return false;
}

/**
 * إرسال مقطع صوتي بشكل آمن ومقاوم للأخطاء (بصيغة ملف صوتي MP3 وليس رسالة صوتية)
 */
async function sendAudioSafely(currentConn, from, result, mek) {
    if (!result) return false;

    if (result.buffer) {
        try {
            await currentConn.sendMessage(from, { audio: result.buffer, mimetype: 'audio/mpeg', ptt: false }, { quoted: mek });
            return true;
        } catch (_) {}
    }

    if (result.directUrl) {
        try {
            await currentConn.sendMessage(from, { audio: { url: result.directUrl }, mimetype: 'audio/mpeg', ptt: false }, { quoted: mek });
            return true;
        } catch (_) {}

        const bufRes = await fetchBufferFromUrl(result.directUrl, result.fetchHeaders || {});
        if (bufRes?.buffer) {
            try {
                const mime = (bufRes.contentType && bufRes.contentType.includes('audio')) ? bufRes.contentType : 'audio/mpeg';
                await currentConn.sendMessage(from, { audio: bufRes.buffer, mimetype: mime, ptt: false }, { quoted: mek });
                return true;
            } catch (_) {}
        }
    }

    return false;
}

/**
 * 1. 🎵 تحميل تيك توك بدون علامة مائية (فيديو MP4 أو صوت MP3 أو صور)
 */
async function downloadTikTok(url, format = 'video') {
    const finalUrl = /(?:vt\.tiktok\.com|vm\.tiktok\.com|tiktok\.com\/t\/)/i.test(url) ? await resolveRedirectUrl(url) : url;
    const wantAudio = (format === 'audio');

    // المحاولة 1: TikWM GET & POST (أسرع وأثبت مزود للتيك توك والصور)
    for (const method of ['get', 'post']) {
        try {
            let res;
            if (method === 'get') {
                res = await axios.get(`https://www.tikwm.com/api/?url=${encodeURIComponent(finalUrl)}&hd=1`, {
                    headers: {
                        'User-Agent': BROWSER_UA,
                        'Accept': 'application/json, text/javascript, */*; q=0.01',
                        'Referer': 'https://www.tikwm.com/',
                        'Origin': 'https://www.tikwm.com'
                    },
                    timeout: 20000
                });
            } else {
                const form = new URLSearchParams();
                form.set('url', finalUrl);
                form.set('hd', '1');
                res = await axios.post('https://www.tikwm.com/api/', form.toString(), {
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                        'User-Agent': BROWSER_UA,
                        'Referer': 'https://www.tikwm.com/',
                        'Origin': 'https://www.tikwm.com'
                    },
                    timeout: 20000
                });
            }

            const data = res.data;
            if (data && data.code === 0 && data.data) {
                const title = data.data.title || 'تيك توك';
                const musicUrl = data.data.music || data.data.music_info?.play;
                const videoUrl = data.data.hdplay || data.data.play || data.data.wmplay;
                const images = data.data.images;

                if (wantAudio && musicUrl) {
                    return { type: 'audio', directUrl: musicUrl, title };
                }
                if (videoUrl) {
                    return { type: 'video', directUrl: videoUrl, title, musicUrl };
                }
                if (images && Array.isArray(images) && images.length > 0) {
                    return { type: 'images', list: images, title };
                }
            }
        } catch (e) {
            console.error(`⚠️ [TikTok TikWM ${method.toUpperCase()} Error]:`, e.message);
        }
    }

    // المحاولة 2: btch-downloader ttdl
    try {
        const bt = await ttdl(finalUrl);
        if (bt?.status) {
            const audioArr = Array.isArray(bt.audio) ? bt.audio.filter(Boolean) : [];
            const videoArr = Array.isArray(bt.video) ? bt.video.filter(Boolean) : [];
            if (wantAudio && audioArr[0]) {
                return { type: 'audio', directUrl: audioArr[0], title: bt.title || 'تيك توك' };
            }
            if (videoArr[0]) {
                return { type: 'video', directUrl: videoArr[0], title: bt.title || 'تيك توك', musicUrl: audioArr[0] || null };
            }
        }
    } catch (e) {
        console.error('⚠️ [TikTok btch Error]:', e.message);
    }

    // المحاولة 3: SiputzX Douyin / TikTok / SaveFrom
    for (const ep of [
        `https://api.siputzx.my.id/api/d/douyin?url=${encodeURIComponent(finalUrl)}`,
        `https://api.siputzx.my.id/api/d/tiktok?url=${encodeURIComponent(finalUrl)}`
    ]) {
        try {
            const res = await axios.get(ep, { timeout: 15000 });
            const d = res.data?.data;
            if (res.data?.status && d) {
                const title = d.title || 'تيك توك';
                const musicUrl = d.music || d.audio;
                if (wantAudio && musicUrl) return { type: 'audio', directUrl: musicUrl, title };
                const dlUrl = d.downloads?.[0]?.url || d.hd?.source || d.sd?.source || d.hd?.url || d.sd?.url;
                if (dlUrl) {
                    let finalVideoUrl = dlUrl;
                    if (dlUrl.includes('token=')) {
                        try {
                            const payload = JSON.parse(Buffer.from(dlUrl.split('token=')[1].split('.')[1], 'base64').toString('utf8'));
                            if (payload?.url) finalVideoUrl = payload.url;
                        } catch (_) {}
                    }
                    return { type: 'video', directUrl: finalVideoUrl, title, musicUrl };
                }
            }
        } catch (_) {}
    }

    return null;
}

function isLikelyVideoMediaUrl(u, explicitType = '') {
    if (explicitType === 'video') return true;
    if (explicitType === 'image') return false;
    const raw = String(u || '');
    if (raw.includes('token=')) {
        try {
            const payload = JSON.parse(Buffer.from(raw.split('token=')[1].split('.')[1], 'base64').toString('utf8'));
            const fname = String(payload?.filename || payload?.url || '').toLowerCase();
            if (/\.(jpg|jpeg|png|webp)(\?|$)/i.test(fname)) return false;
            if (/\.mp4(\?|$)/i.test(fname)) return true;
        } catch (_) {}
    }
    return /\.(mp4|mov|webm)(\?|$)/i.test(raw) || raw.includes('rapidcdn.app/v2');
}

/**
 * 2. 📸 تحميل إنستغرام (ريلز / بوستات / صور)
 */
async function downloadInstagram(url) {
    const cleanUrl = url.includes('instagr.am') ? await resolveRedirectUrl(url) : url;

    // المحاولة 1: btch-downloader igdl (الأسرع والأثبت لإنستغرام والريلز)
    try {
        const igRes = await igdl(cleanUrl);
        const items = Array.isArray(igRes?.result) ? igRes.result : (Array.isArray(igRes?.data) ? igRes.data : []);
        if (igRes?.status && items.length > 0) {
            const validItems = items
                .map(it => {
                    const u = typeof it === 'string' ? it : (it?.url || it?.downloadUrl || '');
                    return { url: u, isVideo: isLikelyVideoMediaUrl(u, it?.type) };
                })
                .filter(x => /^https?:\/\//i.test(x.url));

            if (validItems.length > 0) {
                const videoItem = validItems.find(x => x.isVideo) || validItems[0];
                if (videoItem.isVideo) {
                    return { type: 'video', directUrl: videoItem.url, title: 'ميديا إنستغرام' };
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

    // المحاولة 2: SnapSave المباشر لإنستغرام
    try {
        const links = await fetchSnapSaveLinks(cleanUrl);
        if (links.length > 0) {
            const first = links[0];
            const isVid = first.includes('rapidcdn.app/v2') || first.includes('.mp4') || first.includes('video');
            return { type: isVid ? 'video' : 'image', directUrl: first, title: 'ميديا إنستغرام' };
        }
    } catch (e) {
        console.error('⚠️ [Instagram SnapSave Error]:', e.message);
    }

    // المحاولة 3: بدائل SiputzX مع مهلة سريعة
    const endpoints = [
        `https://api.siputzx.my.id/api/d/fastdl?url=${encodeURIComponent(cleanUrl)}`,
        `https://api.siputzx.my.id/api/d/sssinstagram?url=${encodeURIComponent(cleanUrl)}`,
        `https://api.siputzx.my.id/api/d/igram?url=${encodeURIComponent(cleanUrl)}`,
        `https://api.siputzx.my.id/api/d/savefrom?url=${encodeURIComponent(cleanUrl)}`
    ];
    for (const ep of endpoints) {
        try {
            const res = await axios.get(ep, { timeout: 15000 });
            if (res.data?.status && res.data?.data) {
                const data = res.data.data;
                const title = data.title || 'ميديا إنستغرام';
                const media = data.media || data?.[0]?.data?.[0]?.url;
                if (Array.isArray(media) && media.length > 0) {
                    const first = media[0];
                    const targetUrl = typeof first === 'string' ? first : (first.url || first.downloadUrl);
                    if (targetUrl) {
                        const isVideo = (typeof first === 'object' && first.type === 'video') || targetUrl.includes('.mp4') || targetUrl.includes('video');
                        return { type: isVideo ? 'video' : 'image', directUrl: targetUrl, title };
                    }
                }
            }
        } catch (_) {}
    }

    return null;
}

/**
 * 3. 📽️ تحميل فيسبوك عالي الجودة (يدعم الروابط العادية والريلز وروابط المشاركة)
 */
async function downloadFacebook(url) {
    const cleanUrl = /(?:fb\.watch|fb\.com|\/share\/)/i.test(url) ? await resolveRedirectUrl(url) : url;

    // المحاولة 1: استخراج الفيديو مباشرة من HTML فيسبوك (الأسرع وبدون أي وسيط)
    try {
        const fbRes = await axios.get(cleanUrl, {
            timeout: 15000,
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
        const hdMatch = html.match(/"browser_native_hd_url":"([^"]+)"/) || html.match(/"playable_url_quality_hd":"([^"]+)"/);
        const sdMatch = html.match(/"browser_native_sd_url":"([^"]+)"/) || html.match(/"playable_url":"([^"]+)"/);
        const picked = hdMatch?.[1] || sdMatch?.[1];
        if (picked) {
            return { type: 'video', directUrl: cleanEscaped(picked), title: 'فيديو فيسبوك' };
        }
    } catch (e) {
        console.error('⚠️ [Facebook Direct HTML Error]:', e.message);
    }

    // المحاولة 2: btch-downloader fbdown
    try {
        const fb = await fbdown(cleanUrl);
        if (fb?.status) {
            const vidUrl = fb.HD || fb.Normal_video || fb.hd || fb.sd;
            if (vidUrl && /^https?:\/\//i.test(vidUrl)) {
                return { type: 'video', directUrl: vidUrl, title: fb.title || 'فيديو فيسبوك' };
            }
        }
    } catch (e) {
        console.error('⚠️ [Facebook btch Error]:', e.message);
    }

    // المحاولة 3: SnapSave المباشر لفيسبوك
    try {
        const links = await fetchSnapSaveLinks(cleanUrl);
        if (links.length > 0) {
            return { type: 'video', directUrl: links[0], title: 'فيديو فيسبوك' };
        }
    } catch (e) {
        console.error('⚠️ [Facebook SnapSave Error]:', e.message);
    }

    // المحاولة 4: SiputzX Facebook
    try {
        const res = await axios.get(`https://api.siputzx.my.id/api/d/facebook?url=${encodeURIComponent(cleanUrl)}`, { timeout: 20000 });
        const data = res.data;
        if (data && data.status && data.data?.downloads?.length > 0) {
            const dlUrl = data.data.downloads[0].url;
            let finalVideoUrl = dlUrl;
            if (dlUrl.includes('token=')) {
                try {
                    const payload = JSON.parse(Buffer.from(dlUrl.split('token=')[1].split('.')[1], 'base64').toString('utf8'));
                    if (payload?.url) finalVideoUrl = payload.url;
                } catch (_) {}
            }
            return { type: 'video', directUrl: finalVideoUrl, title: data.data.title || 'فيديو فيسبوك' };
        }
    } catch (e) {
        console.error('⚠️ [Facebook SiputzX Error]:', e.message);
    }

    return null;
}

/**
 * 4. 🎬 تحميل يوتيوب (فيديو عالي الجودة أو صوت MP3 كامل 100%)
 */
async function downloadYouTube(url, preferAudio = false) {
    const videoId = extractYouTubeVideoId(url);
    const canonicalUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : url;
    const dlHeaders = { 'Referer': 'https://y2down.cc/' };

    if (preferAudio) {
        // المحاولة 1: ytdl-lite ytmp3 (الأغنية/الصوت كامل بدون قص)
        try {
            const res = await ytmp3(canonicalUrl, 'best', { timeout: 25000, maxWaitMs: 90000, retries: 2 });
            if (res && res.status && res.url) {
                const bufRes = await fetchBufferFromUrl(res.url, dlHeaders);
                if (bufRes?.buffer) {
                    return { type: 'audio', buffer: bufRes.buffer, title: res.title || 'صوت يوتيوب' };
                }
            }
        } catch (e) {
            console.error('⚠️ [YouTube ytmp3 Error]:', e.message);
        }

        // المحاولة 2: ytdl-lite ytmp4 + تحويل كامل لـ MP3 عبر ffmpeg-static
        try {
            const vRes = await ytmp4(canonicalUrl, '360', { timeout: 25000, maxWaitMs: 90000, retries: 2 });
            if (vRes && vRes.status && vRes.url) {
                const bufRes = await fetchBufferFromUrl(vRes.url, dlHeaders);
                if (bufRes?.buffer) {
                    const mp3Buf = await convertMediaBufferToMp3(bufRes.buffer, 'mp4');
                    if (mp3Buf) {
                        return { type: 'audio', buffer: mp3Buf, title: vRes.title || 'صوت يوتيوب' };
                    }
                    return { type: 'video', buffer: bufRes.buffer, title: vRes.title || 'صوت يوتيوب' };
                }
            }
        } catch (e) {
            console.error('⚠️ [YouTube ytmp4->mp3 Error]:', e.message);
        }

        // المحاولة 3: btch-downloader youtube
        try {
            const bt = await btchYoutube(canonicalUrl);
            if (bt?.status && (bt.mp3 || bt.mp4)) {
                if (bt.mp3) return { type: 'audio', directUrl: bt.mp3, title: bt.title || 'صوت يوتيوب' };
                if (bt.mp4) return { type: 'video', directUrl: bt.mp4, title: bt.title || 'صوت يوتيوب' };
            }
        } catch (_) {}
    } else {
        // فيديو MP4 من يوتيوب (يدعم watch / shorts / youtu.be)
        for (const q of ['720', '360']) {
            try {
                const res = await ytmp4(canonicalUrl, q, { timeout: 25000, maxWaitMs: 90000, retries: 2 });
                if (res && res.status && res.url) {
                    const bufRes = await fetchBufferFromUrl(res.url, dlHeaders);
                    if (bufRes?.buffer) {
                        return { type: 'video', buffer: bufRes.buffer, title: res.title || 'فيديو يوتيوب' };
                    }
                    return { type: 'video', directUrl: res.url, fetchHeaders: dlHeaders, title: res.title || 'فيديو يوتيوب' };
                }
            } catch (e) {
                console.error(`⚠️ [YouTube ytmp4 ${q} Error]:`, e.message);
            }
        }

        // بديل btch-downloader للفيديو
        try {
            const bt = await btchYoutube(canonicalUrl);
            if (bt?.status && bt.mp4) {
                return { type: 'video', directUrl: bt.mp4, title: bt.title || 'فيديو يوتيوب' };
            }
        } catch (_) {}
    }

    // بديل SaveFrom الاحتياطي
    try {
        const res = await axios.get(`https://api.siputzx.my.id/api/d/savefrom?url=${encodeURIComponent(canonicalUrl)}`, { timeout: 15000 });
        const item = res.data?.data?.[0]?.data?.[0];
        if (item) {
            const title = item.meta?.title || 'ميديا يوتيوب';
            const urls = item.url || [];
            if (preferAudio) {
                const audioObj = urls.find(u => u.type === 'mp3' || u.ext === 'mp3' || u.audio === true);
                if (audioObj?.url) return { type: 'audio', directUrl: audioObj.url, title };
            } else {
                const videoObj = urls.find(u => u.quality === '720' || u.quality === '480' || u.quality === '360') || urls[0];
                if (videoObj?.url) return { type: 'video', directUrl: videoObj.url, title };
            }
        }
    } catch (_) {}

    return null;
}

/**
 * تنفيذ عملية التحميل الفعلية للميديا وإرسالها للمستخدم بحسب الصيغة المختارة
 */
async function executeDownloadProcess(mek, currentConn, targetUrl, chosenFormat, quotedMek) {
    const from = mek.key?.remoteJid || mek.chat;
    const formatName = (chosenFormat === 'audio') ? 'صوت MP3 🎵' : 'فيديو MP4 🎬';

    await delay(500);
    await currentConn.sendMessage(from, { react: { text: '⏳', key: mek.key } }).catch(() => {});
    await currentConn.sendMessage(from, {
        text: `⏳ *جاري جلب ومعالجة الميديا بصيغة (${formatName})، ثواني يا غالي...*`
    }, { quoted: quotedMek || mek }).catch(() => {});

    try {
        const lowerUrl = targetUrl.toLowerCase();

        // 1. تيك توك (TikTok / Douyin)
        if (lowerUrl.includes('tiktok.com') || lowerUrl.includes('douyin.com')) {
            const tiktokResult = await downloadTikTok(targetUrl, chosenFormat);
            if (tiktokResult) {
                if (chosenFormat === 'audio') {
                    // إذا رجع صوت مباشر
                    if (tiktokResult.type === 'audio') {
                        const ok = await sendAudioSafely(currentConn, from, tiktokResult, quotedMek || mek);
                        if (ok) {
                            await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                            return true;
                        }
                    }
                    // إذا رجع فيديو وأردنا تحويله لصوت MP3
                    if (tiktokResult.type === 'video') {
                        const bufRes = tiktokResult.buffer ? { buffer: tiktokResult.buffer } : await fetchBufferFromUrl(tiktokResult.directUrl);
                        if (bufRes?.buffer) {
                            const mp3Buf = await convertMediaBufferToMp3(bufRes.buffer, 'mp4');
                            await currentConn.sendMessage(from, {
                                audio: mp3Buf || bufRes.buffer,
                                mimetype: mp3Buf ? 'audio/mpeg' : 'audio/mp4',
                                ptt: false
                            }, { quoted: quotedMek || mek });
                            await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                            return true;
                        }
                    }
                } else {
                    // تحميل كفيديو
                    if (tiktokResult.type === 'video') {
                        const caption = `🎬 *تم تحميل فيديو تيك توك بنجاح!* ✨\n\n📌 *العنوان:* ${tiktokResult.title}\n\n🤖 *Shadow Bot*`;
                        const ok = await sendVideoSafely(currentConn, from, tiktokResult, caption, quotedMek || mek);
                        if (ok) {
                            await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                            return true;
                        }
                    } else if (tiktokResult.type === 'images' && tiktokResult.list) {
                        for (const imgUrl of tiktokResult.list.slice(0, 5)) {
                            await currentConn.sendMessage(from, { image: { url: imgUrl } }, { quoted: quotedMek || mek }).catch(() => {});
                        }
                        await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                        return true;
                    }
                }
            }
        }

        // 2. يوتيوب (YouTube)
        if (lowerUrl.includes('youtube.com') || lowerUrl.includes('youtu.be')) {
            const ytResult = await downloadYouTube(targetUrl, chosenFormat === 'audio');
            if (ytResult) {
                if (chosenFormat === 'audio') {
                    if (ytResult.type === 'audio') {
                        const ok = await sendAudioSafely(currentConn, from, ytResult, quotedMek || mek);
                        if (ok) {
                            await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                            return true;
                        }
                    }
                    // إذا عاد فيديو ونريده كصوت MP3
                    if (ytResult.type === 'video') {
                        const bufRes = ytResult.buffer ? { buffer: ytResult.buffer } : await fetchBufferFromUrl(ytResult.directUrl, ytResult.fetchHeaders || {});
                        if (bufRes?.buffer) {
                            const mp3Buf = await convertMediaBufferToMp3(bufRes.buffer, 'mp4');
                            await currentConn.sendMessage(from, {
                                audio: mp3Buf || bufRes.buffer,
                                mimetype: mp3Buf ? 'audio/mpeg' : 'audio/mp4',
                                ptt: false
                            }, { quoted: quotedMek || mek });
                            await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                            return true;
                        }
                    }
                } else {
                    // فيديو MP4
                    if (ytResult.type === 'video') {
                        const caption = `🎬 *تم تحميل فيديو يوتيوب بنجاح!* ✨\n\n📌 *العنوان:* ${ytResult.title}\n\n🤖 *Shadow Bot*`;
                        const ok = await sendVideoSafely(currentConn, from, ytResult, caption, quotedMek || mek);
                        if (ok) {
                            await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                            return true;
                        }
                    }
                }
            }
        }

        // 3. إنستغرام (Instagram)
        if (lowerUrl.includes('instagram.com') || lowerUrl.includes('instagr.am')) {
            const igResult = await downloadInstagram(targetUrl);
            if (igResult) {
                if (chosenFormat === 'audio') {
                    const mediaSrcUrl = igResult.directUrl || igResult.list?.[0];
                    const bufRes = igResult.buffer ? { buffer: igResult.buffer } : await fetchBufferFromUrl(mediaSrcUrl);
                    if (bufRes?.buffer) {
                        const mp3Buf = await convertMediaBufferToMp3(bufRes.buffer, 'mp4');
                        await currentConn.sendMessage(from, {
                            audio: mp3Buf || bufRes.buffer,
                            mimetype: mp3Buf ? 'audio/mpeg' : 'audio/mp4',
                            ptt: false
                        }, { quoted: quotedMek || mek });
                        await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                        return true;
                    }
                } else {
                    const caption = `📸 *تم تحميل ميديا إنستغرام بنجاح!* ✨\n\n📌 *العنوان:* ${igResult.title}\n\n🤖 *Shadow Bot*`;
                    if (igResult.type === 'video') {
                        const ok = await sendVideoSafely(currentConn, from, igResult, caption, quotedMek || mek);
                        if (ok) {
                            await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                            return true;
                        }
                    } else if (igResult.type === 'images' && Array.isArray(igResult.list)) {
                        for (const itemUrl of igResult.list.slice(0, 6)) {
                            const isVidItem = itemUrl.includes('rapidcdn.app/v2') || itemUrl.includes('.mp4');
                            if (isVidItem) {
                                await sendVideoSafely(currentConn, from, { directUrl: itemUrl }, caption, quotedMek || mek);
                            } else {
                                await currentConn.sendMessage(from, { image: { url: itemUrl }, caption }, { quoted: quotedMek || mek }).catch(() => {});
                            }
                        }
                        await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                        return true;
                    } else if (igResult.type === 'image') {
                        if (igResult.buffer) {
                            await currentConn.sendMessage(from, { image: igResult.buffer, caption }, { quoted: quotedMek || mek });
                        } else if (igResult.directUrl) {
                            await currentConn.sendMessage(from, { image: { url: igResult.directUrl }, caption }, { quoted: quotedMek || mek });
                        }
                        await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                        return true;
                    }
                }
            }
        }

        // 4. فيسبوك (Facebook)
        if (lowerUrl.includes('facebook.com') || lowerUrl.includes('fb.watch') || lowerUrl.includes('fb.com')) {
            const fbResult = await downloadFacebook(targetUrl);
            if (fbResult) {
                if (chosenFormat === 'audio') {
                    const bufRes = fbResult.buffer ? { buffer: fbResult.buffer } : await fetchBufferFromUrl(fbResult.directUrl);
                    if (bufRes?.buffer) {
                        const mp3Buf = await convertMediaBufferToMp3(bufRes.buffer, 'mp4');
                        await currentConn.sendMessage(from, {
                            audio: mp3Buf || bufRes.buffer,
                            mimetype: mp3Buf ? 'audio/mpeg' : 'audio/mp4',
                            ptt: false
                        }, { quoted: quotedMek || mek });
                        await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                        return true;
                    }
                } else {
                    const caption = `📽️ *تم تحميل فيديو فيسبوك بنجاح!* ✨\n\n📌 *العنوان:* ${fbResult.title}\n\n🤖 *Shadow Bot*`;
                    const ok = await sendVideoSafely(currentConn, from, fbResult, caption, quotedMek || mek);
                    if (ok) {
                        await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                        return true;
                    }
                }
            }
        }

        // 5. روابط الميديا المباشرة (.mp4 / .mp3 / .jpg / etc.)
        const isDirectExt = lowerUrl.endsWith('.mp4') || lowerUrl.endsWith('.mkv') || lowerUrl.endsWith('.webm') ||
                            lowerUrl.endsWith('.mp3') || lowerUrl.endsWith('.m4a') || lowerUrl.endsWith('.wav') ||
                            lowerUrl.endsWith('.jpg') || lowerUrl.endsWith('.jpeg') || lowerUrl.endsWith('.png') || lowerUrl.endsWith('.webp');

        if (isDirectExt) {
            const directMedia = await fetchBufferFromUrl(targetUrl);
            if (directMedia && directMedia.buffer && directMedia.buffer.length > 0) {
                if (chosenFormat === 'audio') {
                    await currentConn.sendMessage(from, {
                        audio: directMedia.buffer,
                        mimetype: 'audio/mpeg',
                        ptt: false
                    }, { quoted: quotedMek || mek });
                    await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                    return true;
                } else {
                    const cType = directMedia.contentType.toLowerCase();
                    const isVideo = cType.includes('video') || lowerUrl.endsWith('.mp4') || lowerUrl.endsWith('.mkv') || lowerUrl.endsWith('.webm');
                    if (isVideo) {
                        await currentConn.sendMessage(from, {
                            video: directMedia.buffer,
                            caption: `🎬 *تم تحميل الفيديو بنجاح!* ✨\n\n🤖 *Shadow Bot*`
                        }, { quoted: quotedMek || mek });
                    } else {
                        await currentConn.sendMessage(from, {
                            image: directMedia.buffer,
                            caption: `🖼️ *تم تحميل الصورة بنجاح!* ✨\n\n🤖 *Shadow Bot*`
                        }, { quoted: quotedMek || mek });
                    }
                    await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                    return true;
                }
            }
        }

        // إذا تعذر الوصول لملف الميديا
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

    // 1. الإلغاء
    if (['الغاء', 'إلغاء', 'cancel', 'خروج', 'stop', 'لا'].includes(norm)) {
        clearConvertSession(cleanSender);
        await currentConn.sendMessage(from, { text: '❌ تم إلغاء عملية التحويل بنجاح.' }, { quoted: mek });
        return true;
    }

    // 2. فحص اختيار الصيغة: فيديو MP4 أو صوت MP3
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

    // تم الاختيار، تنظيف الجلسة والبدء الفوري بالتحميل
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

    // 1. استخراج الرابط من نص الرسالة أو من الرسالة المقتبسة (الريبلاي)
    const ctx = mek.message?.extendedTextMessage?.contextInfo ||
                mek.message?.imageMessage?.contextInfo ||
                mek.message?.videoMessage?.contextInfo ||
                mek.message?.stickerMessage?.contextInfo;

    const quotedText = ctx?.quotedMessage?.conversation ||
                       ctx?.quotedMessage?.extendedTextMessage?.text ||
                       ctx?.quotedMessage?.imageMessage?.caption ||
                       ctx?.quotedMessage?.videoMessage?.caption || '';

    const textToSearch = `${body} ${quotedText}`;
    const targetUrl = extractAndCleanUrl(textToSearch);

    // إذا لم يتوفر رابط في الرسالة ولا في الريبلاي
    if (!targetUrl) {
        // فحص هل عمل ريبلاي على ميديا (فيديو لتحويله لصوت)
        if (ctx?.quotedMessage?.videoMessage) {
            await delay(500);
            await currentConn.sendMessage(from, { react: { text: '⏳', key: mek.key } }).catch(() => {});
            try {
                const stream = await downloadContentFromMessage(ctx.quotedMessage.videoMessage, 'video');
                const chunks = [];
                for await (const chunk of stream) chunks.push(chunk);
                const videoBuf = Buffer.concat(chunks);
                if (videoBuf && videoBuf.length > 0) {
                    const mp3Buf = await convertMediaBufferToMp3(videoBuf, 'mp4');
                    await currentConn.sendMessage(from, {
                        audio: mp3Buf || videoBuf,
                        mimetype: mp3Buf ? 'audio/mpeg' : 'audio/mp4',
                        ptt: false
                    }, { quoted: mek });
                    await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
                    return true;
                }
            } catch (_) {}
        }

        const guideMsg = 
            `📥 *أمر التحويل والتحميل المباشر:* ✨\n\n` +
            `ابعت رابط الفيديو أو الصورة أو الأغنية بعد الأمر، أو اعمل ريبلاي على الرابط واكتب: *تحويل*!\n\n` +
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

    // فحص هل حدد المستخدم الصيغة مسبقاً في نفس الرسالة (صوت / فيديو)
    const lowerBody = body.toLowerCase();
    let explicitFormat = null;
    if (lowerBody.includes('صوت') || lowerBody.includes('اغني') || lowerBody.includes('أغني') || lowerBody.includes('mp3') || lowerBody.includes('audio')) {
        explicitFormat = 'audio';
    } else if (lowerBody.includes('فيديو') || lowerBody.includes('فديو') || lowerBody.includes('mp4') || lowerBody.includes('video')) {
        explicitFormat = 'video';
    }

    // إذا حدد الصيغة مباشرة في الأمر، نبدأ التنزيل فوراً
    if (explicitFormat) {
        await executeDownloadProcess(mek, currentConn, targetUrl, explicitFormat, mek);
        return true;
    }

    // إذا لم يحدد، نسأله تفاعلياً هل يريدها فيديو MP4 أو صوت MP3
    clearConvertSession(cleanSender);
    convertSessions.set(cleanSender, {
        url: targetUrl,
        chat: from,
        quotedMek: mek,
        timestamp: Date.now()
    });

    // مهلة دقيقتين لانتهاء الجلسة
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
