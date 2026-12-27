import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, makeCacheableSignalKeyStore, Browsers } from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import net from 'net';
import v8 from 'v8';
import vm from 'vm';
import axios from 'axios';
import { execSync, exec } from 'child_process';
import { handleAllMessages } from './handler.js';

// ⏱️ مهلة افتراضية صارمة لجميع طلبات axios لمنع تعليق أي أمر للأبد
axios.defaults.timeout = 15000;

// 🛡️ حارس النسخة الواحدة الصارم: منع تشغيل نسختين من البوت على الجهاز نهائياً لمنع تعارض السوكيت (440) وخروج البوتات
const INSTANCE_LOCK_PORT = 34567;
const instanceLockServer = net.createServer();
instanceLockServer.once('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.warn('🛑 [Single Instance Guard] تنبيه: نسخة أخرى من البوت تعمل بالفعل على هذا الجهاز!');
        console.warn('🛑 تم إنهاء هذه العملية فوراً لمنع تعارض السوكيت (Error 440: connectionReplaced) وحماية البوتات الفرعية من الخروج.');
        process.exit(0);
    }
});
instanceLockServer.listen(INSTANCE_LOCK_PORT, '127.0.0.1');

// ⚡ تفعيل Garbage Collector وضبط استهلاك الذاكرة بدون تجميد V8
try {
    v8.setFlagsFromString('--expose_gc');
    v8.setFlagsFromString('--optimize_for_size');
    if (!global.gc) {
        global.gc = vm.runInNewContext('gc');
    }
} catch (_) {}

// 🧹 كتم سجلات Baileys / libsignal الضخمة الخاصة بالجلسات لمنع امتلاء الرام
const _origInfo = console.info;
console.info = function (...args) {
    if (typeof args[0] === 'string' && (args[0].includes('Closing session') || args[0].includes('SessionEntry'))) return;
    _origInfo.apply(console, args);
};

// ⚡ تنظيف صامت وخفيف للكاشات والذاكرة للحفاظ على ثبات السيرفر مع حتى 9 بوتات على 256 MB RAM
function trimAllRuntimeCaches(aggressive = false) {
    try {
        if (global.mainMsgStore instanceof Map) {
            if (aggressive) global.mainMsgStore.clear();
            else while (global.mainMsgStore.size > 10) global.mainMsgStore.delete(global.mainMsgStore.keys().next().value);
        }
        if (aggressive && typeof global.__shadowClearGroupMetaCache === 'function') {
            global.__shadowClearGroupMetaCache();
        }
        if (global.userFloodMap instanceof Map && (aggressive || global.userFloodMap.size > 60)) {
            const nowMs = Date.now();
            for (const [k, v] of global.userFloodMap.entries()) {
                if (!v?.blocked && (nowMs - (v?.lastBurstAt || 0)) > 60000) global.userFloodMap.delete(k);
            }
            if (aggressive && global.userFloodMap.size > 40) {
                while (global.userFloodMap.size > 40) global.userFloodMap.delete(global.userFloodMap.keys().next().value);
            }
        }
        if (global.conn?._signalKeyCache?.flushAll && aggressive) {
            global.conn._signalKeyCache.flushAll();
        }
        if (global.conn?._msgRetryCounterCache?.flushAll && aggressive) {
            global.conn._msgRetryCounterCache.flushAll();
        }
        if (activeSubBots instanceof Map) {
            for (const item of activeSubBots.values()) {
                const s = item?.sock;
                if (!s) continue;
                if (s._msgStore instanceof Map) {
                    if (aggressive) s._msgStore.clear();
                    else while (s._msgStore.size > 8) s._msgStore.delete(s._msgStore.keys().next().value);
                }
                if (s.pmUsers instanceof Set && s.pmUsers.size > 100) s.pmUsers.clear();
                if (s.pmUserJidMap instanceof Map && s.pmUserJidMap.size > 100) s.pmUserJidMap.clear();
                if (aggressive) {
                    s._signalKeyCache?.flushAll?.();
                    s._msgRetryCounterCache?.flushAll?.();
                }
            }
        }
        trimPollCache(aggressive ? 40 : 80);
        if (aggressive) trimAntiDeleteCaches();
    } catch (_) {}
}

function detectContainerRamLimitMb() {
    const hostMb = Math.max(256, Math.round((os.totalmem() || (256 * 1024 * 1024)) / (1024 * 1024)));
    try {
        for (const p of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
            if (!fs.existsSync(p)) continue;
            const raw = fs.readFileSync(p, 'utf8').trim();
            if (raw && raw !== 'max') {
                const bytes = Number(raw);
                if (Number.isFinite(bytes) && bytes > 64 * 1024 * 1024 && bytes < 64 * 1024 * 1024 * 1024) {
                    const cgMb = Math.round(bytes / (1024 * 1024));
                    return Math.min(cgMb, hostMb);
                }
            }
        }
    } catch (_) {}
    return hostMb;
}
const CONTAINER_RAM_MB = detectContainerRamLimitMb();
const CACHE_TRIM_MB = CONTAINER_RAM_MB >= 400 ? Math.round(CONTAINER_RAM_MB * 0.62) : 165;
const GC_TRIGGER_MB = CONTAINER_RAM_MB >= 400 ? Math.round(CONTAINER_RAM_MB * 0.75) : 195;

// فحص خفيف كل دقيقة لتقليل استهلاك الـ CPU (مهم جداً لاستضافات مثل Wispbyte اللي بتوقف السيرفر فوق 15% CPU)
setInterval(() => {
    try {
        const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
        if (rssMb >= CACHE_TRIM_MB) {
            trimAllRuntimeCaches(rssMb >= GC_TRIGGER_MB);
            if (rssMb >= GC_TRIGGER_MB && typeof global.gc === 'function') {
                try { global.gc(); } catch (_) {}
            }
        }
    } catch (_) {}
}, 60000);

// 🧹 منظف القرص الآمن لسيرفرات 512 MB Storage (يعمل بشكل غير متزامن لمنع تجميد السيرفر وخطأ ENOSPC)
async function runSafeDiskMaintenance() {
    try {
        const now = Date.now();
        const TEMP_MAX_AGE_MS = 10 * 60 * 1000;
        const tempDirs = [os.tmpdir(), path.join(process.cwd(), 'tmp'), path.join(process.cwd(), 'temp'), path.join(process.cwd(), 'scratch')];
        for (const dir of tempDirs) {
            if (!fs.existsSync(dir)) continue;
            const entries = await fs.promises.readdir(dir).catch(() => []);
            for (const name of entries) {
                if (dir === os.tmpdir() && !/^(?:shadow_song_|shadow_dl_|shadow_vid_|shadow_audio_|stk_|tts_|temp_)/i.test(name)) continue;
                const fp = path.join(dir, name);
                const st = await fs.promises.stat(fp).catch(() => null);
                if (st?.isFile() && (now - st.mtimeMs) > TEMP_MAX_AGE_MS) {
                    await fs.promises.unlink(fp).catch(() => {});
                }
            }
        }

        // تقليم ملفات session/sender-key الأقدم من 7 أيام فقط إذا تجاوز المجلد 500 ملف (مع الحفاظ التام على creds و config و pre-key)
        const STALE_KEY_AGE_MS = 7 * 24 * 60 * 60 * 1000;
        const sessionDirsToCheck = [path.join(process.cwd(), 'session_data')];
        const subBotsRoot = path.join(process.cwd(), 'sessions', 'sub_bots');
        if (fs.existsSync(subBotsRoot)) {
            const subDirs = await fs.promises.readdir(subBotsRoot).catch(() => []);
            for (const sd of subDirs) {
                const p = path.join(subBotsRoot, sd);
                const st = await fs.promises.stat(p).catch(() => null);
                if (st?.isDirectory()) sessionDirsToCheck.push(p);
            }
        }
        for (const sDir of sessionDirsToCheck) {
            if (!fs.existsSync(sDir)) continue;
            const files = await fs.promises.readdir(sDir).catch(() => []);
            if (files.length <= 500) continue;
            for (const f of files) {
                if (!f.endsWith('.json')) continue;
                if (!f.startsWith('sender-key-') && !f.startsWith('session-')) continue;
                const fp = path.join(sDir, f);
                const st = await fs.promises.stat(fp).catch(() => null);
                if (st?.isFile() && (now - st.mtimeMs) > STALE_KEY_AGE_MS) {
                    await fs.promises.unlink(fp).catch(() => {});
                }
            }
        }
    } catch (_) {}
}
setTimeout(() => { runSafeDiskMaintenance().catch(() => {}); }, 30000);
setInterval(() => { runSafeDiskMaintenance().catch(() => {}); }, 30 * 60 * 1000);
// ⏰ استيراد دالة الأذكار التلقائية والترحيب من ملف الـ plugins
import { startAutoReminders } from './plugins/datels.js';
// 🤖 استيراد محرك البوتات الفرعية (Sub-Bots)
import { initAllSubBots, cleanUnlinkedSubBots, createTtlCacheStore, recoverFromCiphertextDesync, checkAndRecoverZombieSocket, activeSubBots } from './core/subbot.js';
import { trimPollCache } from './core/polls.js';
import { trimAntiDeleteCaches, recordMessageForAntiDelete, recordRevokeFromUpdate, recordRevokeFromDelete, recordOutgoingMessageForAntiDelete } from './plugins/media-tools.js';
import { getBotLanguage, translateBotOutputText } from './core/lang.js';
try { cleanUnlinkedSubBots(); } catch (_) {}
// 🌐 استيراد وتشغيل محرك الجسر السحابي للربط مع موقع الويب وتطبيق الفلاتر (Cloud Bridge Worker)
import { startBridgeWorker } from './core/bridge_worker.js';
startBridgeWorker();
// ✈️ استيراد محرك تليجرام الموحد (Telegram Bot Engine)
import { startTelegramBot, startTelegramWatchdog, stopTelegramBot, getTelegramStatus, OFFICIAL_TELEGRAM_TOKEN, getSanitizedTelegramToken } from './core/telegram.js';
import { loadLocalDB } from './core/database.js';

// 🌐 خادم ويب ولوحة تحكم مصغرة (HTTP Dashboard) لإدارة البوت وفحص حالته 24/7
const PORT = process.env.PORT || 3000;
const server = http.createServer((req, res) => {
    // 🔄 استلام طلب سحب التحديث الفوري وإعادة التشغيل
    if (req.url === '/update' || req.url === '/git-pull' || req.url === '/api/update') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, message: '🚀 جاري سحب أحدث كود من GitHub وإعادة التشغيل لتطبيق التحديث فوراً...' }));
        console.log('🔄 [Manual Update Trigger] تم استلام طلب تحديث وسحب أحدث كود عبر الويب...');
        try {
            exec('git pull origin main', { timeout: 35000 }, (err, stdout) => {
                console.log('✅ نتيجة سحب التحديث:', stdout || err?.message);
                setTimeout(() => { process.exit(0); }, 1200);
            });
        } catch (_) {
            setTimeout(() => { process.exit(0); }, 1200);
        }
        return;
    }

    // تفعيل بوت تليجرام الجديد فوراً في الذاكرة (@Shadowcomm_bot) وحظر التوكن القديم نهائياً
    if ((req.url === '/activate-new-telegram' || req.url === '/activate-telegram') && (req.method === 'POST' || req.method === 'GET')) {
        (async () => {
            try {
                const { loadLocalDB, saveLocalDB } = await import('./core/database.js');
                const db = loadLocalDB() || {};
                db.telegramToken = OFFICIAL_TELEGRAM_TOKEN;
                saveLocalDB(db);

                const startRes = await startTelegramBot(OFFICIAL_TELEGRAM_TOKEN);
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`
                    <body style="font-family: Arial; text-align: center; padding: 50px; background: #0f172a; color: #fff;">
                        <h2 style="color: #4ade80;">🎉 تم تفعيل وتشغيل بوت تليجرام الجديد بنجاح 100%!</h2>
                        <p style="font-size: 16px;">تم إيقاف البوت القديم وتوجيه البوت للعمل فوراً على المعرف الجديد الشغال مع جوجل بلاي وكل الأنظمة:</p>
                        <p style="font-size: 24px; color: #38bdf8; font-weight: bold; margin: 15px 0;">@${startRes.botInfo?.username || 'Shadowcomm_bot'}</p>
                        <a href="https://t.me/${startRes.botInfo?.username || 'Shadowcomm_bot'}" target="_blank" style="display:inline-block; margin-top:15px; padding:12px 25px; background:#38bdf8; color:#000; text-decoration:none; border-radius:8px; font-weight:bold; font-size:16px;">فتح البوت في تليجرام وتجربته 🚀</a>
                        <br><br><a href="/" style="color: #94a3b8;">العودة للوحة التحكم</a>
                    </body>
                `);
                return;
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('خطأ أثناء تفعيل تليجرام: ' + (e?.message || e));
            }
        })();
        return;
    }

    if (req.method === 'POST' && req.url === '/set-telegram') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
            try {
                const params = new URLSearchParams(body);
                const token = params.get('token')?.trim();
                if (token) {
                    const startRes = await startTelegramBot(token);
                    if (startRes.success) {
                        const { loadLocalDB, saveLocalDB } = await import('./core/database.js');
                        const db = loadLocalDB();
                        db.telegramToken = token;
                        saveLocalDB(db);
                        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                        res.end(`
                            <body style="font-family: Arial; text-align: center; padding: 50px; background: #0f172a; color: #fff;">
                                <h2 style="color: #4ade80;">✅ تم ربط وتشغيل بوت تليجرام بنجاح!</h2>
                                <p>اسم البوت: <b>${startRes.botInfo?.first_name}</b> (@${startRes.botInfo?.username})</p>
                                <a href="https://t.me/${startRes.botInfo?.username}" target="_blank" style="display:inline-block; margin-top:15px; padding:10px 20px; background:#38bdf8; color:#000; text-decoration:none; border-radius:8px; font-weight:bold;">فتح البوت في تليجرام 🚀</a>
                                <br><br><a href="/" style="color: #94a3b8;">العودة للوحة التحكم</a>
                            </body>
                        `);
                        return;
                    }
                }
            } catch (_) {}
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<body style="font-family: Arial; text-align: center; padding: 50px; background: #0f172a; color: #fff;"><h2 style="color: #ef4444;">❌ فشل التحقق من توكن تليجرام!</h2><p>تأكد من صحة التوكن المأخوذ من @BotFather وحاول ثانية.</p><br><a href="/" style="color: #38bdf8;">العودة</a></body>`);
        });
        return;
    }

    // حفظ وتعيين رقم البوت الأساسي الجديد وطلب كود اقتران
    if (req.method === 'POST' && req.url === '/set-bot-number') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
            try {
                const params = new URLSearchParams(body);
                const rawPhone = params.get('phone')?.trim();
                const cleanPhone = rawPhone?.replace(/[^0-9]/g, '');
                if (cleanPhone && cleanPhone.length >= 8) {
                    const numFile = path.join(process.cwd(), 'bot_number.json');
                    fs.writeFileSync(numFile, JSON.stringify({ phone: cleanPhone }, null, 2), 'utf8');

                    // تصفير الجلسة القديمة لربط الرقم الجديد بنظافة تامة
                    const sessionDir = path.join(process.cwd(), 'session_data');
                    if (fs.existsSync(sessionDir)) {
                        const files = fs.readdirSync(sessionDir);
                        for (const file of files) {
                            if (file !== 'scramble_db_backup.json') {
                                try { fs.rmSync(path.join(sessionDir, file), { recursive: true, force: true }); } catch (_) {}
                            }
                        }
                    }

                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(`
                        <body style="font-family: Arial; text-align: center; padding: 50px; background: #0f172a; color: #fff;">
                            <h2 style="color: #4ade80;">✅ تم حفظ رقم البوت الأساسي الجديد: +${cleanPhone}</h2>
                            <p>جاري إعادة تشغيل السيرفر وتوليد كود الاقتران الجديد الآن...<br>انتظر 5 ثوانٍ ثم اضغط على الزر أدناه لرؤية الكود.</p>
                            <br><a href="/" style="display:inline-block; padding:10px 20px; background:#38bdf8; color:#000; text-decoration:none; border-radius:8px; font-weight:bold;">العودة لرؤية كود الاقتران 🔑</a>
                        </body>
                    `);
                    setTimeout(() => { process.exit(0); }, 1500);
                    return;
                }
            } catch (_) {}
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<body style="font-family: Arial; text-align: center; padding: 50px; background: #0f172a; color: #fff;"><h2 style="color: #ef4444;">❌ يرجى إدخال رقم هاتف صحيح!</h2><br><a href="/" style="color: #38bdf8;">العودة</a></body>`);
        });
        return;
    }

    // تصفير جلسة البوت الأساسي لربط رقم جديد من الصفر
    if (req.url === '/reset-main-bot' && (req.method === 'POST' || req.method === 'GET')) {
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
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`
                <body style="font-family: Arial; text-align: center; padding: 50px; background: #0f172a; color: #fff;">
                    <h2 style="color: #4ade80;">✅ تم تصفير جلسة البوت الأساسي بنجاح!</h2>
                    <p>سيتم إعادة تشغيل السيرفر وطلب كود اقتران جديد الآن.<br>البوتات الفرعية آمنة وشغالة بنسبة 100%.</p>
                    <br><a href="/" style="color: #38bdf8;">العودة للوحة التحكم</a>
                </body>
            `);
            setTimeout(() => {
                process.exit(0);
            }, 1000);
            return;
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('خطأ أثناء تصفير الجلسة: ' + (e?.message || e));
            return;
        }
    }

    // إذا كان الطلب من تطبيق فحص (UptimeRobot / JSON Request)
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
            status: 'online',
            bot: 'Shadow Bot',
            uptime: `${Math.floor(process.uptime())}s`,
            telegram: getTelegramStatus().isActive ? 'connected' : 'disabled',
            message: 'البوت متصل وشغال 24 ساعة بنجاح! 🚀'
        }));
        return;
    }

    // عرض واجهة ويب خفيفة وسهلة لإدارة البوت وربط تليجرام مباشرة بدون واتساب
    const tg = getTelegramStatus();
    const isWaConnected = Boolean(global.conn?.user?.id && global.conn?.ws?.isOpen !== false);
    const waUserNum = global.conn?.user?.id?.split(':')[0]?.replace(/[^0-9]/g, '') || '';
    const pairCode = global.latestPairingCode || '';
    const pairFormatted = global.latestPairingFormatted || pairCode;
    const pairPhone = global.latestPairingPhone || '';

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`
        <!DOCTYPE html>
        <html dir="rtl" lang="ar">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            ${!isWaConnected ? '<meta http-equiv="refresh" content="5">' : ''}
            <title>لوحة تحكم شادو بوت | Shadow Bot</title>
            <style>
                body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 25px; text-align: center; }
                .card { max-width: 540px; margin: 20px auto; background: #1e293b; padding: 30px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.4); border: 1px solid #334155; }
                h1 { color: #38bdf8; margin-top: 0; }
                .status-badge { display: inline-block; padding: 6px 14px; border-radius: 20px; font-weight: bold; margin: 8px 0; font-size: 14px; }
                .online { background: #065f46; color: #34d399; }
                .waiting { background: #854d0e; color: #facc15; }
                .input-box { width: 100%; box-sizing: border-box; padding: 12px; margin: 12px 0; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #fff; font-size: 14px; text-align: left; direction: ltr; }
                .btn { background: #2563eb; color: #fff; border: none; padding: 12px 24px; border-radius: 8px; font-weight: bold; cursor: pointer; font-size: 16px; width: 100%; transition: 0.2s; }
                .btn:hover { background: #1d4ed8; }
                .hint { color: #94a3b8; font-size: 13px; line-height: 1.6; text-align: right; margin-top: 15px; background: #0f172a; padding: 12px; border-radius: 8px; }
                .code-box { background: #0284c7; color: #fff; font-size: 26px; font-weight: bold; letter-spacing: 4px; padding: 12px; border-radius: 10px; margin: 15px 0; user-select: all; }
            </style>
        </head>
        <body>
            <div class="card">
                <h1>🤖 شادو بوت | Shadow Bot</h1>
                <div class="status-badge online">🟢 السيرفر يعمل بكفاءة 24/7</div>
                <br>
                <div class="status-badge ${isWaConnected ? 'online' : 'waiting'}">
                    ${isWaConnected ? '🟢 واتساب الأساسي: متصل ومحمي (+ ' + waUserNum + ')' : (pairCode ? '🔑 كود ربط واتساب جاهز للاستخدام' : '⏳ واتساب الأساسي: جاري إعداد الاتصال')}
                </div>
                <p>الحالة على تليجرام: <b>${tg.isActive ? '⚡ متصل (@' + tg.username + ')' : '🛑 غير مربوط حالياً'}</b></p>
                <div style="margin: 10px 0 20px 0;">
                    <a href="/activate-new-telegram" style="display: inline-block; padding: 10px 18px; background: #10b981; color: #fff; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 14px;">⚡ تفعيل بوت تليجرام الجديد فوراً (@Shadowcomm_bot)</a>
                </div>

                ${pairCode ? `
                    <div style="background: #0f172a; border: 2px dashed #38bdf8; padding: 15px; border-radius: 12px; margin: 20px 0;">
                        <h3 style="color: #38bdf8; margin: 0 0 5px 0;">🔑 كود اقتران واتساب لرقم (+${pairPhone}):</h3>
                        <div class="code-box">${pairCode}</div>
                        <p style="font-size: 14px; color: #38bdf8; margin: 5px 0; font-weight: bold;">
                            المقسم: ${pairFormatted}
                        </p>
                        <p style="font-size: 13px; color: #cbd5e1; margin: 0; line-height: 1.6;">
                            📱 افتح واتساب في هاتفك ➔ الأجهزة المرتبطة ➔ ربط جهاز ➔ ربط باستخدام رقم الهاتف ➔ واكتب الكود المكون من 8 خانات بدون كتابة شَرطة!
                        </p>
                    </div>
                ` : ''}
                
                <hr style="border: 0; border-top: 1px solid #334155; margin: 20px 0;">

                <h3>📱 ربط أو تغيير رقم البوت الأساسي (واتساب)</h3>
                <form action="/set-bot-number" method="POST">
                    <input class="input-box" type="text" name="phone" placeholder="أدخل رقم البوت الجديد مع كود الدولة (مثال: 2010... أو 1...)" required>
                    <button class="btn" type="submit">طلب كود الاقتران للرقم الجديد 🚀</button>
                </form>

                <hr style="border: 0; border-top: 1px solid #334155; margin: 20px 0;">

                <h3>✈️ ربط البوت بتليجرام مباشرة (بدون واتساب)</h3>
                <form action="/set-telegram" method="POST">
                    <input class="input-box" type="text" name="token" placeholder="الصق توكن تليجرام هنا (من @BotFather)" required>
                    <button class="btn" type="submit">ربط وتشغيل البوت على تليجرام 🚀</button>
                </form>

                <div class="hint">
                    <b>💡 خطوات استخراج التوكن في 30 ثانية مجاناً وبدون أي حظر:</b><br>
                    1. افتح تطبيق تليجرام وابحث عن الحساب الرسمي: <b>@BotFather</b><br>
                    2. اضغط Start واكتب له أمر: <b>/newbot</b><br>
                    3. اختر اسماً للبوت، ثم يوزراً ينتهي بكلمة bot.<br>
                    4. انسخ التوكن (Token) وضعه في المربع بالأعلى واضغط ربط!
                </div>

                <hr style="border: 0; border-top: 1px solid #334155; margin: 20px 0;">

                <h3>🔄 تصفير جلسة البوت الأساسي لربط رقم جديد</h3>
                <p style="font-size: 13px; color: #94a3b8; line-height: 1.6;">إذا تم حظر رقم البوت الأساسي، يمكنك تصفير جلسته لربط رقم جديد من الصفر دون المساس بالبوتات الفرعية إطلاقاً.</p>
                <form action="/reset-main-bot" method="POST" onsubmit="return confirm('هل أنت متأكد من تصفير جلسة البوت الأساسي لربط رقم جديد؟ (البوتات الفرعية لن تتأثر)');">
                    <button class="btn" type="submit" style="background: #dc2626;">تصفير الجلسة وطلب كود جديد 🔄</button>
                </form>
            </div>
        </body>
        </html>
    `);
});
server.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 [Web Server] خادم فحص الحالة شغال وجاهز لاستقبال Ping على البورت ${PORT}`);
});

// 🤖 تشغيل واسترجاع جميع البوتات الفرعية (Sub-Bots) بشكل مستقل تماماً في حال كان البوت الأساسي مفصولاً
setTimeout(() => {
    try {
        if (!global.conn || !global.conn.user) {
            console.log('⚡ [Sub-Bots Standalone Boot] بدء تشغيل البوتات الفرعية باستقلالية (البوت الأساسي غير متصل بعد)...');
            initAllSubBots(global.conn || null);
        }
    } catch (err) {
        console.error('❌ خطأ في الإقلاع المستقل للبوتات الفرعية:', err);
    }
}, 12000);

// ✈️ تشغيل بوت تليجرام تلقائياً ومراقبته على السيرفر سحابياً 24/7 دون الحاجة لأي كمبيوتر
setTimeout(async () => {
    const isWorkerNode = Boolean(process.env.NODE_ROLE === 'worker' || process.env.WORKER_ROLE === 'worker' || (process.env.WORKER_ID && process.env.WORKER_ID !== 'worker_main' && process.env.WORKER_ID !== 'main' && process.env.WORKER_ID !== 'worker_1'));
    if (isWorkerNode) {
        console.log(`ℹ️ [Telegram] هذا السيرفر يعمل كوحدة فرعية (${process.env.WORKER_ID || 'worker'})، تم تخطي تشغيل تليجرام لمنع التعارض.`);
        return;
    }
    try {
        const tgToken = getSanitizedTelegramToken();
        console.log('✈️ [Telegram] جاري تشغيل بوت تليجرام السحابي 24/7 على الاستضافة...');
        await startTelegramBot(tgToken);
        startTelegramWatchdog(tgToken);

        // ⏰ تشغيل نظام الأذكار والصلوات ومواقيت القفل والفتح 24/7 للبوتات الفرعية والأساسي
        try {
            startAutoReminders();
        } catch (_) {}
    } catch (e) {
        console.error('❌ خطأ في تشغيل بوت تليجرام التلقائي:', e);
        startTelegramWatchdog(OFFICIAL_TELEGRAM_TOKEN);
    }
}, 3500);

// 🛡️ حماية العملية من الانهيار عند حدوث أي خطأ بالشبكة أو السوكيت
process.on('uncaughtException', (err) => {
    console.error('⚠️ [Uncaught Exception]:', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
    console.error('⚠️ [Unhandled Rejection]:', reason?.message || reason);
});

// ⚙️ إعدادات البوت العالمية (Global Settings)
global.setting = {
    clearSesi: false, // تنظيف كاش الجلسات الـ Trash (مغلق حالياً)
    clearTmp: true,   // تنظيف المجلد المؤقت تلقائياً لمنع امتلاء المساحة
    addReply: false   // تفعيل الرد مع إظهار الصورة المصغرة (Thumbnail) في الرسائل
};

const botSentMsgIds = new Set();
global.botSentMsgIds = botSentMsgIds;

// 🗃️ كاش رسائل لـ Baileys لدعم media retry وتشفير الوسائط المشفرة (مهم لواتساب أعمال)
// يخزن آخر 2000 رسالة فقط ليقدر Baileys يعمل reupload عند الحاجة
const mainMsgStore = new Map();
global.mainMsgStore = mainMsgStore;

// ⏰ وقت تشغيل البوت الحالي لتجاهل أي رسائل قديمة وصلت أثناء إيقاف البوت
global.botStartTime = Math.floor(Date.now() / 1000);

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

let isReconnecting = false;
global.manualPairingRequested = false;
global.manualPairingPhone = null;
global.manualPairingNotifier = null;

/**
 * دالة طلب كود اقتران واتساب للبوت الأساسي عند الطلب اليدوي فقط
 */
export async function requestMainWhatsAppPairing(phoneNumber, notifyCallback = null) {
    const isWorkerNode = Boolean(process.env.NODE_ROLE === 'worker' || process.env.WORKER_ROLE === 'worker' || (process.env.WORKER_ID && process.env.WORKER_ID !== 'worker_main' && process.env.WORKER_ID !== 'main' && process.env.WORKER_ID !== 'worker_1'));
    if (isWorkerNode) {
        if (notifyCallback) await notifyCallback('⚠️ هذا السيرفر يعمل كوحدة فرعية (Worker)، طلب ربط البوت الأساسي يتم حصراً من السيرفر الرئيسي (worker_1) لمنع تعارض الاتصال.');
        return false;
    }

    const cleanPhone = String(phoneNumber || '').replace(/[^0-9]/g, '');
    if (!cleanPhone || cleanPhone.length < 10) {
        if (notifyCallback) await notifyCallback('❌ رقم الهاتف غير صالح! برجاء كتابة رقم صحيح مع كود الدولة.');
        return false;
    }

    try {
        const numFile = path.join(process.cwd(), 'bot_number.json');
        fs.writeFileSync(numFile, JSON.stringify({ phone: cleanPhone }, null, 2), 'utf8');
    } catch (_) {}

    // مسح الجلسة القديمة لضمان ربط جديد نظيف وبيور
    try {
        const sessionDir = path.join(process.cwd(), 'session_data');
        if (fs.existsSync(sessionDir)) {
            const files = fs.readdirSync(sessionDir);
            for (const file of files) {
                if (file !== 'scramble_db_backup.json') {
                    try { fs.rmSync(path.join(sessionDir, file), { recursive: true, force: true }); } catch (_) {}
                }
            }
        }
    } catch (_) {}

    global.manualPairingRequested = true;
    global.manualPairingPhone = cleanPhone;
    global.manualPairingNotifier = notifyCallback;
    global.latestPairingCode = null;

    if (typeof global.startShadowBot === 'function') {
        global.startShadowBot();
        return true;
    }
    return false;
}
global.requestMainWhatsAppPairing = requestMainWhatsAppPairing;

export async function startShadowBot() {
    global.startShadowBot = startShadowBot;
    // 🛑 تنظيف أي سوكيت قديم لمنع التعليق وتراكم السوكيتات عند انقطاع الإنترنت أو قفل الهاتف
    if (global.conn) {
        try {
            global.conn.ws?.removeAllListeners();
            global.conn.ws?.close();
            global.conn.ev?.removeAllListeners();
        } catch (_) {}
    }

    // 🛡️ تم تعطيل التصفير التلقائي القديم لمنع مسح أي جلسات أو بوتات فرعية بعد التحديثات أو إعادة النشر
    try {
        const resetDoneFile = path.join(process.cwd(), 'last_reset_applied.txt');
        if (!fs.existsSync(resetDoneFile)) {
            fs.writeFileSync(resetDoneFile, 'wipe_pure_stable_20261121_0528', 'utf8');
        }
    } catch (_) {}

    // 📁 استخدام مجلد الجلسة الخاص بالبوت لضمان حفظ الاتصال
    const { state, saveCreds } = await useMultiFileAuthState('session_data');
    const isRegistered = Boolean(state.creds?.registered);

    // 🛑 وضع الأمان الصارم: إذا لم تكن هناك جلسة مسجلة مسبقاً ولم يطلب المستخدم ربطاً يدوياً الآن
    if (!isRegistered && !global.manualPairingRequested) {
        console.log('\n============================================================');
        console.log('ℹ️ [WhatsApp Main] لا توجد جلسة واتساب مسجلة حالياً.');
        console.log('🛡️ وضع الأمان التام: تم إيقاف طلب أكواد الاقتران التلقائي لحماية أرقامك من الحظر.');
        console.log('✈️ بوت تليجرام يعمل الآن بكامل طاقته وألعابه وأوامره 24/7 دون أي اعتماد على واتساب!');
        console.log('💡 لربط رقم واتساب في أي وقت: اكتب في تليجرام: (ربط واتساب <رقم الهاتف>).');
        console.log('============================================================\n');
        global.conn = null;
        global.latestPairingCode = null;
        return;
    }
    
    // 🔄 جلب أحدث إصدار واتساب ويب فعلي تلقائياً لتفادي خطأ 405
    let version = [2, 3000, 1056616254];
    try {
        const waWeb = await fetchLatestWaWebVersion();
        if (waWeb?.version && waWeb?.isLatest) {
            version = waWeb.version;
        } else {
            const bVer = await fetchLatestBaileysVersion();
            if (bVer?.version) version = bVer.version;
        }
    } catch (_) {}

    const mainSignalKeyCache = createTtlCacheStore(60, 80);
    const mainMsgRetryCache = createTtlCacheStore(90, 35);
    const mainSilentLogger = pino({ level: 'silent', enabled: false });

    const conn = makeWASocket({
        version,
        logger: mainSilentLogger,
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, mainSilentLogger, mainSignalKeyCache)
        },
        msgRetryCounterCache: mainMsgRetryCache,
        enableAutoSessionRecreation: true,
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        syncFullHistory: false,
        fireInitQueries: false,
        shouldSyncHistoryMessage: () => false,
        defaultQueryTimeoutMs: 25000,
        connectTimeoutMs: 25000,
        keepAliveIntervalMs: 20000,
        qrTimeout: 60000,
        retryRequestDelayMs: 250,
        maxMsgRetryCount: 3,
        shouldIgnoreJid: (jid) => !jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast'),
        // 🛑 إرجاع undefined عند عدم توفر الرسالة لمنع بايلز من إرسال رسائل فارغة أو نقط (. / conversation: '') عند طلب retry
        getMessage: async (key) => {
            if (key?.id && mainMsgStore.has(key.id)) {
                return mainMsgStore.get(key.id);
            }
            return undefined;
        }
    });
    conn._signalKeyCache = mainSignalKeyCache;
    conn._msgRetryCounterCache = mainMsgRetryCache;
    conn._processedMsgIds = conn._processedMsgIds || new Set();

    global.conn = conn;

    // 🛑 تتبع وتفادي تكرار ردود البوت على رسائله هو فقط
    const originalSendMessage = conn.sendMessage.bind(conn);
    conn.sendMessage = async (...args) => {
        try {
            // 🛑 فلتر أمني صارم: منع إرسال أي رسالة فارغة أو نقط لوحدها (. أو .. إلخ) من البوت الأساسي
            if (args[1] && typeof args[1] === 'object') {
                if (args[1].text !== undefined) {
                    if (typeof args[1].text !== 'string') {
                        args[1].text = String(args[1].text || '');
                    }
                    const cleanText = args[1].text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
                    if (!cleanText || /^\.+$/.test(cleanText)) {
                        console.warn(`🛑 [Main-Bot Filter] تم منع إرسال رسالة فارغة أو نقط فاضية تلقائياً: "${args[1].text}"`);
                        return null;
                    }
                }
                if (args[1].caption !== undefined && typeof args[1].caption === 'string') {
                    const cleanCap = args[1].caption.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
                    if (!cleanCap || /^\.+$/.test(cleanCap)) {
                        args[1].caption = '';
                    }
                }
            }
            // 🌍 ترجمة تلقائية لردود البوت الأساسي إذا تم تغيير لغته لغير العربية
            const mainLang = getBotLanguage(conn);
            if (mainLang.code !== 'ar' && args[1] && typeof args[1] === 'object' && !args[1].react && !args[1].delete) {
                if (typeof args[1].text === 'string' && args[1].text.trim()) {
                    args[1] = { ...args[1], text: await translateBotOutputText(args[1].text, mainLang.code) };
                } else if (typeof args[1].caption === 'string' && args[1].caption.trim()) {
                    args[1] = { ...args[1], caption: await translateBotOutputText(args[1].caption, mainLang.code) };
                } else if (args[1].poll?.name) {
                    const trName = await translateBotOutputText(args[1].poll.name, mainLang.code);
                    args[1] = { ...args[1], poll: { ...args[1].poll, name: trName } };
                }
            }

            // 🛡️ تشديد أمان واتساب: محاكاة الكتابة البشرية مع مهلة قصيرة لمنع تعليق الردود
            const targetJid = args[0];
            if (targetJid && typeof targetJid === 'string' && !targetJid.includes('status@broadcast')) {
                try {
                    await Promise.race([
                        conn.sendPresenceUpdate('composing', targetJid).catch(() => {}),
                        new Promise(r => setTimeout(r, 1200))
                    ]);
                    await new Promise(r => setTimeout(r, Math.floor(Math.random() * 250) + 200));
                } catch (_) {}
            }

            const res = await Promise.race([
                originalSendMessage(...args),
                new Promise((_, rej) => setTimeout(() => rej(new Error('sendMessage timeout (30s)')), 30000))
            ]);

            try {
                if (targetJid && typeof targetJid === 'string' && !targetJid.includes('status@broadcast')) {
                    conn.sendPresenceUpdate('paused', targetJid).catch(() => {});
                }
            } catch (_) {}
            if (res?.key?.id) {
                recordOutgoingMessageForAntiDelete(res, conn, args[0], args[1]);
                botSentMsgIds.add(res.key.id);
                conn.sentMsgIds = conn.sentMsgIds || new Set();
                conn.sentMsgIds.add(res.key.id);
                setTimeout(() => {
                    botSentMsgIds.delete(res.key.id);
                    conn.sentMsgIds?.delete(res.key.id);
                }, 120000);
            }
            return res;
        } catch (e) {
            console.error('❌ خطأ في إرسال الرسالة:', e?.message || e);
            throw e;
        }
    };

    // 🎮 [تأمين الكاشات - الربط الصارم مع الـ Handler لمنع سبام النقط والـ Reacts والألعاب]
    conn.football = conn.football || {};
    conn.obito = conn.obito || {};
    conn.scramble = conn.scramble || {};
    conn.movies = conn.movies || {};
    conn.gameSolo = conn.gameSolo || {};
    conn.game = conn.game || {};

    // تثبيت المتغيرات العالمية للألعاب منعاً للتخريف والـ Loops
    if (!global.bakasa) global.bakasa = {};

    let isPairingRequested = false;
    let isMainNoiseReady = false;

    // حفظ بيانات الجلسة عند التحديث بشكل متسلسل لمنع تلف creds.json عند التزامن
    let mainCredsSaveChain = Promise.resolve();
    conn.ev.on('creds.update', () => {
        mainCredsSaveChain = mainCredsSaveChain.then(() => saveCreds()).catch(() => {});
    });

    // مراقبة حالة الاتصال وإعادة الربط التلقائي عند الفصل
    conn.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) isMainNoiseReady = true;

        // 🔑 طلب كود الربط عند طلب الاقتران اليدوي فقط وبعد اكتمال Noise Handshake (QR)
        if (!conn.authState.creds.registered && global.manualPairingRequested && !isPairingRequested && (qr || isMainNoiseReady)) {
            isPairingRequested = true;
            setTimeout(async () => {
                try {
                    if (conn.authState.creds.registered) return;
                    if (conn.ws && conn.ws.isOpen === false) {
                        isPairingRequested = false;
                        return;
                    }
                    let targetBotPhone = global.manualPairingPhone || '201229409956';
                    try {
                        const numFile = path.join(process.cwd(), 'bot_number.json');
                        if (fs.existsSync(numFile)) {
                            const parsed = JSON.parse(fs.readFileSync(numFile, 'utf8'));
                            if (parsed.phone) targetBotPhone = String(parsed.phone);
                        }
                    } catch (_) {}
                    if (process.env.BOT_NUMBER) targetBotPhone = String(process.env.BOT_NUMBER);
                    let phoneNumber = targetBotPhone.replace(/[^0-9]/g, '');

                    let rawCode = await conn.requestPairingCode(phoneNumber);
                    let cleanCode = String(rawCode || '').replace(/[^A-Za-z0-9]/g, '');
                    let formattedCode = cleanCode.match(/.{1,4}/g)?.join('-') || cleanCode;

                    global.latestPairingCode = cleanCode;
                    global.latestPairingFormatted = formattedCode;
                    global.latestPairingPhone = phoneNumber;
                    global.manualPairingRequested = false;

                    console.log('\n====================================');
                    console.log(`🤖 SHADOW BOT PAIRING CODE (+${phoneNumber}):`);
                    console.log(`🔑 بدون فواصل (للنسخ): ${cleanCode}`);
                    console.log(`🔑 مقسم: ${formattedCode}`);
                    console.log('====================================\n');

                    const tgMsg = 
                        `🔑 *كود اقتران البوت الأساسي الجديد (+${phoneNumber}):*\n\n` +
                        `📋 اضغط للنسخ مباشرة (بدون شَرطة):\n\`${cleanCode}\`\n\n` +
                        `🔢 مقسم بالشكل: \`${formattedCode}\`\n\n` +
                        `⏳ *معاك 3 دقائق كاملة (180 ثانية) براحتك تماماً عشان تلحق تحط الكود بدون استعجال!*\n\n` +
                        `⚠️ *خطوات مهمة جداً لنجاح الربط:*\n` +
                        `1️⃣ في واتساب: ادخل على *الأجهزة المرتبطة*، ولو في جهاز قديم اسمه (شادووو) اضغط عليه واعمل *تسجيل خروج* فوراً.\n` +
                        `2️⃣ اضغط *ربط جهاز* ⬅️ *ربط باستخدام رقم الهاتف بدلاً من ذلك*.\n` +
                        `3️⃣ انسخ الكود أعلاه وضعه في الخانات (الرمز 8 حروف وأرقام فقط).`;

                    if (typeof global.manualPairingNotifier === 'function') {
                        try {
                            await global.manualPairingNotifier(tgMsg);
                        } catch (_) {}
                    }
                } catch (err) {
                    console.error('❌ خطأ في طلب كود الربط:', err?.message || err);
                    isPairingRequested = false;
                    global.manualPairingRequested = false;
                    if (typeof global.manualPairingNotifier === 'function') {
                        try {
                            await global.manualPairingNotifier(`❌ فشل طلب كود الاقتران من واتساب: ${err?.message || err}\nتأكد من سلامة الرقم وإلغاء حظره، وجرب ثانية عبر (ربط واتساب <الرقم>).`);
                        } catch (_) {}
                    }
                }
            }, 300);
        }

        if (connection === 'open') {
            global.botStartTime = Math.floor(Date.now() / 1000);
            global.latestPairingCode = null; // تم الاقتران بنجاح
            global.mainBot401Retries = 0;
            conn.connectedAt = Date.now();
            conn._lastInboundAt = conn.connectedAt;
            conn._pingMissCount = 0;
            conn._ciphertextFailCount = 0;
            if (!global._mainBotZombieWatchdogInterval) {
                global._mainBotZombieWatchdogInterval = setInterval(async () => {
                    const live = global.conn;
                    if (!live || !live.user?.id) return;
                    await checkAndRecoverZombieSocket(live, 'Main-Bot', async () => {
                        if (!isReconnecting) {
                            isReconnecting = true;
                            setTimeout(() => {
                                isReconnecting = false;
                                startShadowBot();
                            }, 2000);
                        }
                    });
                }, 2 * 60 * 1000);
            }
            console.log('\n==================================================');
            console.log('✅ [Shadow Bot] متصل الآن وشغال بأعلى كفاءة خاص وجروبات! 🎉');
            console.log('🤖 تم تشغيل البوت بنجاح.. جاهز لاستقبال الأوامر.');
            console.log('==================================================\n');

            // 🎯 تشغيل عداد الأذكار ومواقيت الصلاة التلقائي فوراً وبشكل مستقل
            try {
                startAutoReminders(conn);
            } catch (err) {
                console.error('❌ خطأ في تشغيل عداد الأذكار التلقائي:', err);
            }

            // 👥 مزامنة وتسجيل جميع المجموعات التي يتواجد بها البوت تلقائياً فور الاتصال (مع مهلة استقرار للشبكة)
            setTimeout(async () => {
                try {
                    if (conn?.user?.id && typeof conn.groupFetchAllParticipating === 'function') {
                        const participatingGroups = await conn.groupFetchAllParticipating();
                        if (participatingGroups && typeof participatingGroups === 'object') {
                            const { loadLocalDB, saveLocalDB } = await import('./core/database.js');
                            const db = loadLocalDB();
                            if (!db.knownGroups) db.knownGroups = [];
                            let added = 0;
                            for (const gid of Object.keys(participatingGroups)) {
                                if (gid && gid.endsWith('@g.us') && !db.knownGroups.includes(gid)) {
                                    db.knownGroups.push(gid);
                                    added++;
                                }
                            }
                            if (added > 0) {
                                saveLocalDB(db);
                                console.log(`📡 [Groups Sync] تم تحديث وتسجيل ${added} مجموعة جديدة تلقائياً.`);
                            }
                        }
                    }
                } catch (_) {}
            }, 5000);

            // 🤖 تشغيل واسترجاع جميع البوتات الفرعية (Sub-Bots) المسجلة
            try {
                initAllSubBots(conn);
            } catch (err) {
                console.error('❌ خطأ في تشغيل البوتات الفرعية:', err);
            }

            // 🧹 تنظيف مجلدات الملفات المؤقتة تلقائياً عند اتصال البوت لتوفير المساحة
            if (global.setting.clearTmp) {
                for (const dirName of ['tmp', 'temp']) {
                    const targetDir = path.join(process.cwd(), dirName);
                    if (fs.existsSync(targetDir)) {
                        try {
                            fs.rmSync(targetDir, { recursive: true, force: true });
                            if (dirName === 'tmp') fs.mkdirSync(targetDir, { recursive: true });
                        } catch (_) {}
                    }
                }
                console.log('🧹 [System] تم تنظيف المجلدات المؤقتة (tmp/temp) بنجاح.');
            }
        }

        if (connection === 'close') {
            isPairingRequested = false;
            const reason = lastDisconnect?.error?.output?.statusCode;
            const isRegistered = Boolean(conn.authState?.creds?.registered);
            console.log(`⚠️ [Main-Bot] انقطع الاتصال! الكود: ${reason} (مسجل: ${isRegistered})`);

            // إذا لم يكن البوت مسجلاً، لا نقوم بإعادة الاتصال إطلاقاً لتفادي تكرار الأكواد والحظر
            if (!isRegistered) {
                console.log(`ℹ️ [Main-Bot] الجلسة غير مسجلة. البوت الأساسي في وضع الانتظار الساكن لحماية الرقم.`);
                global.manualPairingRequested = false;
                return;
            }

            // 🛑 إذا تم رفض الجلسة أو تسجيل الخروج من واتساب (401)
            if (reason === DisconnectReason.loggedOut || reason === 401) {
                if (!global.mainBot401Retries) global.mainBot401Retries = 0;
                // إذا كان البوت انقطع 401 (خاصة فور اكتمال الاقتران وتفاوض مفاتيح prekey)، نعطيه محاولة إعادة اتصال نظيفة
                if (global.mainBot401Retries < 2) {
                    global.mainBot401Retries++;
                    console.log(`⚠️ [Shadow Bot] تنبيه: انقطاع 401 مؤقت. محاولة إعادة الاتصال للتأكد (${global.mainBot401Retries}/2)...`);
                    setTimeout(() => {
                        startShadowBot();
                    }, 3500);
                    return;
                }
                global.mainBot401Retries = 0;
                console.log(`❌ [Shadow Bot] تم تأكيد توقف جلسة البوت الأساسي (401). في وضع الانتظار لحين طلب كود جديد.`);
                global.latestPairingCode = null;
                return;
            }

            // 🛑 الحظر الصريح من واتساب فقط هو كود 403
            const isBanned = reason === 403;
            if (isBanned) {
                console.log(`❌ [Shadow Bot] تم حظر رقم البوت الأساسي من واتساب (403).`);
                return;
            }

            // إعادة الاتصال التلقائي فقط للجلسات المفتوحة والمسجلة فعلياً عند انقطاع مؤقت بالإنترنت
            if (!isReconnecting) {
                isReconnecting = true;
                const delayMs = (reason === 515 || reason === DisconnectReason.restartRequired) ? 1500 : 3500;
                console.log(`🔄 [Main-Bot] جاري إعادة الاتصال التلقائي النظيف بعد ${delayMs / 1000} ثوانٍ...`);
                setTimeout(() => {
                    isReconnecting = false;
                    startShadowBot();
                }, delayMs);
            }
        }
    });

    // 🕵️‍♂️ التقاط أحداث الحذف للجميع (messages.update & messages.delete في Baileys 7)
    conn.ev.on('messages.update', (updates) => {
        if (!Array.isArray(updates)) return;
        for (const u of updates) {
            recordRevokeFromUpdate(u, conn);
        }
    });
    conn.ev.on('messages.delete', (delEvt) => {
        recordRevokeFromDelete(delEvt, conn);
    });

    // 📩 استقبال وفحص الرسائل الواردة وتوجيهها لملف الهاندلر
    conn.ev.on('messages.upsert', async (chatUpdate) => {
        try {
            conn._lastInboundAt = Date.now();
            if (!chatUpdate.messages || chatUpdate.messages.length === 0) return;

            // 📸 التقاط وتخزين الكاش فوراً لكل الرسائل (سواء notify أو append)
            for (const m of chatUpdate.messages) {
                if (m?.key?.id && (m.messageStubType === 1 || m.messageStubType === 'REVOKE')) {
                    recordRevokeFromUpdate({ key: m.key, update: { messageStubType: m.messageStubType, message: null } }, conn);
                }
                if (!m || !m.message) continue;
                if (m.key?.id && m.message) {
                    recordMessageForAntiDelete(m, conn);
                    mainMsgStore.set(m.key.id, m.message);
                    if (mainMsgStore.size > 50) {
                        const firstKey = mainMsgStore.keys().next().value;
                        mainMsgStore.delete(firstKey);
                    }

                }
            }

            // دعم notify و append (رسائل الأوفلاين أو بعد إعادة الاتصال/فك التشفير في Baileys 7) مع تصفية العمر والتكرار
            if (chatUpdate.type !== 'notify' && chatUpdate.type !== 'append') return;

            const nowSec = Math.floor(Date.now() / 1000);

            for (const m of chatUpdate.messages) {
                if (m?.messageStubType === 2 && !m?.message) {
                    recoverFromCiphertextDesync(conn, m, path.join(process.cwd(), 'session_data'), 'Main-Bot');
                    continue;
                }
                if (!m || !m.message || m.messageStubType) continue;
                conn._ciphertextFailCount = 0;
                const msgKeys = Object.keys(m.message).filter(k => k !== 'messageContextInfo');
                if (msgKeys.length === 0) continue;
                // 🕵️‍♂️ التقاط رسائل الحذف للجميع (protocolMessage REVOKE) قبل تجاهل protocolMessage
                if (m.message?.protocolMessage || m.message?.ephemeralMessage?.message?.protocolMessage) {
                    recordMessageForAntiDelete(m, conn);
                }
                if (msgKeys.every(k => k === 'protocolMessage' || k === 'senderKeyDistributionMessage')) continue;

                if (m.key?.id) {
                    if (conn._processedMsgIds.has(m.key.id)) continue;
                    conn._processedMsgIds.add(m.key.id);
                    if (conn._processedMsgIds.size > 400) {
                        conn._processedMsgIds.delete(conn._processedMsgIds.values().next().value);
                    }
                }

                // السماح برسائل التحديث/الأوفلاين الحديثة (حتى 10 دقائق) وتجاهل الأرشيف القديم فقط
                const msgTime = getMsgTimestamp(m);
                if (msgTime > 0 && (nowSec - msgTime) > 600) {
                    continue;
                }

                // تجاهل الرسائل الصادرة برمجياً من البوت نفسه فقط
                if (m.key.id && botSentMsgIds.has(m.key.id)) continue;

                const from = m.key.remoteJid;
                if (!from) continue;

                // 📡 تسجيل أي جروب نشط تلقائياً لضمان وصول الأذكار والصلوات إليه
                if (from.endsWith('@g.us')) {
                    try {
                        const { loadLocalDB, saveLocalDB } = await import('./core/database.js');
                        const db = loadLocalDB();
                        if (!db.knownGroups) db.knownGroups = [];
                        if (!db.knownGroups.includes(from)) {
                            db.knownGroups.push(from);
                            saveLocalDB(db);
                        }
                    } catch (_) {}
                }

                // 🚀 تمرير الرسالة فوراً للمفسر (Handler) بدون حجب باقي الرسائل (مع حماية 45 ثانية ضد التعليق)
                conn._inFlightMsgs = (conn._inFlightMsgs || 0);
                const runMainHandler = () => Promise.race([
                    handleAllMessages(m, conn),
                    new Promise(r => setTimeout(r, 45000))
                ]);
                if (conn._inFlightMsgs >= 10) {
                    await runMainHandler().catch(() => {});
                } else {
                    conn._inFlightMsgs++;
                    runMainHandler()
                        .catch((err) => {
                            console.error('❌ خطأ في معالجة رسالة بالبوت الأساسي:', err?.message || err);
                        })
                        .finally(() => {
                            conn._inFlightMsgs = Math.max(0, (conn._inFlightMsgs || 1) - 1);
                        });
                }
            }
        } catch (err) {
            console.error('❌ خطأ في استقبال الرسائل وتوجيهها:', err);
        }
    });

    // 📥 تسجيل المجموعات فور انضمام البوت أو تحديثها لضمان وصول الأذكار والصلوات فوراً
    conn.ev.on('groups.upsert', async (groups) => {
        try {
            const { loadLocalDB, saveLocalDB } = await import('./core/database.js');
            const db = loadLocalDB();
            if (!db.knownGroups) db.knownGroups = [];
            let updated = false;
            for (const g of groups) {
                const gid = g.id;
                if (gid && gid.endsWith('@g.us') && !db.knownGroups.includes(gid)) {
                    db.knownGroups.push(gid);
                    updated = true;
                }
            }
            if (updated) saveLocalDB(db);
        } catch (_) {}
    });

    // 🔥 الترحيب التلقائي الذكي وتسجيل الجروب لأي عضو ينضم للجروب بشكل مباشر
    conn.ev.on('group-participants.update', async (update) => {
        try {
            if (update?.id && update.id.endsWith('@g.us')) {
                const { loadLocalDB, saveLocalDB } = await import('./core/database.js');
                const db = loadLocalDB();
                if (!db.knownGroups) db.knownGroups = [];
                if (!db.knownGroups.includes(update.id)) {
                    db.knownGroups.push(update.id);
                    saveLocalDB(db);
                }
            }

            // استدعاء ملف datels لتنفيذ دالة الترحيب الموحدة
            const datelsModule = await import('./plugins/datels.js');
            const handler = datelsModule.default || datelsModule;
            if (handler && typeof handler.participantsUpdate === 'function') {
                await handler.participantsUpdate(update, conn);
            }
        } catch (err) {
            console.error('❌ خطأ في تشغيل الترحيب التلقائي للجروب:', err);
        }
    });

    // 📩 متابعة طلبات الانضمام للجروبات لتسجيل آخر مسؤول قبل الركوستات
    conn.ev.on('group.join-request', async (update) => {
        try {
            const datelsModule = await import('./plugins/datels.js');
            const handler = datelsModule.default || datelsModule;
            if (handler && typeof handler.joinRequestUpdate === 'function') {
                await handler.joinRequestUpdate(update, conn);
            }
        } catch (_) {}
    });
}

// تشغيل البوت الأساسي لشادو (على السيرفر الرئيسي فقط لمنع تعارض اتصال الواتساب)
const isWorkerClusterNode = Boolean(process.env.NODE_ROLE === 'worker' || process.env.WORKER_ROLE === 'worker' || (process.env.WORKER_ID && process.env.WORKER_ID !== 'worker_main' && process.env.WORKER_ID !== 'main' && process.env.WORKER_ID !== 'worker_1'));
if (isWorkerClusterNode) {
    console.log(`\n============================================================`);
    console.log(`🤖 [Cluster Worker: ${process.env.WORKER_ID || 'worker'}] شغال كوحدة خادم إضافية لتشغيل وتوزيع البوتات الفرعية بنجاح!`);
    console.log(`============================================================\n`);
} else {
    startShadowBot();
}
