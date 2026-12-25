import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, makeCacheableSignalKeyStore, Browsers } from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'fs';
import dns from 'dns';
import path from 'path';
import { fileURLToPath } from 'url';
import { handleAllMessages } from '../handler.js';
import { recordMessageForAntiDelete, recordRevokeFromUpdate, recordRevokeFromDelete, recordOutgoingMessageForAntiDelete } from '../plugins/media-tools.js';
import { getBotLanguage, translateBotOutputText } from './lang.js';
import { getMsgTimestamp } from './points.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_ROOT = path.resolve(__dirname, '..');

const REGISTRY_FILE = path.join(BOT_ROOT, 'sub_bots.json');
const PRIMARY_REGISTRY_FILE = path.join(BOT_ROOT, 'sessions', 'sub_bots_registry.json');
const BACKUP_REGISTRY_FILE = path.join(BOT_ROOT, 'sessions', 'sub_bots_registry_backup.json');
const DELETED_BOTS_FILE = path.join(BOT_ROOT, 'sessions', 'deleted_sub_bots.json');
const SUB_BOTS_DIR = path.join(BOT_ROOT, 'sessions', 'sub_bots');

// 🗄️ مخزن مؤقت متوافق مع CacheStore في Baileys 7 للجلسات وإعادة المحاولات (بدون حزم إضافية)
export function createTtlCacheStore(ttlSeconds = 300, maxSize = 3000) {
    const map = new Map();
    const limit = Math.max(50, Number(maxSize) || 3000);
    const cleanup = () => {
        const now = Date.now();
        for (const [k, v] of map.entries()) {
            if (!v || v.exp <= now) map.delete(k);
        }
        while (map.size > limit) {
            map.delete(map.keys().next().value);
        }
    };
    return {
        get(key) {
            const entry = map.get(key);
            if (!entry) return undefined;
            if (entry.exp <= Date.now()) {
                map.delete(key);
                return undefined;
            }
            return entry.val;
        },
        set(key, val) {
            map.set(key, { val, exp: Date.now() + ttlSeconds * 1000 });
            cleanup();
        },
        del(key) {
            map.delete(key);
        },
        flushAll() {
            map.clear();
        },
        deleteByPrefix(prefix) {
            for (const k of map.keys()) {
                if (String(k).startsWith(prefix)) map.delete(k);
            }
        }
    };
}

// 🛡️ كتم ومعالجة أخطاء تشفير الجلسات (Bad MAC) للبوتات الفرعية تلقائياً (في الذاكرة والقرص بشكل غير حاجز للـ Event Loop)
if (!global._subbotBadMacHookInstalled) {
    global._subbotBadMacHookInstalled = true;
    const badMacCooldown = new Map();
    const _origErr = console.error;
    console.error = function (...args) {
        const text = args.map(a => (typeof a === 'string' ? a : (a?.stack || a?.message || ''))).join(' ');
        if (text.includes('Bad MAC') || text.includes('Failed to decrypt message with any known session') || text.includes('No matching sessions found')) {
            const match = text.match(/(\d{10,20})(?:_\d+)?\.\d+/);
            if (match && match[1]) {
                const brokenId = match[1];
                const now = Date.now();
                const lastClean = badMacCooldown.get(brokenId) || 0;
                if ((now - lastClean) >= 30000) {
                    badMacCooldown.set(brokenId, now);
                    if (badMacCooldown.size > 200) {
                        badMacCooldown.delete(badMacCooldown.keys().next().value);
                    }
                    try {
                        // 1. مسح الجلسة التالفة من كاش الرام فوراً في كل البوتات
                        if (global.conn?._signalKeyCache?.deleteByPrefix) {
                            global.conn._signalKeyCache.deleteByPrefix(`session.${brokenId}`);
                            global.conn._signalKeyCache.deleteByPrefix(`sender-key.${brokenId}`);
                        }
                        for (const item of activeSubBots.values()) {
                            if (item?.sock?._signalKeyCache?.deleteByPrefix) {
                                item.sock._signalKeyCache.deleteByPrefix(`session.${brokenId}`);
                                item.sock._signalKeyCache.deleteByPrefix(`sender-key.${brokenId}`);
                            }
                        }
                        // 2. مسح ملفات الجلسة التالفة من القرص بشكل غير متزامن لمنع تجميد السيرفر وارتفاع الـ CPU
                        (async () => {
                            try {
                                const mainDir = path.join(BOT_ROOT, 'session_data');
                                if (fs.existsSync(mainDir)) {
                                    const files = await fs.promises.readdir(mainDir).catch(() => []);
                                    for (const f of files) {
                                        if (f.startsWith(`session-${brokenId}`)) {
                                            await fs.promises.unlink(path.join(mainDir, f)).catch(() => {});
                                        }
                                    }
                                }
                                if (fs.existsSync(SUB_BOTS_DIR)) {
                                    const subDirs = await fs.promises.readdir(SUB_BOTS_DIR).catch(() => []);
                                    for (const sd of subDirs) {
                                        const subDirPath = path.join(SUB_BOTS_DIR, sd);
                                        const st = await fs.promises.stat(subDirPath).catch(() => null);
                                        if (st?.isDirectory()) {
                                            const files = await fs.promises.readdir(subDirPath).catch(() => []);
                                            for (const f of files) {
                                                if (f.startsWith(`session-${brokenId}`)) {
                                                    await fs.promises.unlink(path.join(subDirPath, f)).catch(() => {});
                                                }
                                            }
                                        }
                                    }
                                }
                            } catch (_) {}
                        })();
                    } catch (_) {}
                }
            }
            return;
        }
        _origErr.apply(console, args);
    };
}

// حفظ السوكيتات النشطة في الذاكرة
export const activeSubBots = new Map();
// حفظ جلسات طلب كود الاقتران النشطة لإمكانية إلغائها فورياً
export const activePairingSockets = new Map();
// تتبع أرقام البوتات قيد الإقلاع والاتصال لمنع تكرار فتح السوكيتات وتوفير الرام
const bootingPhones = new Set();
const bootingStartedAt = new Map();
const scheduledBootTimers = new Map();
const lastGroupSyncAt = new Map();
let lastInitSubBotsTime = 0;

function markBootingPhone(cleanPhone) {
    if (!cleanPhone) return;
    bootingPhones.add(cleanPhone);
    bootingStartedAt.set(cleanPhone, Date.now());
}

function clearBootingPhone(cleanPhone) {
    if (!cleanPhone) return;
    bootingPhones.delete(cleanPhone);
    bootingStartedAt.delete(cleanPhone);
}

/**
 * تنظيف وإغلاق سوكيت بوت فرعي بالكامل وتحرير ذاكرته فوراً لمنع تسريب الرام وتعارض 440
 */
export function safeDestroySocket(sock) {
    if (!sock) return;
    try { sock.ws?.removeAllListeners?.(); } catch (_) {}
    try { sock.ws?.terminate?.(); } catch (_) {}
    try { sock.ws?.close?.(); } catch (_) {}
    try { sock.ev?.removeAllListeners?.(); } catch (_) {}
    try { sock._signalKeyCache?.flushAll?.(); } catch (_) {}
    try { sock._msgRetryCounterCache?.flushAll?.(); } catch (_) {}
    try { sock._msgStore?.clear?.(); } catch (_) {}
    try { sock._processedMsgIds?.clear?.(); } catch (_) {}
}

/**
 * جدولة إعادة تشغيل بوت فرعي بتايمر واحد متتبع لمنع تداخل الـ Watchdog مع إعادة الاتصال
 */
function scheduleSubBotReconnect(cleanPhone, cfg, delayMs, mainConn = null) {
    if (!cleanPhone) return;
    if (scheduledBootTimers.has(cleanPhone)) {
        clearTimeout(scheduledBootTimers.get(cleanPhone));
        scheduledBootTimers.delete(cleanPhone);
    }
    const timer = setTimeout(() => {
        scheduledBootTimers.delete(cleanPhone);
        if (activeSubBots.has(cleanPhone) || bootingPhones.has(cleanPhone)) return;
        const reg = loadSubBotsRegistry() || {};
        const latestCfg = reg[cleanPhone] || cfg;
        if (latestCfg && latestCfg.status !== 'stopped' && latestCfg.status !== 'banned' && latestCfg.status !== 'loggedOut') {
            bootSubBot(cleanPhone, latestCfg, mainConn || global.conn).catch(e => console.error(e));
        }
    }, Math.max(500, Number(delayMs) || 3000));
    scheduledBootTimers.set(cleanPhone, timer);
}

/**
 * استرجاع جلسات التشفير تلقائياً عند فشل فك التشفير (CIPHERTEXT / Bad MAC) بعد فترات الخمول الطويلة
 */
export function recoverFromCiphertextDesync(sock, m, sessionDir, label = 'Bot') {
    try {
        if (!sock || m?.messageStubType !== 2) return;
        const now = Date.now();
        if (sock._lastCiphertextAt && (now - sock._lastCiphertextAt) > 120000) {
            sock._ciphertextFailCount = 0;
        }
        sock._lastCiphertextAt = now;
        sock._ciphertextFailCount = (sock._ciphertextFailCount || 0) + 1;

        const remoteJid = m?.key?.remoteJid || '';
        const peerJid = m?.key?.participant || m?.key?.participantAlt || remoteJid;
        const peerId = String(peerJid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');

        if (sock._signalKeyCache?.deleteByPrefix) {
            if (peerId) sock._signalKeyCache.deleteByPrefix(`session.${peerId}`);
            if (remoteJid.endsWith('@g.us')) {
                sock._signalKeyCache.deleteByPrefix(`sender-key.${remoteJid}`);
            }
        }

        if (sock._ciphertextFailCount >= 2 && sessionDir && fs.existsSync(sessionDir)) {
            try {
                const groupPrefix = remoteJid.endsWith('@g.us')
                    ? `sender-key-${remoteJid.replace(/:/g, '-')}--${peerId}`
                    : '';
                for (const f of fs.readdirSync(sessionDir)) {
                    if (
                        (peerId && f.startsWith(`session-${peerId}`)) ||
                        (groupPrefix && f.startsWith(groupPrefix))
                    ) {
                        try { fs.unlinkSync(path.join(sessionDir, f)); } catch (_) {}
                    }
                }
            } catch (_) {}
        }

        if (sock._ciphertextFailCount >= 5) {
            if (typeof sock.uploadPreKeysToServerIfRequired === 'function') {
                sock.uploadPreKeysToServerIfRequired().catch(() => {});
            }
        }

        if (sock._ciphertextFailCount >= 10) {
            sock._ciphertextFailCount = 0;
            console.warn(`🔄 [${label}] تكرار فشل فك التشفير بعد الخمول، جاري إنعاش السوكيت لاستعادة الاستقبال...`);
            try { sock.ws?.terminate?.(); } catch (_) {}
            try { sock.end?.(new Error('Recovering from repeated CIPHERTEXT desync')); } catch (_) {}
        }
    } catch (_) {}
}

/**
 * فحص حقيقي ثنائي الاتجاه (إرسال واستقبال Ping عبر IQ) لاكتشاف السوكيت الشبح (Zombie WebSocket)
 */
export async function checkAndRecoverZombieSocket(sock, label = 'Bot', onZombieDetected = null) {
    if (!sock || !sock.user?.id) return false;
    const now = Date.now();
    const isWsOpen = sock.ws?.isOpen === true;
    if (!isWsOpen) {
        if (typeof onZombieDetected === 'function') await onZombieDetected('ws_not_open');
        return false;
    }

    // تحديث PreKeys كل 6 ساعات للحفاظ على قدرة استلام الرسائل الجديدة بعد الخمول الطويل
    if (!sock._lastPreKeyRefreshAt) sock._lastPreKeyRefreshAt = sock.connectedAt || now;
    if ((now - sock._lastPreKeyRefreshAt) > 6 * 60 * 60 * 1000) {
        sock._lastPreKeyRefreshAt = now;
        if (typeof sock.uploadPreKeysToServerIfRequired === 'function') {
            sock.uploadPreKeysToServerIfRequired().catch(() => {});
        }
    }

    try {
        if (typeof sock.query === 'function') {
            await Promise.race([
                sock.query({
                    tag: 'iq',
                    attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' },
                    content: [{ tag: 'ping', attrs: {} }]
                }),
                new Promise((_, reject) => setTimeout(() => reject(new Error('IQ ping timeout')), 12000))
            ]);
            sock._pingMissCount = 0;
            sock._lastPingOkAt = Date.now();
        }
        if (typeof sock.sendPresenceUpdate === 'function') {
            await Promise.race([
                sock.sendPresenceUpdate('available'),
                new Promise((resolve) => setTimeout(resolve, 4000))
            ]).catch(() => {});
        }
        return true;
    } catch (err) {
        sock._pingMissCount = (sock._pingMissCount || 0) + 1;
        const staleMs = now - (sock._lastInboundAt || sock.connectedAt || now);
        if (sock._pingMissCount >= 2 || staleMs > 10 * 60 * 1000) {
            console.warn(`🩺 [${label}] رصد اتصال معلق (Zombie Socket: ${err?.message || 'ping failed'})، جاري إنعاش السوكيت فوراً...`);
            try { sock.ws?.terminate?.(); } catch (_) {}
            try { sock.end?.(new Error('Zombie socket IQ ping timeout')); } catch (_) {}
            if (typeof onZombieDetected === 'function') await onZombieDetected('ping_timeout');
            return false;
        }
        return true;
    }
}
// تتبع إشعارات التفعيل المرسلة لمنع تكرار رسالة النجاح نهائياً
const sentSubBotActivationPhones = new Set();
// تتبع الرسائل المرسلة من البوتات الفرعية لتجنب اللوب
export const subBotSentMsgIds = new Set();
global.subBotSentMsgIds = subBotSentMsgIds;
const subBot401Attempts = new Map();
const subBotFailures = new Map();

/**
 * 🧹 (معطّل تلقائياً) كانت تُستخدم لمرة واحدة فقط في ديسمبر 2026؛ الآن محمية حتى لا تمسح البوتات الشغالة بعد أي تحديث
 */
export function applyGlobalCleanSlate() {
    return;
}

/**
 * 🗑️ حذف بوت ميت أو مسجل خروج نهائياً من السيرفر والسحابة ولوحة الأدمن
 */
export function purgeDeadSubBot(cleanPhone, sessionDirOverride = null) {
    const clean = cleanPhoneNumber(cleanPhone) || cleanPhone;
    if (!clean) return;
    bootingPhones.delete(clean);
    activeSubBots.delete(clean);
    subBotFailures.delete(clean);
    subBot401Attempts.delete(clean);
    try {
        const reg = loadSubBotsRegistry() || {};
        if (reg[clean]) {
            delete reg[clean];
            saveSubBotsRegistry(reg);
        }
    } catch (_) {}
    try {
        const sDir = sessionDirOverride || path.join(SUB_BOTS_DIR, clean);
        if (fs.existsSync(sDir)) {
            fs.rmSync(sDir, { recursive: true, force: true });
        }
    } catch (_) {}
    if (typeof global.onSubBotRemovedForBridge === 'function') {
        try { global.onSubBotRemovedForBridge(clean); } catch (_) {}
    }
}

let _deletedCache = { sig: '', set: null };
let _registryCache = { sig: '', at: 0, data: null };

function getFileMtimeMs(fp) {
    try { return fs.statSync(fp).mtimeMs || 0; } catch (_) { return 0; }
}

export function invalidateSubBotsRegistryCache() {
    _registryCache = { sig: '', at: 0, data: null };
}

/**
 * تحميل قائمة أرقام البوتات المحذوفة نهائياً لمنع استرجاعها بعد التحديثات
 */
export function loadDeletedSubBots() {
    const sig = `${DELETED_BOTS_FILE}|${getFileMtimeMs(DELETED_BOTS_FILE)}`;
    if (_deletedCache.set && _deletedCache.sig === sig) {
        return new Set(_deletedCache.set);
    }
    let result = new Set();
    try {
        if (fs.existsSync(DELETED_BOTS_FILE)) {
            const content = fs.readFileSync(DELETED_BOTS_FILE, 'utf8').trim();
            if (content && content !== '[]') {
                const arr = JSON.parse(content);
                if (Array.isArray(arr)) {
                    result = new Set(arr.map(p => cleanPhoneNumber(p)).filter(Boolean));
                }
            }
        }
    } catch (_) {}
    _deletedCache = { sig, set: result };
    return new Set(result);
}

/**
 * تسجيل رقم بوت فرعي في قائمة المحذوفات الدائمة
 */
export function recordDeletedSubBot(phone) {
    const clean = cleanPhoneNumber(phone);
    if (!clean) return;
    try {
        const deleted = loadDeletedSubBots();
        deleted.add(clean);
        const dir = path.dirname(DELETED_BOTS_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(DELETED_BOTS_FILE, JSON.stringify([...deleted], null, 2), 'utf8');
        _deletedCache = { sig: `${DELETED_BOTS_FILE}|${getFileMtimeMs(DELETED_BOTS_FILE)}`, set: new Set(deleted) };
        invalidateSubBotsRegistryCache();
    } catch (e) {
        console.error('❌ خطأ في تسجيل البوت المحذوف:', e?.message || e);
    }
}

/**
 * إزالة رقم بوت من قائمة المحذوفات عند قيام صاحبه بإعادة تنصيبه من جديد
 */
export function unmarkDeletedSubBot(phone) {
    const clean = cleanPhoneNumber(phone);
    if (!clean) return;
    try {
        const deleted = loadDeletedSubBots();
        if (deleted.has(clean)) {
            deleted.delete(clean);
            const dir = path.dirname(DELETED_BOTS_FILE);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(DELETED_BOTS_FILE, JSON.stringify([...deleted], null, 2), 'utf8');
            _deletedCache = { sig: `${DELETED_BOTS_FILE}|${getFileMtimeMs(DELETED_BOTS_FILE)}`, set: new Set(deleted) };
            invalidateSubBotsRegistryCache();
        }
    } catch (_) {}
}

/**
 * تحميل سجل البوتات الفرعية مع الحماية من استرجاع البوتات المحذوفة (وكاش خفيف بالذاكرة لتخفيف الضغط عن القرص)
 */
export function loadSubBotsRegistry() {
    const now = Date.now();
    if (_registryCache.data && (now - _registryCache.at) < 3000) {
        return _registryCache.data;
    }
    const sig = `${getFileMtimeMs(PRIMARY_REGISTRY_FILE)}|${getFileMtimeMs(REGISTRY_FILE)}|${getFileMtimeMs(DELETED_BOTS_FILE)}`;
    if (_registryCache.data && _registryCache.sig === sig) {
        _registryCache.at = now;
        return _registryCache.data;
    }

    let registry = {};
    const deletedList = loadDeletedSubBots();

    try {
        // 1. القراءة أولاً من السجل الأساسي المحمي في مجلد sessions
        if (fs.existsSync(PRIMARY_REGISTRY_FILE)) {
            try {
                const pContent = fs.readFileSync(PRIMARY_REGISTRY_FILE, 'utf8').trim();
                if (pContent && pContent !== '{}') {
                    registry = JSON.parse(pContent) || {};
                }
            } catch (_) {}
        }

        // 2. فحص النسخة الاحتياطية في حال كان السجل الأساسي فارغاً
        if (Object.keys(registry).length === 0 && fs.existsSync(BACKUP_REGISTRY_FILE)) {
            try {
                const bContent = fs.readFileSync(BACKUP_REGISTRY_FILE, 'utf8').trim();
                if (bContent && bContent !== '{}') {
                    const data = JSON.parse(bContent);
                    if (data && typeof data === 'object') {
                        for (const [p, cfg] of Object.entries(data)) {
                            if (!registry[p]) registry[p] = cfg;
                        }
                    }
                }
            } catch (_) {}
        }

        // 3. فحص ملف sub_bots.json الخارجي
        if (fs.existsSync(REGISTRY_FILE)) {
            const content = fs.readFileSync(REGISTRY_FILE, 'utf8').trim();
            if (content && content !== '{}') {
                try {
                    const rData = JSON.parse(content);
                    if (rData && typeof rData === 'object') {
                        for (const [p, cfg] of Object.entries(rData)) {
                            if (!registry[p]) registry[p] = cfg;
                        }
                    }
                } catch (_) {}
            }
        }

        // 🔄 فحص مجلدات الجلسات الفعلية لاسترجاع البوتات غير المحذوفة فقط
        if (fs.existsSync(SUB_BOTS_DIR)) {
            let foundAny = false;
            try {
                const dirs = fs.readdirSync(SUB_BOTS_DIR);
                for (const d of dirs) {
                    const cleanD = cleanPhoneNumber(d) || d;
                    // إذا كان البوت محذوفاً نهائياً، لا نسترجعه في السجل
                    if (deletedList.has(cleanD)) {
                        continue;
                    }

                    const cfgFile = path.join(SUB_BOTS_DIR, d, 'config.json');
                    const credsFile = path.join(SUB_BOTS_DIR, d, 'creds.json');
                    if (fs.existsSync(credsFile)) {
                        let cfg = null;
                        if (fs.existsSync(cfgFile)) {
                            try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch (_) {}
                        }
                        if (!cfg || !cfg.phone) {
                            const regExisting = registry[cleanD] || {};
                            cfg = {
                                phone: cleanD,
                                botName: (regExisting.botName && regExisting.botName !== 'بوت فرعي') ? regExisting.botName : (cfg?.botName || 'بوت فرعي'),
                                callName: (regExisting.callName && regExisting.callName !== 'فرعي') ? regExisting.callName : (cfg?.callName || 'فرعي'),
                                gender: cfg?.gender || regExisting.gender || 'male',
                                personality: cfg?.personality || regExisting.personality || 'respectful',
                                adminPhone: cfg?.adminPhone || regExisting.adminPhone || '201129249396',
                                adminLid: cfg?.adminLid || regExisting.adminLid || '194961618301016',
                                adminJid: '201129249396@s.whatsapp.net',
                                adminNumbers: ['201129249396', '01129249396', '194961618301016'],
                                subHajjUsers: ['201129249396', '01129249396', '194961618301016'],
                                bannedUsers: [],
                                status: 'active',
                                installedAt: new Date().toISOString()
                            };
                            try { fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), 'utf8'); } catch (_) {}
                        }
                        if (!registry[cleanD] || !registry[cleanD].phone) {
                            registry[cleanD] = cfg;
                            foundAny = true;
                        }
                    }
                }
            } catch (_) {}
            if (foundAny) {
                saveSubBotsRegistry(registry);
            }
        }
    } catch (e) {
        console.error('❌ خطأ في قراءة سجل البوتات الفرعية:', e?.message || e);
    }
    _registryCache = {
        sig: `${getFileMtimeMs(PRIMARY_REGISTRY_FILE)}|${getFileMtimeMs(REGISTRY_FILE)}|${getFileMtimeMs(DELETED_BOTS_FILE)}`,
        at: Date.now(),
        data: registry
    };
    return registry;
}

/**
 * حساب عدد البوتات الفرعية الشغالة حالياً (الحد الأقصى 60 لتخفيف الحمل)
 */
export function getWorkingSubBotsCount(excludePhone = null) {
    const excludeClean = excludePhone ? cleanPhoneNumber(excludePhone) : '';
    const working = new Set();
    try {
        for (const p of activeSubBots.keys()) {
            const c = cleanPhoneNumber(p);
            if (c) working.add(c);
        }
        for (const p of activePairingSockets.keys()) {
            const c = cleanPhoneNumber(p);
            if (c) working.add(c);
        }
        const reg = loadSubBotsRegistry() || {};
        for (const [p, cfg] of Object.entries(reg)) {
            const c = cleanPhoneNumber(p || cfg?.phone);
            if (c && cfg && cfg.status === 'active') {
                working.add(c);
            }
        }
        if (excludeClean) working.delete(excludeClean);
    } catch (_) {}
    return working.size;
}

/**
 * حفظ سجل البوتات الفرعية مع إنشاء نسخة احتياطية في مجلد الجلسات المحمي من التحديثات
 * وتصفية أي أرقام محذوفة نهائياً
 */
export function saveSubBotsRegistry(data) {
    try {
        const cleanData = {};
        if (data && typeof data === 'object') {
            for (const [p, cfg] of Object.entries(data)) {
                const cleanP = cleanPhoneNumber(p) || p;
                if (cleanP && cfg && typeof cfg === 'object') {
                    cleanData[cleanP] = cfg;
                }
            }
        }

        const sessionsDir = path.join(BOT_ROOT, 'sessions');
        if (!fs.existsSync(sessionsDir)) fs.mkdirSync(sessionsDir, { recursive: true });

        fs.writeFileSync(PRIMARY_REGISTRY_FILE, JSON.stringify(cleanData, null, 2), 'utf8');
        fs.writeFileSync(BACKUP_REGISTRY_FILE, JSON.stringify(cleanData, null, 2), 'utf8');
        fs.writeFileSync(REGISTRY_FILE, JSON.stringify(cleanData, null, 2), 'utf8');
        _registryCache = {
            sig: `${getFileMtimeMs(PRIMARY_REGISTRY_FILE)}|${getFileMtimeMs(REGISTRY_FILE)}|${getFileMtimeMs(DELETED_BOTS_FILE)}`,
            at: Date.now(),
            data: cleanData
        };
        return true;
    } catch (e) {
        console.error('❌ خطأ في حفظ سجل البوتات الفرعية:', e?.message || e);
        return false;
    }
}

const SAVED_PROFILES_FILE = path.join(BOT_ROOT, 'sub_bots_saved.json');

/**
 * تحميل إعدادات البوتات المحفوظة لأصحابها
 */
export function loadSavedBotProfiles() {
    try {
        if (fs.existsSync(SAVED_PROFILES_FILE)) {
            const content = fs.readFileSync(SAVED_PROFILES_FILE, 'utf8').trim();
            if (content && content !== '{}') {
                return JSON.parse(content);
            }
        }
        const backupFile = path.join(BOT_ROOT, 'sessions', 'sub_bots_saved_backup.json');
        if (fs.existsSync(backupFile)) {
            return JSON.parse(fs.readFileSync(backupFile, 'utf8'));
        }
    } catch (e) {
        console.error('❌ خطأ في قراءة إعدادات البوتات المحفوظة:', e?.message || e);
    }
    return {};
}

/**
 * حفظ إعدادات البوت برقم صاحبه للحفاظ على الخصوصية وإمكانية الاسترجاع
 */
export function saveSavedBotProfile(phone, profile) {
    if (!phone) return;
    try {
        const cleanP = cleanPhoneNumber(phone) || String(phone).replace(/[^0-9]/g, '');
        if (!cleanP) return;
        const data = loadSavedBotProfiles();
        data[cleanP] = {
            ...profile,
            updatedAt: Date.now()
        };
        fs.writeFileSync(SAVED_PROFILES_FILE, JSON.stringify(data, null, 2), 'utf8');
        try {
            const backupDir = path.join(BOT_ROOT, 'sessions');
            if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
            const backupFile = path.join(backupDir, 'sub_bots_saved_backup.json');
            fs.writeFileSync(backupFile, JSON.stringify(data, null, 2), 'utf8');
        } catch (_) {}
        return true;
    } catch (e) {
        console.error('❌ خطأ في حفظ إعدادات البوت المحفوظ:', e?.message || e);
        return false;
    }
}

/**
 * حذف إعدادات البوت المحفوظ للمستخدم
 */
export function removeSavedBotProfile(phone) {
    if (!phone) return;
    try {
        const cleanP = cleanPhoneNumber(phone) || String(phone).replace(/[^0-9]/g, '');
        if (!cleanP) return;
        const data = loadSavedBotProfiles();
        if (data[cleanP]) {
            delete data[cleanP];
            fs.writeFileSync(SAVED_PROFILES_FILE, JSON.stringify(data, null, 2), 'utf8');
        }
    } catch (_) {}
}

/**
 * تنظيف رقم الهاتف وإبقاؤه أرقاماً فقط مع تحويل الأرقام المحلية للدولية
 */
export function cleanPhoneNumber(phone) {
    if (!phone) return '';
    let str = String(phone);
    const arabicDigits = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
    const persianDigits = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
    for (let i = 0; i < 10; i++) {
        str = str.replaceAll(arabicDigits[i], String(i)).replaceAll(persianDigits[i], String(i));
    }
    let clean = str.replace(/[^0-9]/g, '');
    if (clean.startsWith('00')) clean = clean.substring(2);
    // معالجة خطأ كتابة +20 مع صفر البداية (مثل 20010... -> 2010...)
    if (clean.startsWith('2001') && clean.length === 13) {
        clean = '20' + clean.substring(3);
    }
    // تحويل أرقام مصر المحلية 010/011/012/015 المكونة من 11 رقماً تلقائياً إلى 201...
    if (clean.startsWith('01') && clean.length === 11) {
        clean = '20' + clean.substring(1);
    }
    return clean;
}

/**
 * استخراج الرقم المجرد من JID أو LID
 */
export function getCleanNumber(jid) {
    if (!jid) return '';
    return String(jid).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

/**
 * توحيد صيغة المذكر والمؤنث لجميع الردود والألعاب وأوامر الحج للبوت الأنثى
 */
export function formatGenderText(text) {
    if (!text || typeof text !== 'string') return text;
    return text
        // الألقاب والمناداة العامة
        .replace(/يا فنانة/g, 'يا فنان/ة')
        .replace(/يا فنان\b/g, 'يا فنان/ة')
        .replace(/يا نجمة/g, 'يا نجم/ة')
        .replace(/يا نجم\b/g, 'يا نجم/ة')
        .replace(/يا بطلة/g, 'يا بطل/ة')
        .replace(/يا بطل\b/g, 'يا بطل/ة')
        .replace(/يا غالية/g, 'يا غالي/ة')
        .replace(/يا غالي\b/g, 'يا غالي/ة')
        .replace(/يا وحش/g, 'يا وحش/ة')
        .replace(/يا لاعب/g, 'يا لاعب/ة')
        .replace(/فائز/g, 'فائز/ة')
        .replace(/خاسر/g, 'خاسر/ة')
        .replace(/عضو/g, 'عضو/ة')
        .replace(/مشرف/g, 'مشرف/ة')
        .replace(/ادمن/g, 'ادمن/ة')
        
        // التحيات والأوامر والخدمة
        .replace(/اتفضل يا حبيبي اامر/g, 'اتفضل/ي يا حبيبي/حبيبتي اؤمر/ي')
        .replace(/اتفضلي يا حبيبتي اؤمري/g, 'اتفضل/ي يا حبيبي/حبيبتي اؤمر/ي')
        .replace(/اتفضل يا فنان/g, 'اتفضل/ي يا فنان/ة')
        .replace(/اتفضلي يا فنانة/g, 'اتفضل/ي يا فنان/ة')
        .replace(/تحت امرك يا فنان/g, 'تحت أمرك يا فنان/ة')
        .replace(/تحت امرك يا فنانة/g, 'تحت أمرك يا فنان/ة')
        .replace(/مبروك يا فنان/g, 'مبروك يا فنان/ة')
        .replace(/مبروك يا بطل/g, 'مبروك يا بطل/ة')
        .replace(/عاش يا وحش/g, 'عاش يا وحش/ة')
        .replace(/يا حبيبي/g, 'يا حبيبي/حبيبتي')
        .replace(/يا حبيبتي/g, 'يا حبيبي/حبيبتي')

        // أوامر ورتب وصلاحيات الحج للمؤنث (ولد وبنت معاً)
        .replace(/يا حج\b/g, 'يا حج/ة')
        .replace(/يا حاجة\b/g, 'يا حج/ة')
        .replace(/بابا الحج/g, 'بابا/ماما الحج/ة')
        .replace(/حج أساسي/g, 'حج/ة أساسي/ة')
        .replace(/حج اساسي/g, 'حج/ة أساسي/ة')
        .replace(/حج مساعد/g, 'حج/ة مساعد/ة')
        .replace(/رتبة الحج/g, 'رتبة الحج/ة')
        .replace(/صاحب البوت/g, 'صاحب/ة البوت')
        .replace(/مالك البوت/g, 'مالك/ة البوت')
        .replace(/يقدر ينيم ويصحي البوت ويأمره بأي أمر/g, 'يقدر/تقدر ينيم/تنيم ويصحي/تصحي البوت ويأمره/تأمره بأي أمر')
        .replace(/يقدر ينيم البوت/g, 'يقدر/تقدر ينيم/تنيم البوت')
        .replace(/سحب صلاحياته/g, 'سحب صلاحياته/صلاحياتها')
        .replace(/مرفوع حج/g, 'مرفوع/ة حج/ة')
        .replace(/مسجلاً كحج/g, 'مسجلاً/مسجلة كحج/ة')
        .replace(/عشان انت الحج بس/g, 'عشان انت/ي الحج/ة بس')
        .replace(/حبيبي يا بابا الحج/g, 'حبيبي/حبيبتي يا بابا/ماما الحج/ة')
        .replace(/حبيبي ونور عيني يابا/g, 'حبيبي/حبيبتي ونور عيني يابا/ياما')
        .replace(/حبيبتي ونور عيني يا بابا/g, 'حبيبي/حبيبتي ونور عيني يابا/ياما')
        .replace(/انت عمي بس ابويا/g, 'انت/ي عمي/عمتي بس ابويا/امي')
        .replace(/ابوك مين يا حبيبي؟/g, 'ابوك/امك مين يا حبيبي/حبيبتي؟')
        .replace(/ابويا هو/g, 'ابويا/امي هو')
        .replace(/مقدرش ازعل من بابا الحج/g, 'مقدرش ازعل من بابا/ماما الحج/ة')
        .replace(/مقدرش ازعل من حبايب بابا الحج/g, 'مقدرش ازعل من حبايب بابا/ماما الحج/ة');
}

let cachedBaileysVersion = null;
let cachedBaileysVersionAt = 0;
async function getCachedBaileysVersion() {
    if (cachedBaileysVersion && (Date.now() - cachedBaileysVersionAt) < 30 * 60 * 1000) {
        return cachedBaileysVersion;
    }
    try {
        const waWeb = await fetchLatestWaWebVersion();
        if (waWeb?.version && waWeb?.isLatest) {
            cachedBaileysVersion = waWeb.version;
            cachedBaileysVersionAt = Date.now();
            return cachedBaileysVersion;
        }
    } catch (_) {}
    try {
        const { version } = await fetchLatestBaileysVersion();
        if (version) {
            cachedBaileysVersion = version;
            cachedBaileysVersionAt = Date.now();
            return cachedBaileysVersion;
        }
    } catch (_) {}
    cachedBaileysVersion = [2, 3000, 1056616254];
    cachedBaileysVersionAt = Date.now();
    return cachedBaileysVersion;
}

/**
 * إعداد سوكيت بوت فرعي مع تطبيق معايير الأمان ومكافحة الحظر
 */
async function createSubBotSocket(phone, sessionDir) {
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const version = await getCachedBaileysVersion();

    const signalKeyCache = createTtlCacheStore(60, 75);
    const msgRetryCounterCache = createTtlCacheStore(90, 30);
    const sharedSilentLogger = global.__shadowSilentLogger || (global.__shadowSilentLogger = pino({ level: 'silent', enabled: false }));

    const sock = makeWASocket({
        version,
        logger: sharedSilentLogger,
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, sharedSilentLogger, signalKeyCache)
        },
        msgRetryCounterCache,
        enableAutoSessionRecreation: true,
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        syncFullHistory: false,
        fireInitQueries: false,
        shouldSyncHistoryMessage: () => false,
        shouldIgnoreJid: (jid) => !jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast'),
        defaultQueryTimeoutMs: 25000,
        connectTimeoutMs: 25000,
        keepAliveIntervalMs: 20000,
        qrTimeout: 60000,
        retryRequestDelayMs: 250,
        maxMsgRetryCount: 3,
        // 🛑 إرجاع undefined عند عدم توفر الرسالة لمنع بايلز من إرسال رسائل فارغة أو نقط (. / conversation: '') عند طلب retry
        getMessage: async (key) => {
            // الرجوع لكاش الرسائل المشترك أولاً، ثم للكاش الخاص بالبوت الفرعي
            if (key?.id) {
                if (global.mainMsgStore && global.mainMsgStore.has(key.id)) return global.mainMsgStore.get(key.id);
                if (sock._msgStore && sock._msgStore.has(key.id)) return sock._msgStore.get(key.id);
            }
            return undefined;
        }
    });
    sock._signalKeyCache = signalKeyCache;
    sock._msgRetryCounterCache = msgRetryCounterCache;

    // تتبع وتفادي تكرار ردود البوت على رسائله
    const originalSendMessage = sock.sendMessage.bind(sock);
    sock.sendMessage = async (...args) => {
        try {
            // 🛑 فلتر أمني صارم: منع إرسال أي رسالة فارغة أو نقط لوحدها (. أو .. إلخ) من البوت الفرعي
            if (args[1] && typeof args[1] === 'object') {
                if (args[1].text !== undefined) {
                    if (typeof args[1].text !== 'string') {
                        args[1].text = String(args[1].text || '');
                    }
                    const cleanText = args[1].text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
                    if (!cleanText || /^\.+$/.test(cleanText)) {
                        console.warn(`🛑 [Sub-Bot Filter] تم منع إرسال رسالة فارغة أو نقط فاضية تلقائياً: "${args[1].text}"`);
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

            // توحيد صيغة المذكر والمؤنث لجميع ردود وألعاب وأوامر البوت الأنثى تلقائياً
            if (sock.gender === 'female' || sock.subBotConfig?.gender === 'female') {
                if (args[1] && typeof args[1] === 'object') {
                    if (typeof args[1].text === 'string') {
                        args[1].text = formatGenderText(args[1].text);
                    }
                    if (typeof args[1].caption === 'string') {
                        args[1].caption = formatGenderText(args[1].caption);
                    }
                }
            }
            // 🌍 ترجمة تلقائية لردود البوت الفرعي إذا قام مالكه بتغيير لغة البوت لغير العربية
            const subLang = getBotLanguage(sock);
            if (subLang.code !== 'ar' && args[1] && typeof args[1] === 'object' && !args[1].react && !args[1].delete) {
                if (typeof args[1].text === 'string' && args[1].text.trim()) {
                    args[1] = { ...args[1], text: await translateBotOutputText(args[1].text, subLang.code) };
                } else if (typeof args[1].caption === 'string' && args[1].caption.trim()) {
                    args[1] = { ...args[1], caption: await translateBotOutputText(args[1].caption, subLang.code) };
                } else if (args[1].poll?.name) {
                    const trName = await translateBotOutputText(args[1].poll.name, subLang.code);
                    args[1] = { ...args[1], poll: { ...args[1].poll, name: trName } };
                }
            }

            // 🛡️ تشديد أمان واتساب للبوت الفرعي: محاكاة الكتابة البشرية مع مهلة قصيرة لمنع تعليق الردود
            const targetJid = args[0];
            if (targetJid && typeof targetJid === 'string' && !targetJid.includes('status@broadcast')) {
                try {
                    await Promise.race([
                        sock.sendPresenceUpdate('composing', targetJid).catch(() => {}),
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
                    sock.sendPresenceUpdate('paused', targetJid).catch(() => {});
                }
            } catch (_) {}
            if (res?.key?.id) {
                recordOutgoingMessageForAntiDelete(res, sock, args[0], args[1]);
                subBotSentMsgIds.add(res.key.id);
                sock.sentMsgIds = sock.sentMsgIds || new Set();
                sock.sentMsgIds.add(res.key.id);
                setTimeout(() => {
                    subBotSentMsgIds.delete(res.key.id);
                    sock.sentMsgIds?.delete(res.key.id);
                }, 120000);
            }
            return res;
        } catch (e) {
            console.error(`❌ خطأ إرسال رسالة في البوت الفرعي (+${phone}):`, e?.message || e);
            throw e;
        }
    };

    // تأمين الكاشات المستقلة للبوت الفرعي
    sock.football = {};
    sock.obito = {};
    sock.scramble = {};
    sock.movies = {};
    sock.gameSolo = {};
    sock.game = {};
    sock.bakasa = {};
    sock.sarahaGames = {};
    sock.pmUsers = new Set();
    sock._msgStore = new Map(); // كاش رسائل البوت الفرعي لدعم media retry

    return { sock, state, saveCreds };
}

/**
 * مزامنة وتثبيت الـ LID الخاص برقم الحج في إعدادات البوت الفرعي والسجل وقاعدة البيانات
 */
function syncResolvedAdminLid(cleanPhone, cleanAdmin, detectedLid, cfgObj, sessionDir, sock = null) {
    const cLid = String(detectedLid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    const cAdmin = cleanPhoneNumber(cleanAdmin) || String(cleanAdmin || '').replace(/[^0-9]/g, '');
    if (!cLid || !cfgObj) return '';

    const adminLocal = (cAdmin.startsWith('201') && cAdmin.length === 12) ? ('01' + cAdmin.slice(2)) : '';
    cfgObj.adminLid = cLid;
    if (!Array.isArray(cfgObj.adminNumbers)) cfgObj.adminNumbers = [];
    if (!Array.isArray(cfgObj.subMainHajjUsers)) cfgObj.subMainHajjUsers = [];
    if (!Array.isArray(cfgObj.subHajjUsers)) cfgObj.subHajjUsers = [];

    const toAdd = [cAdmin, adminLocal, cLid, `${cLid}@lid`, cAdmin ? `${cAdmin}@s.whatsapp.net` : ''].filter(Boolean);
    for (const val of toAdd) {
        if (!cfgObj.adminNumbers.includes(val)) cfgObj.adminNumbers.push(val);
        if (!cfgObj.subMainHajjUsers.includes(val)) cfgObj.subMainHajjUsers.push(val);
        if (!cfgObj.subHajjUsers.includes(val)) cfgObj.subHajjUsers.push(val);
    }

    if (sock) sock.subBotConfig = cfgObj;
    const cleanP = cleanPhoneNumber(cleanPhone) || cleanPhone;
    if (cleanP && activeSubBots.has(cleanP)) {
        const active = activeSubBots.get(cleanP);
        if (active) {
            active.cfg = cfgObj;
            if (active.sock) active.sock.subBotConfig = cfgObj;
        }
    }

    if (sessionDir && fs.existsSync(sessionDir)) {
        try { fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify(cfgObj, null, 2), 'utf8'); } catch (_) {}
    }

    if (cleanP) {
        try {
            const reg = loadSubBotsRegistry() || {};
            if (reg[cleanP]) {
                reg[cleanP].adminPhone = cAdmin || reg[cleanP].adminPhone;
                reg[cleanP].adminLid = cLid;
                reg[cleanP].adminNumbers = cfgObj.adminNumbers;
                reg[cleanP].subMainHajjUsers = cfgObj.subMainHajjUsers;
                reg[cleanP].subHajjUsers = cfgObj.subHajjUsers;
                saveSubBotsRegistry(reg);
            }
        } catch (_) {}
    }

    if (cAdmin && cLid) {
        try {
            const dbPath = path.join(BOT_ROOT, 'scramble_db.json');
            if (fs.existsSync(dbPath)) {
                const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
                if (!db.lidMap) db.lidMap = {};
                if (db.lidMap[cAdmin] !== cLid || db.lidMap[cLid] !== cAdmin) {
                    db.lidMap[cAdmin] = cLid;
                    db.lidMap[cLid] = cAdmin;
                    fs.writeFileSync(dbPath, JSON.stringify(db, null, 2), 'utf8');
                }
            }
        } catch (_) {}
    }

    if (typeof global.onSubBotConfigUpdatedForBridge === 'function' && cleanP) {
        try { global.onSubBotConfigUpdatedForBridge(cleanP, cfgObj, sessionDir); } catch (_) {}
    }
    return cLid;
}

/**
 * استخراج الـ LID التلقائي لرقم الحج المخصص عبر قاعدة البيانات أو السوكيت (getLIDForPN / onWhatsApp)
 */
async function resolveAndSyncAdminLid(sock, cleanPhone, cfgObj, sessionDir, timeoutMs = 4000) {
    try {
        const cleanAdmin = cleanPhoneNumber(cfgObj?.adminPhone) || String(cfgObj?.adminPhone || '').replace(/[^0-9]/g, '');
        if (!cleanAdmin) return '';
        if (cfgObj?.adminLid) {
            return syncResolvedAdminLid(cleanPhone, cleanAdmin, cfgObj.adminLid, cfgObj, sessionDir, sock);
        }
        if (cleanAdmin === '201129249396') {
            return syncResolvedAdminLid(cleanPhone, cleanAdmin, '194961618301016', cfgObj, sessionDir, sock);
        }

        // 1. فحص سريع من lidMap المحلي
        try {
            const dbPath = path.join(BOT_ROOT, 'scramble_db.json');
            if (fs.existsSync(dbPath)) {
                const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
                if (db?.lidMap?.[cleanAdmin]) {
                    return syncResolvedAdminLid(cleanPhone, cleanAdmin, db.lidMap[cleanAdmin], cfgObj, sessionDir, sock);
                }
            }
        } catch (_) {}

        if (!sock || cleanAdmin.length > 13) return '';

        // 2. فحص signalRepository.lidMapping.getLIDForPN
        try {
            if (sock.signalRepository?.lidMapping?.getLIDForPN) {
                const lidVal = await sock.signalRepository.lidMapping.getLIDForPN(`${cleanAdmin}@s.whatsapp.net`);
                if (lidVal) {
                    return syncResolvedAdminLid(cleanPhone, cleanAdmin, lidVal, cfgObj, sessionDir, sock);
                }
            }
        } catch (_) {}

        // 3. فحص مباشر من واتساب (sock.onWhatsApp) بمهلة محددة
        if (typeof sock.onWhatsApp === 'function') {
            const waCheck = await Promise.race([
                sock.onWhatsApp(`${cleanAdmin}@s.whatsapp.net`).catch(() => null),
                new Promise(resolve => setTimeout(() => resolve(null), timeoutMs))
            ]);
            const detected = waCheck?.[0]?.lid;
            if (detected) {
                return syncResolvedAdminLid(cleanPhone, cleanAdmin, detected, cfgObj, sessionDir, sock);
            }
        }
    } catch (_) {}
    return '';
}

/**
 * ربط مستمعات الرسائل والأحداث بالسوكيت النشط فوراً دون إغلاقه أو إعادة فتحه (سرعة فائقة 0ms)
 */
export function attachSubBotActiveListeners(sock, cleanPhone, cfg, sessionDir, mainConn = null) {
    sock.botName = cfg.botName || 'بوت فرعي';
    sock.callName = cfg.callName || cfg.botName || 'فرعي';
    sock.gender = cfg.gender || 'male';
    sock.personality = cfg.personality || 'respectful';

    // ضمان تسجيل المالك ورقم الحج في قوائم المشرفين والحج الأساسي للفرعي فور التحميل
    if (cfg) {
        if (!cfg.subMainHajjUsers) cfg.subMainHajjUsers = [];
        if (!cfg.subHajjUsers) cfg.subHajjUsers = [];
        if (!cfg.adminNumbers) cfg.adminNumbers = [];
        if (!cfg.bannedUsers) cfg.bannedUsers = [];
        const cleanAdm = cleanPhoneNumber(cfg.adminPhone) || cfg.adminPhone;
        const admLocal = (cleanAdm && cleanAdm.startsWith('201') && cleanAdm.length === 12) ? ('01' + cleanAdm.slice(2)) : '';
        if (cleanAdm) {
            if (!cfg.subMainHajjUsers.includes(cleanAdm)) cfg.subMainHajjUsers.push(cleanAdm);
            if (!cfg.subHajjUsers.includes(cleanAdm)) cfg.subHajjUsers.push(cleanAdm);
            if (!cfg.adminNumbers.includes(cleanAdm)) cfg.adminNumbers.push(cleanAdm);
            if (admLocal) {
                if (!cfg.subMainHajjUsers.includes(admLocal)) cfg.subMainHajjUsers.push(admLocal);
                if (!cfg.subHajjUsers.includes(admLocal)) cfg.subHajjUsers.push(admLocal);
                if (!cfg.adminNumbers.includes(admLocal)) cfg.adminNumbers.push(admLocal);
            }
        }
        if (cfg.adminLid) {
            const cLid = String(cfg.adminLid).replace(/[^0-9]/g, '');
            if (cLid) {
                if (!cfg.subMainHajjUsers.includes(cLid)) cfg.subMainHajjUsers.push(cLid);
                if (!cfg.subHajjUsers.includes(cLid)) cfg.subHajjUsers.push(cLid);
                if (!cfg.adminNumbers.includes(cLid)) cfg.adminNumbers.push(cLid);
            }
        } else if (cleanAdm) {
            setTimeout(() => {
                resolveAndSyncAdminLid(sock, cleanPhone, cfg, sessionDir, 5000).catch(() => {});
            }, 1500);
        }
    }

    sock.subBotConfig = cfg;
    sock.isSubBot = true;
    sock.subBotPhone = cleanPhone;
    const subBotBootTime = Math.floor(Date.now() / 1000);
    sock.subBotStartTime = subBotBootTime;
    sock._processedMsgIds = sock._processedMsgIds || new Set();

    // 🕵️‍♂️ التقاط أحداث الحذف للجميع (messages.update & messages.delete في Baileys 7)
    sock.ev.on('messages.update', (updates) => {
        if (!Array.isArray(updates)) return;
        for (const u of updates) {
            recordRevokeFromUpdate(u, sock);
        }
    });
    sock.ev.on('messages.delete', (delEvt) => {
        recordRevokeFromDelete(delEvt, sock);
    });

    // ربط مستمع الرسائل بالـ Handler
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        sock._lastInboundAt = Date.now();
        if (!messages || messages.length === 0) return;

        // تخزين الرسائل في الكاش فور استلامها وقبل أي تصفية (notify أو append)
        for (const m of messages) {
            if (m?.key?.id && (m.messageStubType === 1 || m.messageStubType === 'REVOKE')) {
                recordRevokeFromUpdate({ key: m.key, update: { messageStubType: m.messageStubType, message: null } }, sock);
            }
            if (m && m.message && m.key?.id) {
                recordMessageForAntiDelete(m, sock);
                if (!sock._msgStore) sock._msgStore = new Map();
                sock._msgStore.set(m.key.id, m.message);
                if (sock._msgStore.size > 15) {
                    const fk = sock._msgStore.keys().next().value;
                    sock._msgStore.delete(fk);
                }
                if (global.mainMsgStore) {
                    global.mainMsgStore.set(m.key.id, m.message);
                    if (global.mainMsgStore.size > 30) {
                        const firstK = global.mainMsgStore.keys().next().value;
                        global.mainMsgStore.delete(firstK);
                    }
                }
            }
        }

        // دعم notify و append (رسائل الأوفلاين أو بعد إعادة الاتصال/فك التشفير في Baileys 7) مع تصفية العمر والتكرار بدقة
        if (type !== 'notify' && type !== 'append') return;
        const nowSec = Math.floor(Date.now() / 1000);

        for (const m of messages) {
            try {
                if (m?.messageStubType === 2 && !m?.message) {
                    recoverFromCiphertextDesync(sock, m, sessionDir, `Sub-Bot +${cleanPhone}`);
                    continue;
                }
                if (!m.message || m.messageStubType) continue;
                sock._ciphertextFailCount = 0;
                const msgKeys = Object.keys(m.message).filter(k => k !== 'messageContextInfo');
                if (msgKeys.length === 0) continue;
                // 🕵️‍♂️ التقاط رسائل الحذف للجميع (protocolMessage REVOKE) قبل تجاهل protocolMessage
                if (m.message?.protocolMessage || m.message?.ephemeralMessage?.message?.protocolMessage) {
                    recordMessageForAntiDelete(m, sock);
                }
                if (msgKeys.every(k => k === 'protocolMessage' || k === 'senderKeyDistributionMessage')) continue;

                // منع تكرار معالجة نفس الرسالة إذا وصلت عبر notify و append معاً
                if (m.key?.id) {
                    if (sock._processedMsgIds.has(m.key.id)) continue;
                    sock._processedMsgIds.add(m.key.id);
                    if (sock._processedMsgIds.size > 200) {
                        sock._processedMsgIds.delete(sock._processedMsgIds.values().next().value);
                    }
                }

                // السماح برسائل التحديث/الأوفلاين الحديثة (حتى 10 دقائق) وتجاهل الأرشيف القديم فقط
                const msgTime = getMsgTimestamp(m);
                if (msgTime > 0 && (nowSec - msgTime) > 600) {
                    continue;
                }

                if (m.key.id && subBotSentMsgIds.has(m.key.id)) continue;
                const from = m.key.remoteJid;
                if (!from) continue;

                if (from.endsWith('@g.us')) {
                    if (!sock.subBotConfig) sock.subBotConfig = {};
                    if (!sock.subBotConfig.knownGroups) sock.subBotConfig.knownGroups = [];
                    if (!sock.subBotConfig.knownGroups.includes(from)) {
                        sock.subBotConfig.knownGroups.push(from);
                    }
                }

                // تشغيل معالجة الرسالة بدون حجب باقي الرسائل الواردة (مع حماية 45 ثانية ضد تعليق أي أمر)
                sock._inFlightMsgs = (sock._inFlightMsgs || 0);
                const runSubHandler = () => Promise.race([
                    handleAllMessages(m, sock),
                    new Promise(r => setTimeout(r, 45000))
                ]);
                if (sock._inFlightMsgs >= 8) {
                    await runSubHandler().catch(() => {});
                } else {
                    sock._inFlightMsgs++;
                    runSubHandler()
                        .catch((msgErr) => {
                            console.error(`❌ خطأ في معالجة رسالة بالبوت الفرعي (+${cleanPhone}):`, msgErr?.message || msgErr);
                        })
                        .finally(() => {
                            sock._inFlightMsgs = Math.max(0, (sock._inFlightMsgs || 1) - 1);
                        });
                }
            } catch (msgErr) {
                console.error(`❌ خطأ في معالجة رسالة بالبوت الفرعي (+${cleanPhone}):`, msgErr?.message || msgErr);
            }
        }
    });

    // 📥 تسجيل مجموعات البوت الفرعي تلقائياً فور انضمامه أو تحديثها لضمان إرسال الأذكار والصلوات
    sock.ev.on('groups.upsert', async (groups) => {
        try {
            if (!sock.subBotConfig) sock.subBotConfig = {};
            if (!sock.subBotConfig.knownGroups) sock.subBotConfig.knownGroups = [];
            let updated = false;
            for (const g of groups) {
                const gid = g.id;
                if (gid && gid.endsWith('@g.us') && !sock.subBotConfig.knownGroups.includes(gid)) {
                    sock.subBotConfig.knownGroups.push(gid);
                    updated = true;
                }
            }
            if (updated) {
                const cfgPath = path.join(BOT_ROOT, 'sessions', 'sub_bots', cleanPhone, 'config.json');
                if (fs.existsSync(path.dirname(cfgPath))) {
                    fs.writeFileSync(cfgPath, JSON.stringify(sock.subBotConfig, null, 2), 'utf8');
                }
            }
        } catch (_) {}
    });

    // 🔥 الترحيب التلقائي وتسجيل الجروب بالبوت الفرعي
    sock.ev.on('group-participants.update', async (update) => {
        try {
            if (update?.id && update.id.endsWith('@g.us')) {
                if (!sock.subBotConfig) sock.subBotConfig = {};
                if (!sock.subBotConfig.knownGroups) sock.subBotConfig.knownGroups = [];
                if (!sock.subBotConfig.knownGroups.includes(update.id)) {
                    sock.subBotConfig.knownGroups.push(update.id);
                    const cfgPath = path.join(BOT_ROOT, 'sessions', 'sub_bots', cleanPhone, 'config.json');
                    if (fs.existsSync(path.dirname(cfgPath))) {
                        fs.writeFileSync(cfgPath, JSON.stringify(sock.subBotConfig, null, 2), 'utf8');
                    }
                }
            }
            const datelsModule = await import('../plugins/datels.js');
            const handler = datelsModule.default || datelsModule;
            if (handler && typeof handler.participantsUpdate === 'function') {
                await handler.participantsUpdate(update, sock);
            }
        } catch (_) {}
    });

    // 📩 متابعة طلبات الانضمام للجروبات لتسجيل آخر مسؤول قبل الركوستات
    sock.ev.on('group.join-request', async (update) => {
        try {
            const datelsModule = await import('../plugins/datels.js');
            const handler = datelsModule.default || datelsModule;
            if (handler && typeof handler.joinRequestUpdate === 'function') {
                await handler.joinRequestUpdate(update, sock);
            }
        } catch (_) {}
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'open') {
            clearBootingPhone(cleanPhone);
            sock.connectedAt = Date.now();
            sock._lastInboundAt = sock.connectedAt;
            sock._lastPingOkAt = sock.connectedAt;
            sock._pingMissCount = 0;
            sock._ciphertextFailCount = 0;
            console.log(`🤖 [Sub-Bot] البوت الفرعي (${cfg.botName || cleanPhone}) متصل وشغال الآن! (+${cleanPhone})`);
            subBot401Attempts.delete(cleanPhone);
            // لا نصفر عداد الفشل إلا بعد استقرار الاتصال 30 ثانية لمنع دوامة إعادة الاتصال السريع عند كود 500
            const openedAt = sock.connectedAt;
            setTimeout(() => {
                const live = activeSubBots.get(cleanPhone);
                if (live?.sock === sock && sock.connectedAt === openedAt && sock.ws?.isOpen === true) {
                    subBotFailures.delete(cleanPhone);
                }
            }, 30000);

            activeSubBots.set(cleanPhone, { sock, cfg, startTime: sock.connectedAt });

            if (cfg && cfg.status !== 'active') {
                cfg.status = 'active';
                try {
                    const reg = loadSubBotsRegistry() || {};
                    if (reg[cleanPhone]) {
                        reg[cleanPhone].status = 'active';
                        saveSubBotsRegistry(reg);
                    }
                    const cfgFile = path.join(sessionDir, 'config.json');
                    if (fs.existsSync(cfgFile)) fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), 'utf8');
                } catch (_) {}
            }

            if (typeof global.onSubBotConnectedForBridge === 'function') {
                try { global.onSubBotConnectedForBridge(cleanPhone, cfg, sessionDir); } catch (_) {}
            }

            // 📡 مزامنة مجموعات البوت الفرعي مرة واحدة كل 30 دقيقة كحد أقصى وبفاصل عشوائي لمنع ضغط الرام و CPU وكود 500
            const prevSyncAt = lastGroupSyncAt.get(cleanPhone) || 0;
            const hasKnownGroups = Array.isArray(cfg?.knownGroups) && cfg.knownGroups.length > 0;
            if (typeof sock.groupFetchAllParticipating === 'function' && (!hasKnownGroups || (Date.now() - prevSyncAt) >= 30 * 60 * 1000)) {
                lastGroupSyncAt.set(cleanPhone, Date.now());
                const syncJitterMs = 8000 + Math.floor(Math.random() * 8000);
                setTimeout(() => {
                    if (activeSubBots.get(cleanPhone)?.sock !== sock || sock.ws?.isOpen !== true) return;
                    sock.groupFetchAllParticipating().then(participatingGroups => {
                        if (participatingGroups && typeof participatingGroups === 'object') {
                            const gids = Object.keys(participatingGroups).filter(g => g.endsWith('@g.us'));
                            if (!sock.subBotConfig) sock.subBotConfig = cfg || {};
                            sock.subBotConfig.knownGroups = gids;
                            if (cfg) cfg.knownGroups = gids;
                            try {
                                const registry = loadSubBotsRegistry();
                                if (registry[cleanPhone]) {
                                    registry[cleanPhone].knownGroups = gids;
                                    saveSubBotsRegistry(registry);
                                }
                                const cfgPath = path.join(sessionDir, 'config.json');
                                if (fs.existsSync(cfgPath)) {
                                    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
                                }
                            } catch (_) {}
                        }
                    }).catch(() => {});
                }, syncJitterMs);
            }

            // تشغيل الأذكار والأذان تلقائياً على هذا البوت الفرعي فور اتصاله
            try {
                const datelsModule = await import('../plugins/datels.js');
                if (datelsModule?.startAutoReminders) datelsModule.startAutoReminders(sock);
            } catch (_) {}
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            clearBootingPhone(cleanPhone);
            activeSubBots.delete(cleanPhone);
            console.log(`⚠️ [Sub-Bot] انقطع اتصال البوت الفرعي (+${cleanPhone}). الرمز: ${statusCode}`);
            safeDestroySocket(sock);

            // 1. فحص هل الجلسة مسجلة فعلياً بالواتساب أم تنصيب فاشل غير مكتمل
            let isRegisteredOnDisk = false;
            try {
                const credsFile = path.join(SUB_BOTS_DIR, cleanPhone, 'creds.json');
                if (fs.existsSync(credsFile)) {
                    const cData = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
                    if (cData.registered && (cData.me?.id || cData.me?.jid)) {
                        isRegisteredOnDisk = true;
                    }
                }
            } catch (_) {}

            if (!sock.authState?.creds?.registered && !isRegisteredOnDisk) {
                console.log(`🗑️ [Sub-Bot Cleanup] تم اكتشاف تنصيب فاشل أو غير مسجل (+${cleanPhone}). جاري حذفه فوراً من السيرفر والسحابة.`);
                purgeDeadSubBot(cleanPhone, path.join(SUB_BOTS_DIR, cleanPhone));
                return;
            }

            // 2. إذا كان كود 401 أو تسجيل خروج صريح أو حظر (403, loggedOut)
            const isTerminal = statusCode === 403 || statusCode === 401 || statusCode === DisconnectReason.loggedOut;
            if (isTerminal) {
                console.log(`🗑️ [Sub-Bot Cleanup] تم تسجيل خروج أو حظر رقم البوت الفرعي (+${cleanPhone}) بكود: ${statusCode}. جاري مسحه وحذفه نهائياً...`);
                purgeDeadSubBot(cleanPhone, path.join(SUB_BOTS_DIR, cleanPhone));
                return;
            }

            // 3. تحديث النسخة عند 405 وعدم حذف أي جلسة شغالة بسبب انقطاعات مؤقتة أثناء التحديثات أو إعادة التشغيل
            if (statusCode === 405) {
                cachedBaileysVersion = null;
                cachedBaileysVersionAt = 0;
            }

            const prevFail = subBotFailures.get(cleanPhone);
            const failInfo = (prevFail && typeof prevFail === 'object')
                ? { count: prevFail.count + 1, firstFailAt: prevFail.firstFailAt }
                : { count: 1, firstFailAt: Date.now() };
            subBotFailures.set(cleanPhone, failInfo);

            // الحذف التلقائي للجلسة الميتة تماماً فقط لو فشلت بشكل متواصل لأكثر من ساعتين (40 محاولة فاشلة) مع تأكيد أن الإنترنت شغال
            if (failInfo.count >= 40 && (Date.now() - failInfo.firstFailAt) >= 2 * 60 * 60 * 1000) {
                let netOk = false;
                try {
                    await dns.promises.lookup('web.whatsapp.com');
                    netOk = true;
                } catch (_) {}
                if (netOk) {
                    console.log(`🗑️ [Sub-Bot Cleanup] البوت الفرعي (+${cleanPhone}) غير متاح تماماً منذ أكثر من ساعتين (${failInfo.count} محاولة). جاري حذفه تلقائياً.`);
                    purgeDeadSubBot(cleanPhone, path.join(SUB_BOTS_DIR, cleanPhone));
                    return;
                }
            }

            // 4. إعادة تشغيل البوت للجلسات السليمة المسجلة بتأخير متدرج آمن مع عشوائية لمنع تكدس اتصالات 500
            const isManuallyStopped = cfg.status === 'stopped' || cfg.status === 'banned';
            if (!isManuallyStopped) {
                const jitterMs = Math.floor(Math.random() * 2500);
                const delayMs = statusCode === 515
                    ? 800
                    : (statusCode === 440
                        ? 15000 + jitterMs
                        : (statusCode === 500
                            ? Math.min(60000, Math.round(5500 * Math.pow(1.6, Math.min(failInfo.count - 1, 5))) + jitterMs)
                            : Math.min(60000, Math.round(3500 * Math.pow(1.5, Math.min(failInfo.count - 1, 6))) + jitterMs)));
                const errHint = lastDisconnect?.error?.message ? ` (${String(lastDisconnect.error.message).slice(0, 60)})` : '';
                console.log(`🔄 [Sub-Bot] إعادة تشغيل البوت الفرعي تلقائياً (+${cleanPhone}) (محاولة ${failInfo.count}, كود: ${statusCode}${errHint}) بعد ${(delayMs / 1000).toFixed(1)} ثوانٍ...`);
                scheduleSubBotReconnect(cleanPhone, cfg, delayMs, mainConn);
            }
        }
    });

    activeSubBots.set(cleanPhone, { sock, cfg, startTime: Date.now() });
}

/**
 * تشغيل البوت الفرعي المسجل عبر محرك Baileys
 */
export async function bootSubBot(cleanPhone, cfg, mainConn = null, fromPairing = false) {
    if (!cleanPhone) return false;
    const deletedList = loadDeletedSubBots();
    if (deletedList.has(cleanPhone)) {
        return false;
    }

    if (activeSubBots.has(cleanPhone)) {
        return true;
    }

    if (bootingPhones.has(cleanPhone)) {
        return true;
    }
    markBootingPhone(cleanPhone);

    const sessionDir = path.join(SUB_BOTS_DIR, cleanPhone);
    const credsPath = path.join(sessionDir, 'creds.json');

    // عند الانتقال الفوري من 515 بعد الربط، ننتظر لحظات لاكتمال حفظ creds.json على القرص قبل الحكم على الجلسة
    let isValidCreds = false;
    const maxFlushChecks = fromPairing ? 8 : 1;
    for (let check = 0; check < maxFlushChecks; check++) {
        if (fs.existsSync(credsPath)) {
            try {
                const diskCreds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
                if (diskCreds.registered && (diskCreds.me?.id || diskCreds.me?.jid)) {
                    isValidCreds = true;
                    break;
                }
            } catch (_) {}
        }
        if (fromPairing && check < maxFlushChecks - 1) {
            await new Promise(r => setTimeout(r, 400));
        }
    }

    if (!isValidCreds) {
        if (!fromPairing && !activePairingSockets.has(cleanPhone)) {
            console.log(`🗑️ [Sub-Bot Cleanup] جلسة البوت الفرعي (+${cleanPhone}) غير مسجلة أو ناقصة. جاري مسحها فوراً لتنظيف السيرفر.`);
            purgeDeadSubBot(cleanPhone, sessionDir);
        } else {
            clearBootingPhone(cleanPhone);
        }
        return false;
    }

    try {
        const { sock, saveCreds } = await createSubBotSocket(cleanPhone, sessionDir);
        let credsSaveChain = Promise.resolve();
        sock.ev.on('creds.update', () => {
            credsSaveChain = credsSaveChain
                .then(() => saveCreds())
                .catch(() => {})
                .then(() => {
                    if (typeof global.onSubBotCredsUpdatedForBridge === 'function') {
                        try { global.onSubBotCredsUpdatedForBridge(cleanPhone, cfg, sessionDir); } catch (_) {}
                    }
                });
        });
        attachSubBotActiveListeners(sock, cleanPhone, cfg, sessionDir, mainConn);
        return true;
    } catch (err) {
        clearBootingPhone(cleanPhone);
        if (typeof global.gc === 'function') {
            try { global.gc(); } catch (_) {}
        }
        console.error(`❌ فشل تشغيل البوت الفرعي (+${cleanPhone}):`, err?.message || err);
        return false;
    }
}

const sentSubBotActivationTracker = global.sentSubBotActivationTracker || new Set();
global.sentSubBotActivationTracker = sentSubBotActivationTracker;

export async function sendSubBotActivationAlerts(sock, cfg, mainConn = null, customNotifier = null) {
    if (!cfg) return;
    const cleanPhone = cleanPhoneNumber(cfg.phone);
    if (!cleanPhone) return;

    if (typeof global.onSubBotConnectedForBridge === 'function') {
        try { global.onSubBotConnectedForBridge(cleanPhone); } catch (_) {}
    }

    // فحص قاطع متزامن في الذاكرة لمنع أي إرسال مكرر نهائياً
    if (sentSubBotActivationTracker.has(cleanPhone) || cfg.notifiedSuccess) {
        return;
    }

    // فحص في سجل البوتات المحفوظ على القرص
    const reg = loadSubBotsRegistry() || {};
    if (reg[cleanPhone]?.notifiedSuccess) {
        sentSubBotActivationTracker.add(cleanPhone);
        return;
    }

    // حجز فوري للقفل المتزامن لمنع أي تداخل أو استدعاء مكرر
    sentSubBotActivationTracker.add(cleanPhone);
    cfg.notifiedSuccess = true;

    const cleanAdmin = cleanPhoneNumber(cfg.adminPhone) || '201129249396';
    const botName = cfg.botName || 'شادو بوت';
    const finalCallName = cfg.callName || 'فرعي';
    const cleanLid = cfg.adminLid || '';

    // حفظ حالة التوثيق فوراً في الملف والسجل لمنع أي تكرار
    try {
        reg[cleanPhone] = reg[cleanPhone] || {};
        reg[cleanPhone].notifiedSuccess = true;
        saveSubBotsRegistry(reg);

        const sessionDir = path.join(SUB_BOTS_DIR, cleanPhone);
        if (fs.existsSync(sessionDir)) {
            fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify({ ...cfg, notifiedSuccess: true }, null, 2), 'utf8');
        }
    } catch (_) {}

    const successMsg = 
        `🎉 *مبروك! تم تفعيل وتشغيل بوتك (${botName} - نداء: ${finalCallName}) بنجاح!* 🚀\n\n` +
        `👑 أنت الآن الحج الأساسي على هذا البوت (+${cleanPhone}).\n` +
        `🗣️ تقدر تنده عليه باسمه (${finalCallName}) وتتحكم فيه بشكل كامل!\n` +
        `💬 البوت شغال الآن ويرد على الأوامر في الخاص والجروبات.\n` +
        `📌 جرب اكتب (.اوامر) في أي شات مع البوت لتجربته واستكشاف مميزاته!\n\n` +
        `🗑️ *إلغاء التنصيب:* إذا أردت إلغاء تنصيب هذا البوت وحذفه نهائياً في أي وقت، اكتب للبوت: *(الغاء تنصيب)* وسيتم حذفه فوراً.`;

    // جلب توكن تليجرام بأمان من قاعدة البيانات
    let tgToken = null;
    let localDB = null;
    try {
        const { loadLocalDB } = await import('./database.js');
        localDB = loadLocalDB();
        tgToken = process.env.TELEGRAM_BOT_TOKEN || localDB?.telegramToken || '9240074974:AAF8OWaXmW1ET_BqucTgkZ4qa0uMQWzJGNA';
    } catch (_) {
        tgToken = process.env.TELEGRAM_BOT_TOKEN || '9240074974:AAF8OWaXmW1ET_BqucTgkZ4qa0uMQWzJGNA';
    }

    // 1. إرسال للشخص الذي نصب البوت عبر تليجرام إن كان التنصيب من تليجرام (مرة واحدة فقط)
    let tgSent = false;
    const tgChatId = cfg.telegramChatId || (String(cfg.notifyJid).startsWith('tg:') ? String(cfg.notifyJid).replace('tg:', '') : null);
    if (tgChatId && tgToken) {
        try {
            const { sendTelegramMessage } = await import('./telegram.js');
            await sendTelegramMessage(tgToken, tgChatId, successMsg).catch(() => {});
            tgSent = true;
        } catch (_) {}
    }
    if (!tgSent && typeof customNotifier === 'function') {
        try { await customNotifier(successMsg); } catch (_) {}
    }

    // تم إلغاء إرسال رسائل الإشعار على واتساب بناءً على طلب الحج شادو (يتم المتابعة عبر لوحة الموقع)
    // 3. إشعار فوري للحج شادو (المالك الأصلي) عبر تليجرام فقط
    const isTelegramInstall = Boolean(tgChatId || String(cfg.notifyJid).startsWith('tg:'));
    const ownerNotice = 
        `📢 *إشعار تنصيب بوت فرعي جديد:*\n` +
        `🌐 *منصة التنصيب:* ${isTelegramInstall ? 'تليجرام ✈️' : 'واتساب 📱'}\n` +
        `🏷️ *الاسم الرسمي:* ${botName}\n` +
        `🗣️ *اسم النداء:* ${finalCallName}\n` +
        `📱 *رقم البوت:* +${cleanPhone}\n` +
        `👤 *الحج الأساسي:* +${cleanAdmin}${cleanLid ? ` (ID: ${cleanLid})` : ''}\n` +
        `⏰ *التاريخ:* ${new Date().toLocaleString('ar-EG')}\n` +
        `👑 الحج الأصلي لديه التحكم الكامل بهذا البوت.`;

    // إرسال عبر تليجرام للحج شادو
    if (tgToken) {
        try {
            const tgTargets = new Set();
            if (localDB?.hajjTelegramChatId) tgTargets.add(localDB.hajjTelegramChatId);
            if (localDB?.masterTelegramChatId) tgTargets.add(localDB.masterTelegramChatId);
            tgTargets.add('6058342366'); // معرف الحج شادو على تليجرام
            if (Array.isArray(localDB?.telegramOwners)) {
                for (const o of localDB.telegramOwners) {
                    if (/^[0-9]+$/.test(String(o))) tgTargets.add(String(o));
                }
            }
            const { sendTelegramMessage } = await import('./telegram.js');
            for (const tgChat of tgTargets) {
                try {
                    await sendTelegramMessage(tgToken, tgChat, ownerNotice);
                } catch (_) {}
            }
        } catch (_) {}
    }
}

/**
 * توليد باسورد سري عشوائي للبوت الفرعي لإدارته وتعديل بياناته
 */
export function generateSubBotPassword() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let pwd = 'SB-';
    for (let i = 0; i < 6; i++) {
        pwd += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return pwd;
}

/**
 * طلب ربط بوت فرعي واستخراج كود الاقتران عبر واتساب
 */
export async function requestSubBotPairing(targetPhone, botName, callName, adminPhone, adminLid, gender = 'male', personality = 'respectful', mainConn, notifyJid, quotedMek, customNotifier = null) {
    // التوافق في حال تم تمرير المعاملات بالترتيب القديم
    if (typeof gender === 'object' && gender !== null && gender.sendMessage) {
        quotedMek = notifyJid;
        notifyJid = mainConn;
        mainConn = gender;
        gender = 'male';
        personality = 'respectful';
    }

    const cleanPhone = cleanPhoneNumber(targetPhone);
    if (cleanPhone) {
        unmarkDeletedSubBot(cleanPhone);
        sentSubBotActivationPhones.delete(cleanPhone);
    }
    const cleanAdmin = cleanPhoneNumber(adminPhone) || String(adminPhone || '').replace(/[^0-9]/g, '') || cleanPhone;
    let cleanLid = adminLid ? String(adminLid).replace(/[^0-9]/g, '') : '';
    if (!cleanLid && cleanAdmin.length > 13) cleanLid = cleanAdmin;
    if (!cleanLid && cleanAdmin === '201129249396') cleanLid = '194961618301016';
    if (!cleanLid && cleanAdmin) {
        try {
            const dbPath = path.join(BOT_ROOT, 'scramble_db.json');
            if (fs.existsSync(dbPath)) {
                const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
                if (db?.lidMap?.[cleanAdmin]) cleanLid = String(db.lidMap[cleanAdmin]).replace(/[^0-9]/g, '');
            }
        } catch (_) {}
    }
    const finalCallName = (callName || botName || 'فرعي').trim();
    const finalGender = (gender === 'female' || gender === '2') ? 'female' : 'male';
    const finalPersonality = (personality === 'bad' || personality === 'toxic' || personality === '2') ? 'bad' : 'respectful';

    async function sendNotify(text, quoted = null) {
        if (typeof customNotifier === 'function') {
            try { await customNotifier(text); } catch (_) {}
        }
        const c = global.conn || mainConn;
        if (!c || !notifyJid || String(notifyJid).startsWith('tg:')) return true;
        if (quoted) {
            try {
                await c.sendMessage(notifyJid, { text }, { quoted });
                return true;
            } catch (_) {}
        }
        try {
            await c.sendMessage(notifyJid, { text });
            return true;
        } catch (e) {
            console.error('❌ [Sub-Bot Notify Error]:', e?.message || e);
            return false;
        }
    }

    if (!cleanPhone || cleanPhone.length < 10 || cleanPhone.length > 13) {
        await sendNotify(`❌ رقم هاتف البوت غير صالح (+${cleanPhone})! برجاء كتابة رقم هاتف واتساب بالأرقام مع كود الدولة (مثال: 01012345678 أو 201012345678).`, quotedMek);
        return false;
    }

    // إزالة الرقم من قائمة المحذوفات فوراً عند بدء طلب التنصيب
    unmarkDeletedSubBot(cleanPhone);

    const sessionDir = path.join(SUB_BOTS_DIR, cleanPhone);
    const credsPath = path.join(sessionDir, 'creds.json');

    // تجهيز وتوثيق إعدادات البوت مبكراً لضمان توفرها في أي مرحلة
    const adminLocalEarly = (cleanAdmin.startsWith('201') && cleanAdmin.length === 12) ? ('01' + cleanAdmin.slice(2)) : '';
    const adminNumbersListEarly = [
        cleanAdmin, 
        adminLocalEarly, 
        `+${cleanAdmin}`, 
        cleanLid, 
        cleanAdmin ? `${cleanAdmin}@s.whatsapp.net` : '', 
        cleanLid ? `${cleanLid}@lid` : '',
        adminLocalEarly ? `${adminLocalEarly}@s.whatsapp.net` : ''
    ].filter(Boolean);

    const isTelegramInstallEarly = String(notifyJid).startsWith('tg:');
    const isWebInstallEarly = String(notifyJid).startsWith('web:');
    const telegramChatIdEarly = isTelegramInstallEarly ? String(notifyJid).replace('tg:', '') : '';

    const currentRegEarly = loadSubBotsRegistry() || {};
    const existingPwd = currentRegEarly[cleanPhone]?.botPassword;
    const botPassword = existingPwd || generateSubBotPassword();

    let cfgData = {
        phone: cleanPhone,
        botName: botName,
        callName: finalCallName,
        gender: finalGender,
        personality: finalPersonality,
        adminPhone: cleanAdmin,
        adminLid: cleanLid || '',
        adminJid: cleanAdmin ? `${cleanAdmin}@s.whatsapp.net` : '',
        adminNumbers: adminNumbersListEarly,
        subMainHajjUsers: [cleanAdmin, adminLocalEarly, cleanLid].filter(Boolean),
        subHajjUsers: [cleanAdmin, adminLocalEarly, cleanLid].filter(Boolean),
        bannedUsers: [],
        notifyJid: notifyJid || '',
        telegramChatId: telegramChatIdEarly,
        installPlatform: isWebInstallEarly ? 'web' : (isTelegramInstallEarly ? 'telegram' : 'whatsapp'),
        installedAt: new Date().toISOString(),
        status: 'pairing',
        sleep: false,
        muted: false,
        botPassword: botPassword
    };

    // 🛑 إلغاء وتنظيف أي سوكيت اقتران سابق معلق لنفس الرقم لضمان نقاء الجلسة والمفاتيح وعدم التعارض
    if (activePairingSockets.has(cleanPhone)) {
        try {
            const old = activePairingSockets.get(cleanPhone);
            if (old) {
                const timers = old.getTimers ? old.getTimers() : {};
                if (timers.warnTimer) clearTimeout(timers.warnTimer);
                if (timers.expireTimer) clearTimeout(timers.expireTimer);
                if (old.sock) {
                    old.sock.ws?.removeAllListeners();
                    old.sock.ws?.close();
                    old.sock.ev?.removeAllListeners();
                    old.sock.end(new Error('Resetting for fresh pairing'));
                }
            }
        } catch (_) {}
        activePairingSockets.delete(cleanPhone);
    }

    // تنظيف أي جلسة غير مكتملة أو معلقة سابقة لضمان توليد مفاتيح ربط جديدة نقية
    if (fs.existsSync(sessionDir) && !activeSubBots.has(cleanPhone)) {
        try {
            if (fs.existsSync(credsPath)) {
                const credsData = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
                if (!credsData.registered) {
                    fs.rmSync(sessionDir, { recursive: true, force: true });
                }
            } else {
                fs.rmSync(sessionDir, { recursive: true, force: true });
            }
        } catch (_) {
            try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch (_) {}
        }
    }
    fs.mkdirSync(sessionDir, { recursive: true });

    // 💾 حفظ إعدادات البوت والاسم والنداء فوراً على القرص والسجل لمنع أي استبدال بأسماء افتراضية
    try {
        fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify(cfgData, null, 2), 'utf8');
        const currentReg = loadSubBotsRegistry() || {};
        currentReg[cleanPhone] = cfgData;
        saveSubBotsRegistry(currentReg);
    } catch (_) {}

    let pairingCodeSent = false;
    let preCodeRetries = 0;
    let isConnected = false;
    let isExpired = false;
    let isBooting = false;
    let warnTimer = null;
    let expireTimer = null;

    async function startPairingEngine() {
        if (isExpired) return;
        try {
            const { sock, saveCreds } = await createSubBotSocket(cleanPhone, sessionDir);
            sock.botName = botName;
            sock.callName = finalCallName;
            sock.gender = finalGender;
            sock.personality = finalPersonality;
            sock.isSubBot = true;
            sock.subBotPhone = cleanPhone;
            let subBotStartTime = Math.floor(Date.now() / 1000);

            // حفظ الجلسة لإمكانية الإلغاء الفوري بطلب المستخدم أو انتهاء الـ 3 دقائق
            activePairingSockets.set(cleanPhone, {
                sock,
                sessionDir,
                getTimers: () => ({ warnTimer, expireTimer })
            });

            sock.ev.on('creds.update', async () => {
                try {
                    await saveCreds();
                } catch (_) {}
                if (sock.authState?.creds?.registered) {
                    activePairingSockets.delete(cleanPhone);
                    if (warnTimer) clearTimeout(warnTimer);
                    if (expireTimer) clearTimeout(expireTimer);
                    isExpired = false;
                }
            });

            sock.ev.on('connection.update', async (update) => {
                const { connection, lastDisconnect, qr } = update;

                // 🔑 طلب كود الاقتران حصرياً بعد وصول إشارة QR (ضمان اكتمال Noise Handshake وقبول خوادم واتساب للاتصال)
                if (qr && !sock.authState.creds.registered && !pairingCodeSent) {
                    pairingCodeSent = true;
                    (async () => {
                        try {
                            let code = null;
                            for (let attempt = 1; attempt <= 3; attempt++) {
                                if (isExpired || sock.authState?.creds?.registered) break;
                                if (!sock.ws || !sock.ws.isOpen) {
                                    await new Promise(r => setTimeout(r, 300));
                                    if (!sock.ws || !sock.ws.isOpen) continue;
                                }

                                try {
                                    if (sock.ws && (sock.ws.isOpen || sock.ws.readyState === 1) && !sock.authState.creds.registered) {
                                        code = await sock.requestPairingCode(cleanPhone);
                                        if (code) break;
                                    }
                                } catch (attemptErr) {
                                    console.warn(`⚠️ [Sub-Bot Pairing] محاولة طلب الكود (${attempt}/3) للرقم (+${cleanPhone}) واجهت تعليق:`, attemptErr?.message || attemptErr);
                                    if (attempt < 3) await new Promise(r => setTimeout(r, 1000));
                                }
                            }

                            if (!code) {
                                throw new Error('تعذر استخراج كود الاقتران من خوادم واتساب. يرجى التأكد من كتابة الرقم بشكل صحيح مع كود الدولة وإعادة المحاولة.');
                            }

                            if (!sock.authState.creds.registered && !isExpired) {
                                code = code?.match(/.{1,4}/g)?.join("-") || code;

                                // ⚡ إرسال الكود فوراً وبدون تأخير لموقع الويب والجسور والـ Callback
                                await sendNotify(`${code}`);

                                const pairMsg = 
                                    `╭━━━〔 🤖 *كود تنصيب بوت فرعي* 〕━━━╮\n` +
                                    `┃ 🏷️ *اسم البوت الرسمي:* ${botName}\n` +
                                    `┃ 🗣️ *اسم النداء السهل:* ${finalCallName}\n` +
                                    `┃ 👤 *الجنس:* ${finalGender === 'female' ? 'أنثى 👧' : 'ذكر 👦'}\n` +
                                    `┃ 🎭 *الشخصية:* ${finalPersonality === 'bad' ? 'قليل الأدب 😈🔥' : 'محترم 😇✨'}\n` +
                                    `┃ 📱 *رقم البوت:* +${cleanPhone}\n` +
                                    `┃ 👑 *الحج الأساسي:* +${cleanAdmin}${cleanLid ? ` (LID: ${cleanLid})` : ''}\n` +
                                    `┃ 🔑 *كود الاقتران:* \`${code}\`\n` +
                                    `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                                    `📌 *طريقة الربط بالهاتف:* \n` +
                                    `1️⃣ افتح واتساب من الهاتف صاحب الرقم (+${cleanPhone}).\n` +
                                    `2️⃣ اضغط على الثلاث نقاط (⋮) ⬅️ *الأجهزة المرتبطة*.\n` +
                                    `3️⃣ اضغط *ربط جهاز*.\n` +
                                    `4️⃣ اضغط *الربط باستخدام رقم الهاتف بدلاً من ذلك*.\n` +
                                    `5️⃣ انسخ الكود وأدخله مباشرة.\n\n` +
                                    `⏳ *الكود صالح لمدة 3 دقائق فقط.*`;

                                await sendNotify(pairMsg, quotedMek);

                                // ⏱️ تنبيه بعد دقيقتين (120 ثانية) بأن المتبقي دقيقة واحدة فقط
                                warnTimer = setTimeout(async () => {
                                    if (!isConnected && !isExpired && (!sock.authState?.creds?.registered)) {
                                        try {
                                            console.log(`⏱️ [Sub-Bot Pairing] إرسال تنبيه الدقيقة المتبقية للرقم (+${cleanPhone})`);
                                            const warnMsg = 
                                                `⚠️ *تنبيه هام: متبقي دقيقة واحدة فقط!* ⏳\n\n` +
                                                `كود اقتران بوتك (${botName}) سينتهي ويصبح غير صالح بعد 60 ثانية!\n` +
                                                `📱 الكود متاح في الرسالة التالية لنسخه فوراً:`;
                                            await sendNotify(warnMsg, quotedMek);
                                            await new Promise(r => setTimeout(r, 600));
                                            await sendNotify(`${code}`);
                                        } catch (_) {}
                                    }
                                }, 120000);

                                // ⏱️ انتهاء صلاحية الكود بعد 3 دقائق (180 ثانية) وحذف الجلسة فوراً
                                expireTimer = setTimeout(async () => {
                                    if (!isConnected && !isExpired && (!sock.authState?.creds?.registered)) {
                                        isExpired = true;
                                        console.log(`⌛ [Sub-Bot Pairing] انتهاء مهلة الـ 3 دقائق للاقتران (+${cleanPhone})، جاري مسح الجلسة فوراً...`);

                                        try {
                                            sock.ws?.removeAllListeners();
                                            sock.ws?.close();
                                            sock.ev?.removeAllListeners();
                                            sock.end(new Error('Pairing code 3m timeout'));
                                        } catch (_) {}

                                        activePairingSockets.delete(cleanPhone);
                                        purgeDeadSubBot(cleanPhone, sessionDir);

                                        await sendNotify(`⌛ *انتهت مهلة الـ 3 دقائق المخصصة للاقتران!* ❌\nتم إلغاء التنصيب ومسح الجلسة بالكامل لحماية الخصوصية وموارد السيرفر. يمكنك طلب كود جديد في أي وقت.`);
                                    }
                                }, 180000);
                            }
                        } catch (codeErr) {
                            console.error('❌ خطأ في استخراج كود الاقتران:', codeErr?.message || codeErr);
                            pairingCodeSent = false;
                        }
                    })();
                }

                if (connection === 'open') {
                    if (isBooting) return;
                    isBooting = true;
                    try {
                        activePairingSockets.delete(cleanPhone);
                        isConnected = true;
                        isExpired = false;
                        if (warnTimer) clearTimeout(warnTimer);
                        if (expireTimer) clearTimeout(expireTimer);
                        if (global.pendingPairingRetry) {
                            global.pendingPairingRetry.delete(cleanAdmin);
                            global.pendingPairingRetry.delete(cleanPhone);
                            if (notifyJid) global.pendingPairingRetry.delete(getCleanNumber(notifyJid));
                        }
                        removeSavedBotProfile(cleanAdmin);
                        removeSavedBotProfile(cleanPhone);
                        if (notifyJid) removeSavedBotProfile(getCleanNumber(notifyJid));
                        subBotStartTime = Math.floor(Date.now() / 1000);
                        sock.subBotStartTime = subBotStartTime;
                        console.log(`🎉 [Sub-Bot] تم ربط وتنصيب البوت الفرعي بنجاح! (+${cleanPhone})`);

                        const isTelegramInstallNow = String(notifyJid).startsWith('tg:') || Boolean(cfgData.telegramChatId);
                        const isWebInstallNow = String(notifyJid).startsWith('web:') || cfgData.installPlatform === 'web';
                        const telegramChatIdNow = String(notifyJid).startsWith('tg:') ? String(notifyJid).replace('tg:', '') : (cfgData.telegramChatId || '');

                        const adminLocalPre = (cleanAdmin.startsWith('201') && cleanAdmin.length === 12) ? ('01' + cleanAdmin.slice(2)) : '';
                        cfgData = {
                            phone: cleanPhone,
                            botName: botName,
                            callName: finalCallName,
                            gender: finalGender,
                            personality: finalPersonality,
                            adminPhone: cleanAdmin,
                            adminLid: cleanLid || '',
                            adminJid: cleanAdmin ? `${cleanAdmin}@s.whatsapp.net` : '',
                            adminNumbers: [cleanAdmin, adminLocalPre, `+${cleanAdmin}`, cleanLid, cleanAdmin ? `${cleanAdmin}@s.whatsapp.net` : '', cleanLid ? `${cleanLid}@lid` : '', adminLocalPre ? `${adminLocalPre}@s.whatsapp.net` : ''].filter(Boolean),
                            subMainHajjUsers: [cleanAdmin, adminLocalPre, cleanLid].filter(Boolean),
                            subHajjUsers: [cleanAdmin, adminLocalPre, cleanLid].filter(Boolean),
                            bannedUsers: [],
                            notifyJid: notifyJid || cfgData.notifyJid || '',
                            telegramChatId: telegramChatIdNow,
                            installPlatform: isWebInstallNow ? 'web' : (isTelegramInstallNow ? 'telegram' : 'whatsapp'),
                            installedAt: cfgData.installedAt || new Date().toISOString(),
                            status: 'active',
                            sleep: false,
                            muted: false,
                            botPassword: botPassword
                        };

                        // استخراج وحفظ الـ LID الفعلي لرقم الحج المختار بشكل متزامن قبل تثبيت الإعدادات
                        if (!cleanLid && cleanAdmin) {
                            const resolvedNow = await resolveAndSyncAdminLid(sock, cleanPhone, cfgData, sessionDir, 4500);
                            if (resolvedNow) cleanLid = resolvedNow;
                        }

                        sock.subBotConfig = cfgData;

                        try { await saveCreds(); } catch (_) {}
                        fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify(cfgData, null, 2), 'utf8');

                        const registry = loadSubBotsRegistry();
                        registry[cleanPhone] = cfgData;
                        saveSubBotsRegistry(registry);

                        if (typeof global.onSubBotConnectedForBridge === 'function') {
                            try { global.onSubBotConnectedForBridge(cleanPhone, cfgData, sessionDir); } catch (_) {}
                        }

                        // توثيق الـ LID في scramble_db.json
                        if (cleanAdmin && cleanLid) {
                            try {
                                const dbPath = path.join(BOT_ROOT, 'scramble_db.json');
                                if (fs.existsSync(dbPath)) {
                                    const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
                                    if (!db.lidMap) db.lidMap = {};
                                    db.lidMap[cleanAdmin] = cleanLid;
                                    db.lidMap[cleanLid] = cleanAdmin;
                                    fs.writeFileSync(dbPath, JSON.stringify(db, null, 2), 'utf8');
                                }
                            } catch (_) {}
                        }

                        // 🚀 إرسال إشعار التفعيل والتهنئة للمنصّب وللحج شادو فوراً
                        sendSubBotActivationAlerts(sock, cfgData, mainConn || global.conn, customNotifier).catch(() => {});

                        // ⚡ تفعيل البوت فوراً على نفس السوكيت المفتوح حالياً بدون إغلاق أو تأخير (0ms Transition!)
                        // هذا يلغي أي بطء أو تعليق في شاشة الواتساب على الهاتف ويجعل الربط فورياً من أول ثانية
                        sock.ev.removeAllListeners('connection.update');
                        attachSubBotActiveListeners(sock, cleanPhone, cfgData, sessionDir, mainConn || global.conn);

                    } catch (openErr) {
                        console.error('❌ [Sub-Bot Connection Open Handling Error]:', openErr?.message || openErr);
                    }
                }

                if (connection === 'close') {
                    if (isExpired || isBooting) return;
                    const statusCode = lastDisconnect?.error?.output?.statusCode;
                    console.log(`⚠️ [Sub-Bot Pairing] انقطع اتصال السوكيت للرقم (+${cleanPhone}) بكود: ${statusCode}`);
                    activeSubBots.delete(cleanPhone);

                    const isTerminal = statusCode === DisconnectReason.loggedOut || statusCode === 403 || statusCode === 401;
                    if (isTerminal) {
                        console.log(`❌ [Sub-Bot Pairing] تم ${statusCode === 403 ? 'حظر الرقم من واتساب' : 'تسجيل الخروج'} (+${cleanPhone}) بكود ${statusCode}. جاري الحذف النهائي...`);
                        recordDeletedSubBot(cleanPhone);
                        purgeDeadSubBot(cleanPhone, sessionDir);
                        await sendNotify(`❌ تعذر إكمال اقتران البوت الفرعي (+${cleanPhone}) لأن الرقم ${statusCode === 403 ? 'محظور من واتساب (403)' : 'تم تسجيل خروجه'}. تم مسح الجلسة نهائياً.`);
                        return;
                    }

                    // فحص التسجيل والاقتران الشامل:
                    // 1) في الذاكرة
                    // 2) كود 515 (Restart Required) - وهو الكود الرسمي من بايلز وواتساب عند نجاح الربط بالكود!
                    // 3) فحص ملف creds.json على القرص
                    let isRegistered = Boolean(
                        sock.authState?.creds?.registered ||
                        sock.user?.id ||
                        sock.authState?.creds?.me?.id ||
                        statusCode === 515 ||
                        statusCode === DisconnectReason.restartRequired
                    );

                    if (!isRegistered && fs.existsSync(credsPath)) {
                        try {
                            const diskCreds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
                            if (diskCreds.registered || diskCreds.me?.id) {
                                isRegistered = true;
                            }
                        } catch (_) {}
                    }

                    // ⚡ إذا كان البوت مسجلاً ومقترناً بالهاتف (حتى لو انقطع مع كود 515 restart required): يتم تشغيله فوراً
                    if ((isRegistered || isConnected) && !isBooting) {
                        isBooting = true;
                        activePairingSockets.delete(cleanPhone);
                        if (warnTimer) clearTimeout(warnTimer);
                        if (expireTimer) clearTimeout(expireTimer);
                        console.log(`🎉 [Sub-Bot Pairing] تم تأكيد اقتران وتسجيل البوت الفرعي (+${cleanPhone})! جاري تشغيله بالنظام الكامل...`);
                        try { await saveCreds(); } catch (_) {}
                        const reg = loadSubBotsRegistry() || {};
                        const existing = reg[cleanPhone] || {};
                        const currentCfg = {
                            ...existing,
                            ...cfgData,
                            botPassword: existing.botPassword || cfgData.botPassword || botPassword,
                            notifiedSuccess: Boolean(cfgData.notifiedSuccess || existing.notifiedSuccess || sentSubBotActivationPhones.has(cleanPhone)),
                            botName: cfgData.botName || existing.botName || 'بوت فرعي',
                            callName: cfgData.callName || existing.callName || 'فرعي',
                            status: 'active'
                        };
                        reg[cleanPhone] = currentCfg;
                        saveSubBotsRegistry(reg);
                        try {
                            fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify(currentCfg, null, 2), 'utf8');
                        } catch (_) {}

                        if (typeof global.onSubBotConfigUpdatedForBridge === 'function') {
                            try { global.onSubBotConfigUpdatedForBridge(cleanPhone, currentCfg, sessionDir); } catch (_) {}
                        }

                        // 🚀 إرسال إشعار التفعيل والتهنئة للمنصّب وللحج شادو فوراً
                        sendSubBotActivationAlerts(sock, currentCfg, mainConn || global.conn, customNotifier).catch(() => {});

                        bootSubBot(cleanPhone, currentCfg, mainConn || global.conn, true).catch(e => console.error(e));
                        return;
                    }

                    // إذا انتهت مهلة الـ 3 دقائق أو تم الإلغاء، لا نقوم بإعادة الاتصال
                    if (isExpired) return;

                    // تنظيف مستمعات السوكيت المنتهي قبل إعادة المحاولة
                    try {
                        sock.ws?.removeAllListeners();
                        sock.ev?.removeAllListeners();
                    } catch (_) {}

                    const reason = lastDisconnect?.error?.output?.statusCode;
                    if (reason === 405) {
                        cachedBaileysVersion = null;
                        cachedBaileysVersionAt = 0;
                    }

                    if (!pairingCodeSent) {
                        preCodeRetries++;
                        if (preCodeRetries >= 4) {
                            isExpired = true;
                            activePairingSockets.delete(cleanPhone);
                            purgeDeadSubBot(cleanPhone, sessionDir);
                            await sendNotify(`❌ تعذر الاتصال بخوادم واتساب لاستخراج كود الاقتران للرقم (+${cleanPhone}) (كود: ${reason}). يرجى المحاولة بعد قليل.`);
                            return;
                        }
                        console.log(`🔄 [Sub-Bot Pairing] انقطاع قبل استخراج الكود (${reason}) - إعادة المحاولة (${preCodeRetries}/3) للرقم (+${cleanPhone})...`);
                        setTimeout(() => {
                            if (!isExpired && !isConnected && !sock.authState?.creds?.registered) {
                                startPairingEngine().catch(e => console.error('Retry pairing error:', e));
                            }
                        }, 1200);
                        return;
                    }

                    console.log(`🔄 [Sub-Bot Pairing] انقطاع مؤقت أثناء انتظار الربط (${reason}). إعادة الاتصال التلقائي للحفاظ على استقرار الجلسة (+${cleanPhone})...`);
                    setTimeout(() => {
                        if (!isExpired && !isConnected && !sock.authState?.creds?.registered) {
                            startPairingEngine().catch(e => console.error('Retry pairing error:', e));
                        }
                    }, 2500);
                }
            });

            return sock;
        } catch (e) {
            console.error('❌ خطأ في محرك الاقتران:', e);
            throw e;
        }
    }

    return await startPairingEngine();
}

// 💓 [Watchdog & Heartbeat] حارس ذكي دائم لمنع خروج أو فصل البوتات الفرعية نهائياً (24/7)
let isSubBotWatchdogStarted = false;
export function startSubBotWatchdog(mainConn) {
    if (isSubBotWatchdogStarted) return;
    isSubBotWatchdogStarted = true;

    console.log('🛡️ [Sub-Bot Watchdog] تم تفعيل نظام النبض والحماية لمنع خروج البوتات الفرعية نهائياً (24/7).');

    // 1. فحص نبض ثنائي الاتجاه (IQ Ping) كل دقيقتين لاكتشاف وإصلاح أي سوكيت شبح (Zombie Socket) فوراً
    setInterval(async () => {
        const entries = Array.from(activeSubBots.entries());
        await Promise.allSettled(entries.map(async ([phone, item]) => {
            if (!item?.sock || item.sock.ws?.isConnecting === true) return;
            await checkAndRecoverZombieSocket(item.sock, `Sub-Bot +${phone}`, async () => {
                safeDestroySocket(item.sock);
                activeSubBots.delete(phone);
                clearBootingPhone(phone);
                const reg = loadSubBotsRegistry() || {};
                const latestCfg = reg[phone] || item.cfg;
                if (latestCfg && latestCfg.status !== 'stopped' && latestCfg.status !== 'banned' && latestCfg.status !== 'loggedOut') {
                    scheduleSubBotReconnect(phone, latestCfg, 2000, mainConn);
                }
            });
        }));
    }, 2 * 60 * 1000);

    // 2. فحص دوري كل دقيقة لإعادة تشغيل أي بوت فرعي مسجل انقطع اتصاله تلقائياً أو علق أثناء الإقلاع
    setInterval(async () => {
        try {
            const now = Date.now();
            for (const [bPhone, bAt] of bootingStartedAt.entries()) {
                if ((now - bAt) > 90000) {
                    clearBootingPhone(bPhone);
                    const stuckItem = activeSubBots.get(bPhone);
                    if (stuckItem?.sock && !stuckItem.sock?.user?.id) {
                        safeDestroySocket(stuckItem.sock);
                        activeSubBots.delete(bPhone);
                    }
                }
            }

            const registry = loadSubBotsRegistry() || {};
            let staggerMs = 0;
            for (const [phone, cfg] of Object.entries(registry)) {
                const clean = cleanPhoneNumber(phone);
                if (!clean || cfg?.status === 'stopped' || cfg?.status === 'banned' || cfg?.status === 'loggedOut') continue;

                // نتخطى إذا كان البوت قيد التشغيل بالفعل أو مجدولاً للإقلاع
                if (bootingPhones.has(clean) || scheduledBootTimers.has(clean)) continue;

                const sessionCreds = path.join(SUB_BOTS_DIR, clean, 'creds.json');
                if (!fs.existsSync(sessionCreds)) continue;

                const activeItem = activeSubBots.get(clean);
                const isConnecting = activeItem?.sock?.ws?.isConnecting === true;
                const isSocketAlive = Boolean(isConnecting || (activeItem?.sock?.user?.id && activeItem?.sock?.ws?.isOpen === true));

                if (!isSocketAlive) {
                    console.log(`🛡️ [Sub-Bot Watchdog] رصد انقطاع البوت الفرعي (+${clean})، جاري إعادة تشغيله تلقائياً...`);
                    if (activeItem?.sock) {
                        safeDestroySocket(activeItem.sock);
                    }
                    activeSubBots.delete(clean);
                    scheduleSubBotReconnect(clean, cfg, 1000 + staggerMs, mainConn);
                    staggerMs += 3000;
                }
            }
        } catch (_) {}
    }, 60 * 1000);

    // 3. تنظيف تلقائي دوري كل 5 دقائق لمسح أي جلسات بوتات لم يكتمل ربطها أو مهجورة للحفاظ على نظافة السيرفر
    setInterval(() => {
        try {
            cleanUnlinkedSubBots();
        } catch (_) {}
    }, 5 * 60 * 1000);
}

/**
 * تشغيل واسترجاع جميع البوتات الفرعية المسجلة عند إقلاع البوت الرئيسي
 * يتم استرجاعها تلقائياً من السجل ومجلد الجلسات لمنع مسح أي بوت بعد أي تحديث
 */
export async function initAllSubBots(mainConn) {
    // ☁️ استرجاع الجلسات المحفوظة من Firebase أولاً قبل أي فحص حتى لا تضيع أي بوتات شغالة مع إعادة نشر أو تحديث سيرفرات Bot-Hosting
    if (typeof global.restoreSubBotsFromCloudForWorker === 'function') {
        try {
            await global.restoreSubBotsFromCloudForWorker();
        } catch (_) {}
    }

    try {
        cleanUnlinkedSubBots();
    } catch (_) {}

    startSubBotWatchdog(mainConn || global.conn);

    const now = Date.now();
    // 🛡️ حماية صارمة: منع تكرار استدعاء الدالة في غضون 20 ثانية لمنع فتح سوكيتات مكررة وكراش الرام
    if (now - lastInitSubBotsTime < 20000) {
        return;
    }
    lastInitSubBotsTime = now;

    const registry = loadSubBotsRegistry() || {};
    const deletedList = loadDeletedSubBots();
    let registryModified = false;

    // 1. فحص شامل لمجلدات الجلسات في sessions/sub_bots لضمان عدم ضياع أي بوت بعد أي تحديث كود أو ريستارت
    if (fs.existsSync(SUB_BOTS_DIR)) {
        try {
            const dirs = fs.readdirSync(SUB_BOTS_DIR);
            for (const d of dirs) {
                const clean = cleanPhoneNumber(d);
                if (!clean || deletedList.has(clean)) {
                    if (clean && deletedList.has(clean)) {
                        try {
                            const deadFolder = path.join(SUB_BOTS_DIR, d);
                            if (fs.existsSync(deadFolder)) fs.rmSync(deadFolder, { recursive: true, force: true });
                        } catch (_) {}
                    }
                    continue;
                }

                const sessionFolder = path.join(SUB_BOTS_DIR, d);
                const credsFile = path.join(sessionFolder, 'creds.json');
                const cfgFile = path.join(sessionFolder, 'config.json');

                if (fs.existsSync(credsFile)) {
                    let cfg = null;
                    if (fs.existsSync(cfgFile)) {
                        try {
                            cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
                        } catch (_) {}
                    }
                    if (!cfg) {
                        cfg = {
                            phone: clean,
                            botName: 'بوت فرعي',
                            callName: 'فرعي',
                            gender: 'male',
                            personality: 'respectful',
                            status: 'active',
                            installedAt: new Date().toISOString()
                        };
                    }
                    if (!registry[clean]) {
                        console.log(`♻️ [Sub-Bots] تم استرجاع وحفظ بيانات البوت الفرعي (+${clean}) تلقائياً بعد التحديث!`);
                        registry[clean] = cfg;
                        registryModified = true;
                    }
                }
            }
        } catch (scanErr) {
            console.error('❌ خطأ في فحص مجلدات الجلسات:', scanErr);
        }
    }

    if (registryModified) {
        saveSubBotsRegistry(registry);
    }

    const phones = Object.keys(registry).filter(p => !deletedList.has(cleanPhoneNumber(p)));

    if (phones.length === 0) {
        console.log('ℹ️ [Sub-Bots] لا توجد بوتات فرعية مسجلة حالياً.');
        return;
    }

    console.log(`🔄 [Sub-Bots] جاري استرجاع وتشغيل ${phones.length} بوت فرعي مسجل ومحفوظ...`);

    let delaySec = 2;
    let bootModified = false;
    for (const phone of phones) {
        const clean = cleanPhoneNumber(phone);
        // تخطي أي بوت شغال أو قيد التشغيل بالفعل
        if (activeSubBots.has(clean) || bootingPhones.has(clean)) {
            continue;
        }

        const cfg = registry[phone];
        const sessionCreds = path.join(BOT_ROOT, 'sessions', 'sub_bots', phone, 'creds.json');
        const hasCreds = fs.existsSync(sessionCreds);
        if (cfg && cfg.status !== 'stopped' && cfg.status !== 'banned') {
            if (hasCreds || cfg.status === 'active') {
                if (cfg.status === 'loggedOut') {
                    cfg.status = 'active';
                    bootModified = true;
                }
                // إلغاء أي تايمر سابق إن وُجد لنفس الرقم
                if (scheduledBootTimers.has(clean)) {
                    clearTimeout(scheduledBootTimers.get(clean));
                    scheduledBootTimers.delete(clean);
                }
                const timer = setTimeout(async () => {
                    scheduledBootTimers.delete(clean);
                    try {
                        await bootSubBot(phone, cfg, mainConn || global.conn);
                    } catch (err) {
                        console.error(`❌ تعذر تشغيل البوت الفرعي (+${phone}):`, err?.message || err);
                    }
                }, delaySec * 1000);
                scheduledBootTimers.set(clean, timer);
                delaySec += 5; // فاصل 5 ثوانٍ متباعد بين كل بوت لتوزيع استهلاك الرام ومنع أي ضغط
            }
        }
    }
    if (bootModified) {
        saveSubBotsRegistry(registry);
    }
}

/**
 * 🛑 إلغاء عملية طلب كود الاقتران النشطة وإغلاق الجلسة فوراً (بطلب المستخدم أو انتهاء الـ 3 دقائق)
 */
export async function cancelSubBotPairing(phone) {
    const cleanPhone = cleanPhoneNumber(phone) || String(phone).replace(/[^0-9]/g, '');
    if (!cleanPhone) return { success: false, message: 'رقم هاتف غير صالح' };

    console.log(`🛑 [Sub-Bot Pairing] إلغاء عملية الربط للرقم (+${cleanPhone})...`);

    const pairingEntry = activePairingSockets.get(cleanPhone);
    if (pairingEntry) {
        try {
            const timers = pairingEntry.getTimers ? pairingEntry.getTimers() : {};
            if (timers.warnTimer) clearTimeout(timers.warnTimer);
            if (timers.expireTimer) clearTimeout(timers.expireTimer);
        } catch (_) {}

        try {
            if (pairingEntry.sock) {
                pairingEntry.sock.end(new Error('Pairing cancelled by user/timeout'));
            }
        } catch (_) {}

        activePairingSockets.delete(cleanPhone);
    }

    // تنظيف مجلد الجلسة المؤقتة إذا لم يكن مسجلاً
    const sessionDir = path.join(SUB_BOTS_DIR, cleanPhone);
    const credsPath = path.join(sessionDir, 'creds.json');
    try {
        if (fs.existsSync(sessionDir)) {
            let isRegistered = false;
            if (fs.existsSync(credsPath)) {
                try {
                    const c = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
                    if (c && c.registered) isRegistered = true;
                } catch (_) {}
            }
            if (!isRegistered) {
                purgeDeadSubBot(cleanPhone, sessionDir);
                console.log(`🧹 [Sub-Bot Pairing] تم تنظيف وحذف مجلد الجلسة غير المكتملة (+${cleanPhone})`);
            }
        }
    } catch (_) {}

    return { success: true, message: 'تم إلغاء عملية التنصيب بنجاح ❌' };
}

/**
 * إيقاف بوت فرعي عن العمل عن بُعد
 */
export async function stopSubBot(phone) {
    const cleanPhone = cleanPhoneNumber(phone);
    const registry = loadSubBotsRegistry();

    if (!registry[cleanPhone]) {
        return { success: false, message: `⚠️ البوت الفرعي (+${cleanPhone}) غير موجود بالسجل!` };
    }

    const active = activeSubBots.get(cleanPhone);
    if (active && active.sock) {
        try {
            active.sock.end(new Error('Manual shutdown by master owner'));
        } catch (_) {}
    }
    activeSubBots.delete(cleanPhone);

    registry[cleanPhone].status = 'stopped';
    saveSubBotsRegistry(registry);

    if (typeof global.onSubBotConfigUpdatedForBridge === 'function') {
        try { global.onSubBotConfigUpdatedForBridge(cleanPhone, registry[cleanPhone]); } catch (_) {}
    }

    return { success: true, message: `🛑 تم إيقاف البوت الفرعي (+${cleanPhone}) بنجاح!` };
}

/**
 * إعادة تشغيل بوت فرعي موقوف
 */
export async function startSubBotRemote(phone, mainConn) {
    const cleanPhone = cleanPhoneNumber(phone);
    if (cleanPhone) unmarkDeletedSubBot(cleanPhone);
    const registry = loadSubBotsRegistry();

    if (!registry[cleanPhone]) {
        return { success: false, message: `⚠️ البوت الفرعي (+${cleanPhone}) غير موجود بالسجل!` };
    }

    registry[cleanPhone].status = 'active';
    saveSubBotsRegistry(registry);

    if (typeof global.onSubBotConfigUpdatedForBridge === 'function') {
        try { global.onSubBotConfigUpdatedForBridge(cleanPhone, registry[cleanPhone]); } catch (_) {}
    }

    const started = await bootSubBot(cleanPhone, registry[cleanPhone], mainConn);
    if (started) {
        return { success: true, message: `⚡ تم تشغيل البوت الفرعي (+${cleanPhone}) بنجاح!` };
    } else {
        return { success: false, message: `❌ فشل إعادة تشغيل البوت (+${cleanPhone}). تأكد من وجود ملفات الجلسة.` };
    }
}

/**
 * حذف بوت فرعي وملفاته نهائياً وإشعار رقم البوت بإعادة التنصيب فقط إذا قام الحج شادو بالحذف للتحديثات
 * وضمان عدم استرجاعه نهائياً بعد أي تحديث أو Git pull إلا في حال قيام صاحبه بإعادة تنصيبه مجدداً
 */
export async function deleteSubBotRemote(phone, mainConn = null, notifyOwner = false) {
    const cleanPhone = cleanPhoneNumber(phone);
    if (!cleanPhone) {
        return { success: false, message: '❌ رقم هاتف غير صالح!' };
    }

    const registry = loadSubBotsRegistry();
    const botData = registry[cleanPhone] || null;

    // 1. تسجيل الرقم في قائمة المحذوفات الدائمة فوراً لمنع استرجاعه نهائياً بعد أي تحديث
    recordDeletedSubBot(cleanPhone);

    // إرسال إشعار لرقم البوت الفرعي فقط عندما يقوم المطور الأساسي (شادو) بالحذف للتحديثات
    if (notifyOwner && mainConn && cleanPhone) {
        const targetBotName = botData?.botName || 'بوتك الفرعي';
        const botPhoneJid = `${cleanPhone}@s.whatsapp.net`;
        try {
            const notifyMsg = 
                `⚠️ *إشعار هام من إدارة شادو بوت* 👑🤖\n\n` +
                `عذراً يا فنان/ة، تم إلغاء تنصيب بوتك (${targetBotName}) مؤقتاً نظراً لإجراء تحديثات وتطويرات جديدة شاملة على السيرفر.\n\n` +
                `🔄 *معلش أنصبه تاني* للاستفادة من أحدث المميزات والإصلاحات والتطويرات الجديدة!\n` +
                `✨ فقط افتح الشات الخاص مع البوت واكتب *(تنصيب)* واتبع الخطوات البسيطة للربط بكود جديد مجاناً ❤️`;
            await mainConn.sendMessage(botPhoneJid, { text: notifyMsg });
        } catch (err) {
            console.error(`خطأ في إرسال إشعار الحذف لرقم البوت الفرعي (+${cleanPhone}):`, err?.message || err);
        }
    }

    // 2. إيقاف الجلسة النشطة في الذاكرة
    const active = activeSubBots.get(cleanPhone);
    if (active && active.sock) {
        try {
            active.sock.end(new Error('Sub-bot uninstalled'));
        } catch (_) {}
    }
    activeSubBots.delete(cleanPhone);

    // 3. مسح البوت من السجلات وقاعدة البيانات وحفظها
    if (registry[cleanPhone]) {
        delete registry[cleanPhone];
    }
    saveSubBotsRegistry(registry);
    removeSavedBotProfile(cleanPhone);

    // 4. مسح ملفات الجلسة من القرص نهائياً ومن السحابة ولوحة الأدمن
    const sessionDir = path.join(SUB_BOTS_DIR, cleanPhone);
    try {
        if (fs.existsSync(sessionDir)) {
            const cfgPath = path.join(sessionDir, 'config.json');
            const credsPath = path.join(sessionDir, 'creds.json');
            if (fs.existsSync(cfgPath)) try { fs.unlinkSync(cfgPath); } catch (_) {}
            if (fs.existsSync(credsPath)) try { fs.unlinkSync(credsPath); } catch (_) {}
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
    } catch (_) {}

    if (typeof global.onSubBotRemovedForBridge === 'function') {
        try { global.onSubBotRemovedForBridge(cleanPhone); } catch (_) {}
    }

    return { 
        success: true, 
        message: notifyOwner 
            ? `🗑️ تم حذف البوت الفرعي (+${cleanPhone}) وملفاته نهائياً بنجاح وإرسال إشعار التحديث لصاحبه! ✅`
            : `🗑️ تم حذف البوت الفرعي (+${cleanPhone}) وملفاته نهائياً بنجاح في صمت تام دون إرسال أي إشعار لصاحبه! 🤫`
    };
}

/**
 * 🧹 تنظيف البوتات الميتة أو التي لم يكتمل ربطها تلقائياً (Zombies / Unlinked / Dead Sessions)
 */
export function cleanUnlinkedSubBots() {
    try {
        const deletedList = loadDeletedSubBots();
        const registry = loadSubBotsRegistry() || {};
        let regModified = false;
        const removedPhones = [];
        const now = Date.now();

        // 1. فحص مجلد sessions/sub_bots
        if (fs.existsSync(SUB_BOTS_DIR)) {
            const dirs = fs.readdirSync(SUB_BOTS_DIR);
            for (const d of dirs) {
                const phone = cleanPhoneNumber(d) || d;
                const sessionPath = path.join(SUB_BOTS_DIR, d);
                try {
                    const stats = fs.statSync(sessionPath);
                    if (!stats.isDirectory()) continue;

                    if (activePairingSockets.has(phone) || bootingPhones.has(phone)) continue;
                    if (activeSubBots.has(phone) && activeSubBots.get(phone)?.sock?.user?.id) continue;

                    const credsPath = path.join(sessionPath, 'creds.json');
                    let isRegistered = false;

                    if (fs.existsSync(credsPath)) {
                        try {
                            const credsData = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
                            if (credsData.registered === true && (credsData.me?.id || credsData.me?.jid)) {
                                isRegistered = true;
                            }
                        } catch (_) {}
                    }

                    const regEntry = registry[phone];
                    const isDeadStatus = regEntry?.status === 'loggedOut' || regEntry?.status === 'banned';

                    // إذا كان البوت مسجل خروج/محظور أو غير مسجل ومر على إنشائه أكثر من 4 دقائق
                    const ageMs = now - stats.mtimeMs;
                    if (isDeadStatus || (!isRegistered && ageMs > 240000)) {
                        console.log(`🧹 [Auto-Cleanup] مسح جلسة بوت غير شغال/غير مربوط (+${phone}) تلقائياً لتنظيف السيرفر...`);
                        try {
                            fs.rmSync(sessionPath, { recursive: true, force: true });
                        } catch (_) {}
                        if (registry[phone]) {
                            delete registry[phone];
                            regModified = true;
                        }
                        removedPhones.push(phone);
                    }
                } catch (_) {}
            }
        }

        // 2. فحص السجل وحذف أي بوت ميت أو معلق لم يكتمل تسجيله أو فقد ملف الجلسة
        for (const [phone, data] of Object.entries(registry)) {
            const cleanP = cleanPhoneNumber(phone) || phone;
            if (deletedList.has(cleanP)) {
                delete registry[phone];
                regModified = true;
                removedPhones.push(cleanP);
                continue;
            }
            if (activePairingSockets.has(cleanP) || bootingPhones.has(cleanP) || activeSubBots.has(cleanP)) continue;

            const sessionPath = path.join(SUB_BOTS_DIR, cleanP);
            const credsPath = path.join(sessionPath, 'creds.json');
            let isRegistered = false;
            if (fs.existsSync(credsPath)) {
                try {
                    const credsData = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
                    if (credsData.registered === true && (credsData.me?.id || credsData.me?.jid)) isRegistered = true;
                } catch (_) {}
            }

            const isDead = data?.status === 'loggedOut' || data?.status === 'banned';
            const isStalePairing = data?.status === 'pairing' || data?.status === 'pending';
            const installedAtMs = data?.installedAt ? new Date(data.installedAt).getTime() : 0;
            const pastPairingGrace = !installedAtMs || (now - installedAtMs) > 240000;

            if (isDead || ((isStalePairing || !isRegistered) && pastPairingGrace)) {
                console.log(`🧹 [Auto-Cleanup] إزالة سجل بوت غير شغال (+${cleanP}) تلقائياً من السجل ولوحة الأدمن.`);
                try {
                    if (fs.existsSync(sessionPath)) fs.rmSync(sessionPath, { recursive: true, force: true });
                } catch (_) {}
                delete registry[phone];
                regModified = true;
                removedPhones.push(cleanP);
            }
        }

        if (regModified) {
            saveSubBotsRegistry(registry);
            console.log('✨ [Auto-Cleanup] تم تحديث السجل وتنظيف البوتات غير الشغالة بنجاح.');
        }

        if (typeof global.onSubBotRemovedForBridge === 'function') {
            for (const p of removedPhones) {
                try { global.onSubBotRemovedForBridge(p); } catch (_) {}
            }
        }
    } catch (err) {
        console.error('❌ خطأ في تنظيف البوتات غير المربوطة:', err?.message || err);
    }
}

/**
 * مسح وحذف جميع البوتات الفرعية وجلساتها وسجلاتها بالكامل نهائياً
 */
export async function clearAllSubBots() {
    const registry = loadSubBotsRegistry();
    const removedPhones = new Set();
    for (const p of Object.keys(registry)) {
        recordDeletedSubBot(p);
        removedPhones.add(cleanPhoneNumber(p) || p);
    }
    for (const [phone, item] of activeSubBots.entries()) {
        recordDeletedSubBot(phone);
        removedPhones.add(cleanPhoneNumber(phone) || phone);
        if (item && item.sock) {
            try {
                item.sock.end(new Error('All sub-bots cleared by master owner'));
            } catch (_) {}
        }
    }
    activeSubBots.clear();
    saveSubBotsRegistry({});

    try {
        if (fs.existsSync(SUB_BOTS_DIR)) {
            fs.rmSync(SUB_BOTS_DIR, { recursive: true, force: true });
        }
    } catch (_) {}

    if (typeof global.onSubBotRemovedForBridge === 'function') {
        for (const p of removedPhones) {
            try { global.onSubBotRemovedForBridge(p); } catch (_) {}
        }
    }

    return { success: true, message: '🗑️ تم إيقاف وحذف جميع البوتات الفرعية وملفاتها وسجلاتها بالكامل نهائياً بنجاح!' };
}

/**
 * تحديث اسم البوت الفرعي
 */
export function updateSubBotName(phone, newName) {
    const cleanPhone = cleanPhoneNumber(phone);
    if (!cleanPhone || !newName) return false;

    const registry = loadSubBotsRegistry();
    if (registry[cleanPhone]) {
        registry[cleanPhone].botName = newName;
        saveSubBotsRegistry(registry);
    }

    const sessionDir = path.join(SUB_BOTS_DIR, cleanPhone);
    const cfgPath = path.join(sessionDir, 'config.json');
    if (fs.existsSync(cfgPath)) {
        try {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            cfg.botName = newName;
            fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        } catch (_) {}
    }

    const active = activeSubBots.get(cleanPhone);
    if (active) {
        active.cfg.botName = newName;
        if (active.sock) active.sock.botName = newName;
    }

    return true;
}

/**
 * تحديث اسم النداء للبوت الفرعي
 */
export function updateSubBotCallName(phone, newCallName) {
    const cleanPhone = cleanPhoneNumber(phone);
    if (!cleanPhone || !newCallName) return false;

    const registry = loadSubBotsRegistry();
    if (registry[cleanPhone]) {
        registry[cleanPhone].callName = newCallName;
        saveSubBotsRegistry(registry);
    }

    const sessionDir = path.join(SUB_BOTS_DIR, cleanPhone);
    const cfgPath = path.join(sessionDir, 'config.json');
    if (fs.existsSync(cfgPath)) {
        try {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            cfg.callName = newCallName;
            fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        } catch (_) {}
    }

    const active = activeSubBots.get(cleanPhone);
    if (active) {
        active.cfg.callName = newCallName;
        if (active.sock) active.sock.callName = newCallName;
    }

    return true;
}

/**
 * تحديث شخصية البوت الفرعي (محترم أو قليل الأدب)
 */
export function updateSubBotPersonality(phone, newPersonality) {
    const cleanPhone = cleanPhoneNumber(phone);
    if (!cleanPhone || !newPersonality) return false;

    const personalityValue = (newPersonality === 'bad' || newPersonality === 'قليل الأدب' || newPersonality === 'قليل ادب') ? 'bad' : 'respectful';

    const registry = loadSubBotsRegistry();
    if (registry[cleanPhone]) {
        registry[cleanPhone].personality = personalityValue;
        saveSubBotsRegistry(registry);
    }

    const sessionDir = path.join(SUB_BOTS_DIR, cleanPhone);
    const cfgPath = path.join(sessionDir, 'config.json');
    if (fs.existsSync(cfgPath)) {
        try {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            cfg.personality = personalityValue;
            fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        } catch (_) {}
    }

    const active = activeSubBots.get(cleanPhone);
    if (active) {
        active.cfg.personality = personalityValue;
        if (active.sock) active.sock.personality = personalityValue;
    }

    return true;
}

/**
 * تحديث نوع / جنس البوت الفرعي (ذكر أو أنثى)
 */
export function updateSubBotGender(phone, newGender) {
    const cleanPhone = cleanPhoneNumber(phone);
    if (!cleanPhone || !newGender) return false;

    const genderValue = (newGender === 'female' || newGender === 'أنثى' || newGender === 'انثى' || newGender === 'بنت') ? 'female' : 'male';

    const registry = loadSubBotsRegistry();
    if (registry[cleanPhone]) {
        registry[cleanPhone].gender = genderValue;
        saveSubBotsRegistry(registry);
    }

    const sessionDir = path.join(SUB_BOTS_DIR, cleanPhone);
    const cfgPath = path.join(sessionDir, 'config.json');
    if (fs.existsSync(cfgPath)) {
        try {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            cfg.gender = genderValue;
            fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        } catch (_) {}
    }

    const active = activeSubBots.get(cleanPhone);
    if (active) {
        active.cfg.gender = genderValue;
        if (active.sock) active.sock.gender = genderValue;
    }

    return true;
}

/**
 * تحديث قائمة الحجاج للبوت الفرعي (إضافة أو إزالة مع دعم الحج الفرعي والأساسي وتعدد المعرفات PN/LID)
 */
export function updateSubBotHajj(phone, targetIds, action = 'add', rank = 'assistant') {
    const cleanPhone = cleanPhoneNumber(phone) || String(phone || '').replace(/[^0-9]/g, '');
    if (!cleanPhone) return false;

    const rawList = Array.isArray(targetIds) ? targetIds : [targetIds];
    const targetAliases = new Set();
    for (const raw of rawList) {
        if (!raw) continue;
        const digits = String(raw).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        if (!digits) continue;
        targetAliases.add(digits);
        const cp = cleanPhoneNumber(digits);
        if (cp) targetAliases.add(cp);
        if (cp && cp.startsWith('201') && cp.length === 12) {
            targetAliases.add('0' + cp.slice(2));
        }
    }
    const aliases = Array.from(targetAliases);
    if (aliases.length === 0) return false;

    const applyToCfg = (cfg) => {
        if (!cfg || typeof cfg !== 'object') return;
        if (!Array.isArray(cfg.subHajjUsers)) cfg.subHajjUsers = [];
        if (!Array.isArray(cfg.subMainHajjUsers)) cfg.subMainHajjUsers = [];
        if (!Array.isArray(cfg.hajjAliasGroups)) cfg.hajjAliasGroups = [];

        const protectedOwnerSet = new Set(['201129249396', '01129249396', '194961618301016']);
        if (cfg.adminPhone) {
            const ap = cleanPhoneNumber(cfg.adminPhone) || String(cfg.adminPhone).replace(/[^0-9]/g, '');
            if (ap) {
                protectedOwnerSet.add(ap);
                if (ap.startsWith('201') && ap.length === 12) protectedOwnerSet.add('0' + ap.slice(2));
            }
        }
        if (cfg.adminLid) {
            const al = String(cfg.adminLid).replace(/[^0-9]/g, '');
            if (al) protectedOwnerSet.add(al);
        }
        if (cfg.adminJid) {
            const aj = String(cfg.adminJid).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
            if (aj) protectedOwnerSet.add(aj);
        }

        if (action === 'add') {
            if (aliases.length > 1) {
                const restGroups = [];
                const merged = new Set(aliases);
                for (const grp of cfg.hajjAliasGroups) {
                    if (Array.isArray(grp) && grp.some(x => targetAliases.has(x))) {
                        for (const x of grp) merged.add(x);
                    } else if (Array.isArray(grp)) {
                        restGroups.push(grp);
                    }
                }
                restGroups.push(Array.from(merged));
                cfg.hajjAliasGroups = restGroups;
            }
            if (rank === 'main') {
                for (const a of aliases) {
                    if (!cfg.subMainHajjUsers.includes(a)) cfg.subMainHajjUsers.push(a);
                }
                // ترقية من فرعي إلى أساسي: إزالته من قائمة الفرعي إن وجد ليبقى في رتبته الأعلى فقط
                cfg.subHajjUsers = cfg.subHajjUsers.filter(u => !targetAliases.has(getCleanNumber(u)));
            } else {
                for (const a of aliases) {
                    if (!cfg.subHajjUsers.includes(a)) cfg.subHajjUsers.push(a);
                }
            }
        } else {
            // توسيع البحث بكل المعرفات المرتبطة لهذا الشخص (PN + 01x + LID)
            const expandedSet = new Set(aliases);
            for (const grp of cfg.hajjAliasGroups) {
                if (Array.isArray(grp) && grp.some(x => expandedSet.has(x))) {
                    for (const x of grp) expandedSet.add(x);
                }
            }
            // حماية المالك الأصلي للبوت الفرعي والحج شادو من الإزالة
            const removable = new Set(Array.from(expandedSet).filter(a => !protectedOwnerSet.has(a)));
            if (removable.size === 0) return;

            const shouldKeep = (u) => {
                const cu = getCleanNumber(u);
                const cpn = cu ? cleanPhoneNumber(cu) : '';
                return !removable.has(cu) && (!cpn || !removable.has(cpn));
            };

            if (rank === 'assistant') {
                cfg.subHajjUsers = cfg.subHajjUsers.filter(shouldKeep);
            } else {
                // 'main' أو 'all': تنزيل كامل من الحج الفرعي والأساسي ومن أي بقايا سابقة في adminNumbers لغير المالك
                cfg.subHajjUsers = cfg.subHajjUsers.filter(shouldKeep);
                cfg.subMainHajjUsers = cfg.subMainHajjUsers.filter(shouldKeep);
                if (Array.isArray(cfg.adminNumbers)) {
                    cfg.adminNumbers = cfg.adminNumbers.filter(u => {
                        const cu = getCleanNumber(u);
                        if (protectedOwnerSet.has(cu)) return true;
                        return shouldKeep(u);
                    });
                }
            }
        }
    };

    const registry = loadSubBotsRegistry();
    if (registry[cleanPhone]) {
        applyToCfg(registry[cleanPhone]);
        saveSubBotsRegistry(registry);
    }

    const sessionDir = path.join(SUB_BOTS_DIR, cleanPhone);
    const cfgPath = path.join(sessionDir, 'config.json');
    if (fs.existsSync(cfgPath)) {
        try {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            applyToCfg(cfg);
            fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        } catch (_) {}
    }

    const active = activeSubBots.get(cleanPhone);
    if (active) {
        if (active.cfg) applyToCfg(active.cfg);
        if (active.sock && active.sock.subBotConfig) {
            applyToCfg(active.sock.subBotConfig);
        }
    }
    return true;
}

/**
 * تعديل ونقل ملكية الحج الأساسي للبوت الفرعي بالكامل
 */
export function updateSubBotMainOwner(botPhone, newAdminPhone, newAdminLid = '') {
    const cleanBot = cleanPhoneNumber(botPhone);
    const cleanAdmin = cleanPhoneNumber(newAdminPhone);
    if (!cleanBot || !cleanAdmin) return false;

    const registry = loadSubBotsRegistry();
    if (!registry[cleanBot]) return false;

    const adminLocal = (cleanAdmin.startsWith('201') && cleanAdmin.length === 12) ? ('01' + cleanAdmin.slice(2)) : '';
    const adminNumbersList = [
        cleanAdmin,
        adminLocal,
        `+${cleanAdmin}`,
        newAdminLid,
        `${cleanAdmin}@s.whatsapp.net`,
        newAdminLid ? `${newAdminLid}@lid` : '',
        adminLocal ? `${adminLocal}@s.whatsapp.net` : ''
    ].filter(Boolean);

    registry[cleanBot].adminPhone = cleanAdmin;
    if (newAdminLid) registry[cleanBot].adminLid = newAdminLid;
    registry[cleanBot].adminJid = `${cleanAdmin}@s.whatsapp.net`;
    registry[cleanBot].adminNumbers = adminNumbersList;
    saveSubBotsRegistry(registry);

    const sessionDir = path.join(SUB_BOTS_DIR, cleanBot);
    const cfgPath = path.join(sessionDir, 'config.json');
    if (fs.existsSync(cfgPath)) {
        try {
            const currentCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            currentCfg.adminPhone = cleanAdmin;
            if (newAdminLid) currentCfg.adminLid = newAdminLid;
            currentCfg.adminJid = `${cleanAdmin}@s.whatsapp.net`;
            currentCfg.adminNumbers = adminNumbersList;
            fs.writeFileSync(cfgPath, JSON.stringify(currentCfg, null, 2), 'utf8');
        } catch (_) {}
    }

    if (activeSubBots.has(cleanBot)) {
        const active = activeSubBots.get(cleanBot);
        if (active.cfg) {
            active.cfg.adminPhone = cleanAdmin;
            if (newAdminLid) active.cfg.adminLid = newAdminLid;
            active.cfg.adminJid = `${cleanAdmin}@s.whatsapp.net`;
            active.cfg.adminNumbers = adminNumbersList;
        }
        if (active.sock && active.sock.subBotConfig) {
            active.sock.subBotConfig.adminPhone = cleanAdmin;
            if (newAdminLid) active.sock.subBotConfig.adminLid = newAdminLid;
            active.sock.subBotConfig.adminJid = `${cleanAdmin}@s.whatsapp.net`;
            active.sock.subBotConfig.adminNumbers = adminNumbersList;
        }
    }

    // ربط الـ LID برقم الهاتف في scramble_db.json
    if (cleanAdmin && newAdminLid) {
        try {
            const dbPath = path.join(BOT_ROOT, 'scramble_db.json');
            if (fs.existsSync(dbPath)) {
                const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
                if (!db.lidMap) db.lidMap = {};
                db.lidMap[cleanAdmin] = newAdminLid;
                db.lidMap[newAdminLid] = cleanAdmin;
                fs.writeFileSync(dbPath, JSON.stringify(db, null, 2), 'utf8');
            }
        } catch (_) {}
    }

    return true;
}

/**
 * جلب تقرير كامل عن حالة جميع البوتات الفرعية للمالك
 */
export function getSubBotsReport() {
    const registry = loadSubBotsRegistry() || {};
    const deletedList = loadDeletedSubBots();
    let registryModified = false;

    // 1. مزامنة البوتات النشطة في الذاكرة حالياً مع السجل (باستثناء أي بوت محذوف)
    for (const [phone, activeObj] of activeSubBots.entries()) {
        const clean = cleanPhoneNumber(phone);
        if (!clean || deletedList.has(clean)) continue;
        const liveCfg = activeObj.cfg || {};
        const liveSock = activeObj.sock || {};

        if (!registry[clean]) {
            registry[clean] = {
                phone: clean,
                adminPhone: liveCfg.adminPhone || '',
                adminLid: liveCfg.adminLid || '',
                botName: liveSock.botName || liveCfg.botName || 'بوت فرعي',
                callName: liveSock.callName || liveCfg.callName || 'فرعي',
                gender: liveSock.gender || liveCfg.gender || 'male',
                personality: liveSock.personality || liveCfg.personality || 'respectful',
                status: 'active',
                installedAt: new Date().toISOString()
            };
            registryModified = true;
        } else {
            // تحديث بالبيانات الحية المباشرة من الذاكرة إذا تغير أي حقل
            if (liveSock.botName && liveSock.botName !== 'بوت فرعي' && registry[clean].botName !== liveSock.botName) {
                registry[clean].botName = liveSock.botName;
                registryModified = true;
            }
            if (liveSock.callName && liveSock.callName !== 'فرعي' && registry[clean].callName !== liveSock.callName) {
                registry[clean].callName = liveSock.callName;
                registryModified = true;
            }
            if (liveSock.personality && registry[clean].personality !== liveSock.personality) {
                registry[clean].personality = liveSock.personality;
                registryModified = true;
            }
            if (liveSock.gender && registry[clean].gender !== liveSock.gender) {
                registry[clean].gender = liveSock.gender;
                registryModified = true;
            }
            if (liveCfg.adminPhone && registry[clean].adminPhone !== liveCfg.adminPhone) {
                registry[clean].adminPhone = liveCfg.adminPhone;
                registryModified = true;
            }
            if (liveCfg.adminLid && registry[clean].adminLid !== liveCfg.adminLid) {
                registry[clean].adminLid = liveCfg.adminLid;
                registryModified = true;
            }
        }
    }

    // 2. فحص مجلدات الجلسات في sessions/sub_bots لضمان أحدث إعدادات مسجلة على القرص (باستثناء المحذوفات)
    if (fs.existsSync(SUB_BOTS_DIR)) {
        try {
            const dirs = fs.readdirSync(SUB_BOTS_DIR);
            for (const d of dirs) {
                const clean = cleanPhoneNumber(d);
                if (clean && !deletedList.has(clean)) {
                    const cfgFile = path.join(SUB_BOTS_DIR, d, 'config.json');
                    if (fs.existsSync(cfgFile)) {
                        try {
                            const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
                            if (!registry[clean]) {
                                registry[clean] = cfg;
                                registryModified = true;
                            } else {
                                let updated = false;
                                if (cfg.botName && cfg.botName !== 'بوت فرعي' && registry[clean].botName !== cfg.botName) {
                                    registry[clean].botName = cfg.botName;
                                    updated = true;
                                }
                                if (cfg.callName && cfg.callName !== 'فرعي' && registry[clean].callName !== cfg.callName) {
                                    registry[clean].callName = cfg.callName;
                                    updated = true;
                                }
                                if (cfg.personality && registry[clean].personality !== cfg.personality) {
                                    registry[clean].personality = cfg.personality;
                                    updated = true;
                                }
                                if (cfg.gender && registry[clean].gender !== cfg.gender) {
                                    registry[clean].gender = cfg.gender;
                                    updated = true;
                                }
                                if (cfg.adminPhone && registry[clean].adminPhone !== cfg.adminPhone) {
                                    registry[clean].adminPhone = cfg.adminPhone;
                                    updated = true;
                                }
                                if (cfg.adminLid && registry[clean].adminLid !== cfg.adminLid) {
                                    registry[clean].adminLid = cfg.adminLid;
                                    updated = true;
                                }
                                if (updated) registryModified = true;
                            }
                        } catch (_) {}
                    }
                }
            }
        } catch (_) {}
    }

    if (registryModified) {
        saveSubBotsRegistry(registry);
    }

    const phones = Object.keys(registry).filter(p => !deletedList.has(cleanPhoneNumber(p)));
    const total = phones.length;

    let activeCount = 0;
    let stoppedCount = 0;
    const list = [];

    phones.forEach((phone, idx) => {
        const item = registry[phone] || {};
        const cleanP = cleanPhoneNumber(phone);
        const itemPhoneClean = item.phone ? cleanPhoneNumber(item.phone) : null;
        const isRunning = activeSubBots.has(phone) || 
                          (cleanP && activeSubBots.has(cleanP)) || 
                          (itemPhoneClean && activeSubBots.has(itemPhoneClean));
        if (isRunning) activeCount++;
        else stoppedCount++;

        const currentName = String(item.botName || 'بوت فرعي').replace(/[_*`]/g, ' ').trim();
        const currentCall = String(item.callName || currentName).replace(/[_*`]/g, ' ').trim();
        const currentPersonality = (item.personality === 'bad' || item.personality === 'toxic')
            ? 'قليل الأدب 🤬🔥'
            : 'محترم ومؤدب 😇🤍';
        const currentGender = item.gender === 'female' ? 'أنثى 👧' : 'ذكر 👦';
        const displayPhone = item.phone || phone;
        const displayAdmin = item.adminPhone || 'غير محدد';
        const displayLid = item.adminLid ? ` (ID: ${String(item.adminLid).replace(/[_*`]/g, '')})` : '';

        list.push(
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `*${idx + 1}️⃣ ${currentName}* (نداء: ${currentCall})\n` +
            `📱 *رقم البوت:* +${displayPhone}\n` +
            `👑 *الحج الأساسي:* +${displayAdmin}${displayLid}\n` +
            `🎭 *الشخصية:* ${currentPersonality}\n` +
            `🚻 *النوع:* ${currentGender}\n` +
            `🟢 *الحالة:* ${isRunning ? '⚡ شغال الآن' : (item.status === 'banned' ? '🚫 محظور من واتساب (403)' : (item.status === 'loggedOut' ? '🚪 تم تسجيل الخروج' : (item.status === 'stopped' ? '🛑 متوقف' : '⚠️ غير متصل')))}\n` +
            `📅 *تاريخ التنصيب:* ${item.installedAt ? new Date(item.installedAt).toLocaleDateString('ar-EG') : 'غير مسجل'}`
        );
    });

    return {
        total,
        activeCount,
        stoppedCount,
        listText: list.length > 0 ? list.join('\n') : 'لا توجد بوتات فرعية مسجلة حالياً.'
    };
}

/**
 * قائمة بكافة بيانات البوتات الفرعية بالتفصيل للموقع ولوحة تحكم الحج
 */
export function getSubBotsList() {
    getSubBotsReport(); // مزامنة الذاكرة والقرص أولاً
    const registry = loadSubBotsRegistry() || {};
    const deletedList = loadDeletedSubBots();
    let regUpdated = false;

    const list = Object.entries(registry)
        .filter(([p]) => !deletedList.has(cleanPhoneNumber(p)))
        .map(([phone, data]) => {
            const cleanP = cleanPhoneNumber(phone) || phone;
            const isRunning = activeSubBots.has(phone) || (cleanP && activeSubBots.has(cleanP));
            const platform = data.installPlatform || (data.notifyJid?.startsWith('web:') ? 'web' : (data.notifyJid?.startsWith('tg:') ? 'telegram' : 'whatsapp'));
            if (!data.botPassword) {
                data.botPassword = generateSubBotPassword();
                registry[phone] = data;
                regUpdated = true;
            }
            return {
                phone: cleanP,
                botName: data.botName || 'بوت فرعي',
                callName: data.callName || 'فرعي',
                gender: data.gender === 'female' ? 'أنثى' : 'ذكر',
                personality: data.personality === 'bad' ? 'قليل الأدب ومشاكس 😈🔥' : 'محترم ومؤدب 😇🤍',
                adminPhone: data.adminPhone || '201129249396',
                adminLid: data.adminLid || '',
                platform: platform,
                status: isRunning ? 'active' : (data.status || 'stopped'),
                installedAt: data.installedAt ? new Date(data.installedAt).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' }) : 'غير مسجل',
                botPassword: data.botPassword
            };
        });

    if (regUpdated) {
        saveSubBotsRegistry(registry);
    }
    return list;
}

/**
 * البحث عن بيانات البوت الفرعي عبر الباسورد السري الخاص به
 */
export function findSubBotByPassword(password) {
    if (!password) return null;
    const cleanPwd = String(password).trim().toUpperCase();
    const registry = loadSubBotsRegistry() || {};
    const deletedList = loadDeletedSubBots();

    for (const [phone, data] of Object.entries(registry)) {
        const cleanP = cleanPhoneNumber(phone) || phone;
        if (deletedList.has(cleanP)) continue;
        if (data.botPassword && data.botPassword.trim().toUpperCase() === cleanPwd) {
            const isRunning = activeSubBots.has(phone) || (cleanP && activeSubBots.has(cleanP));
            return {
                phone: cleanP,
                botName: data.botName || 'بوت فرعي',
                callName: data.callName || 'فرعي',
                gender: data.gender === 'female' ? 'أنثى' : 'ذكر',
                personality: data.personality === 'bad' ? 'قليل الأدب ومشاكس 😈🔥' : 'محترم ومؤدب 😇🤍',
                adminPhone: data.adminPhone || '201129249396',
                adminLid: data.adminLid || '',
                platform: data.installPlatform || 'web',
                status: isRunning ? 'active' : (data.status || 'stopped'),
                installedAt: data.installedAt ? new Date(data.installedAt).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' }) : 'غير مسجل',
                botPassword: data.botPassword
            };
        }
    }
    return null;
}

/**
 * تعديل إعدادات البوت الفرعي (الاسم، النداء، الجنس، الشخصية)
 */
export async function updateSubBotSettings(phone, { botName, callName, gender, personality }) {
    const cleanPhone = cleanPhoneNumber(phone);
    if (!cleanPhone) return { success: false, message: 'رقم هاتف غير صالح' };

    const registry = loadSubBotsRegistry();
    if (!registry[cleanPhone]) {
        return { success: false, message: 'البوت غير مسجل في السيرفر' };
    }

    const cfg = registry[cleanPhone];
    if (botName && botName.trim()) cfg.botName = botName.trim();
    if (callName && callName.trim()) cfg.callName = callName.trim();
    if (gender) cfg.gender = (gender === 'female' || gender === 'أنثى' || gender === 'بنت') ? 'female' : 'male';
    if (personality) cfg.personality = (personality === 'bad' || personality === 'قليل الأدب' || personality === 'قليل الأدب ومشاكس 😈🔥') ? 'bad' : 'respectful';

    registry[cleanPhone] = cfg;
    saveSubBotsRegistry(registry);

    // تحديث ملف الجلسة على القرص
    const sessionCfgPath = path.join(SUB_BOTS_DIR, cleanPhone, 'config.json');
    try {
        if (fs.existsSync(path.dirname(sessionCfgPath))) {
            fs.writeFileSync(sessionCfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        }
    } catch (_) {}

    // تحديث السوكيت النشط في الذاكرة إن وجد
    const active = activeSubBots.get(cleanPhone);
    if (active && active.sock) {
        active.sock.subBotConfig = cfg;
    }

    if (typeof global.onSubBotConfigUpdatedForBridge === 'function') {
        try { global.onSubBotConfigUpdatedForBridge(cleanPhone, cfg); } catch (_) {}
    }

    return { success: true, message: 'تم حفظ وتحديث إعدادات البوت بنجاح! 🚀', bot: cfg };
}

const UPDATES_TRACKER_FILE = path.join(BOT_ROOT, 'broadcasted_updates.json');

/**
 * تحميل سجل التحديثات المذاعة للبوتات الفرعية
 */
export function loadBroadcastedUpdates() {
    try {
        if (fs.existsSync(UPDATES_TRACKER_FILE)) {
            return JSON.parse(fs.readFileSync(UPDATES_TRACKER_FILE, 'utf8'));
        }
    } catch (_) {}
    return { broadcastedIds: [], history: [] };
}

/**
 * حفظ سجل التحديثات المذاعة
 */
export function saveBroadcastedUpdates(data) {
    try {
        fs.writeFileSync(UPDATES_TRACKER_FILE, JSON.stringify(data, null, 2), 'utf8');
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * قائمة التحديثات والميزات الجديدة المسجلة في النظام
 * أي ميزة جديدة تضاف هنا يتم بثها تلقائياً لجميع أصحاب البوتات الفرعية عند تشغيل البوت
 */
export const SYSTEM_FEATURE_UPDATES = [
    {
        id: 'feat_image_v1',
        title: 'أمر الصور الشامل والرسم بالذكاء الاصطناعي (صوره)',
        message:
            `📢 *تحديث جديد ومميز في شادو بوت!* 🚀✨\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `مرحباً يا حج! تم إضافة وتفعيل ميزة جديدة في البوت وبوتك الفرعي:\n\n` +
            `🖼️ *أمر الصور الشامل والذكاء الاصطناعي (صوره)*:\n` +
            `صار بإمكانك وبإمكان أي عضو في جروباتك طلب أي صورة في العالم أو رسم وتخيل أي فكرة بالذكاء الاصطناعي مع توقيع اسم البوت الرسمي في أسفل الصورة تلقائياً!\n\n` +
            `📌 *طريقة استخدام الميزة الجديدة:*\n` +
            `1️⃣ *البحث عن أي صورة في العالم:*\n` +
            `• اكتب: *صوره [اسم أي شخص أو شيء]*\n` +
            `• مثال: *صوره ميسي وهو رافع كاس العالم*\n` +
            `• مثال: *صوره خلفيات سيارات فخمة 4k*\n\n` +
            `2️⃣ *الرسم والتخيل بالذكاء الاصطناعي (AI):*\n` +
            `• اكتب: *صوره ai [الوصف اللي في خيالك]* أو *صوره تخيل [الوصف]*\n` +
            `• مثال: *صوره ai قطة بتشرب قهوة على القمر*\n` +
            `• مثال: *صوره تخيل قلعة فرعونية في المستقبل لسنة 3000*\n\n` +
            `⚡ *أبرز المميزات:*\n` +
            `✅ فهم اللهجة المصرية وترجمة فورية احترافية بدون أخطاء\n` +
            `✅ دقة فائقة HD مع تجنب أي صور تالفة نهائياً\n` +
            `✅ وضع علامة وتوقيع باسم البوت في الزاوية اليمنى بالأسفل تلقائياً\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `👑 *فريق تطوير شادو بوت يتمنى لكم تجربة ممتعة ومميزة!*`
    },
    {
        id: 'feat_accept_egyptian_requests_v1',
        title: 'أمر قبول طلبات الانضمام المصرية فقط (اقبل طلبات مصري)',
        message:
            `📢 *تحديث وتطوير جديد في شادو بوت!* 🇪🇬✨\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `مرحباً يا حج! تم إضافة وتفعيل أمر جديد في بوتك:\n\n` +
            `🇪🇬 *أمر قبول طلبات الانضمام المصرية فقط (اقبل طلبات مصري)*:\n` +
            `دلوقتي المشرفين يقدرو يقبلو طلبات الانضمام المعلقة في الجروب للأرقام المصرية فقط (+20) مع إمكانية تحديد العدد المطلوب!\n\n` +
            `📌 *طريقة استخدام الأمر في الجروب:*\n` +
            `1️⃣ *لقبول عدد معين من الطلبات المصرية:* \n` +
            `• اكتب: *اقبل طلبات مصري [العدد]*\n` +
            `• مثال: \`اقبل طلبات مصري 10\` أو \`اقبل طلبات مصري 25\`\n\n` +
            `2️⃣ *لقبول كل الطلبات المصرية المعلقة:* \n` +
            `• اكتب: *اقبل طلبات مصري*\n\n` +
            `🛑 *للإيقاف في أي وقت:* اكتب \`وقف طلبات\`\n\n` +
            `🧪 *تنبيه هـام:* \n` +
            `⚠️ *الأمر تم إضافته حديثاً وما زال تحت التجربة حالياً!* 🧪\n` +
            `يرجى تجربته في جروباتكم، وإذا واجهتكم أي ملاحظة بلغوا المطور فوراً لتطويره.\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `👑 *فريق تطوير شادو بوت يتمنى لكم تجربة ممتازة وممتعة!*`
    }
];

/**
 * إرسال إذاعة أو إشعار بميزة جديدة إلى أصحاب جميع البوتات الفرعية
 */
export async function broadcastUpdateToSubBots(mainConn, messageText, updateId = null) {
    if (!mainConn) return { success: false, message: 'اتصال البوت الرئيسي غير متوفر' };

    const registry = loadSubBotsRegistry() || {};
    const allBots = new Map();

    // 1. جمع البوتات من السجل
    for (const [phone, cfg] of Object.entries(registry)) {
        if (cfg) allBots.set(cleanPhoneNumber(phone), cfg);
    }

    // 2. جمع أي بوتات من مجلدات الجلسات غير المسجلة بالسجل
    if (fs.existsSync(SUB_BOTS_DIR)) {
        try {
            const dirs = fs.readdirSync(SUB_BOTS_DIR);
            for (const d of dirs) {
                const clean = cleanPhoneNumber(d);
                if (!allBots.has(clean)) {
                    const cfgFile = path.join(SUB_BOTS_DIR, d, 'config.json');
                    if (fs.existsSync(cfgFile)) {
                        try {
                            const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
                            allBots.set(clean, cfg);
                        } catch (_) {}
                    }
                }
            }
        } catch (_) {}
    }

    const botList = Array.from(allBots.values());
    if (botList.length === 0) {
        return { success: true, total: 0, sentCount: 0, failedCount: 0, message: 'لا توجد أي بوتات فرعية مسجلة حالياً.' };
    }

    console.log(`📢 [Broadcast] بدء إرسال التحديث لـ ${botList.length} بوت فرعي...`);

    let sentCount = 0;
    let failedCount = 0;
    const notifiedAdmins = new Set();

    for (const cfg of botList) {
        const adminPhone = cleanPhoneNumber(cfg.adminPhone || cfg.phone);
        if (!adminPhone) continue;

        const botTitle = cfg.botName || 'بوتك الفرعي';
        const customMessage = 
            `🤖 *إشعار موجه لبوتك: [ ${botTitle} ]* ✨\n` +
            `📱 رقم البوت: +${cfg.phone || adminPhone}\n\n` +
            messageText;

        const targetJid = `${adminPhone}@s.whatsapp.net`;

        try {
            await mainConn.sendMessage(targetJid, { text: customMessage });
            sentCount++;
            notifiedAdmins.add(adminPhone);
            console.log(`✅ [Broadcast] تم إرسال الإشعار لحج البوت (${botTitle}) على الرقم (+${adminPhone})`);
        } catch (e) {
            console.error(`❌ [Broadcast] فشل الإرسال لحج البوت (${botTitle}) على (+${adminPhone}):`, e?.message || e);
            failedCount++;
        }

        // إذا كان البوت الفرعي نفسه نشطاً، نرسل أيضاً تنبيهاً عبر سوكيت البوت الفرعي
        const activeSub = activeSubBots.get(cleanPhoneNumber(cfg.phone));
        if (activeSub && activeSub.sock) {
            try {
                await activeSub.sock.sendMessage(targetJid, { 
                    text: `📢 *تنبيه من بوتك (${botTitle}):*\nتم تفعيل أحدث التحديثات والميزات على بوتك بنجاح! 🚀` 
                });
            } catch (_) {}
        }

        // تأخير ثانية ونصف بين كل رسالة لحماية البوت من ليميت واتساب
        await new Promise(r => setTimeout(r, 1500));
    }

    // تسجيل التحديث في ملف السجل إذا كان له updateId
    if (updateId) {
        const tracker = loadBroadcastedUpdates();
        if (!tracker.broadcastedIds.includes(updateId)) {
            tracker.broadcastedIds.push(updateId);
            tracker.history.push({
                updateId,
                timestamp: Date.now(),
                sentCount,
                failedCount,
                total: botList.length
            });
            saveBroadcastedUpdates(tracker);
        }
    }

    return {
        success: true,
        total: botList.length,
        sentCount,
        failedCount,
        message: `تم الإرسال بنجاح إلى ${sentCount} من أصحاب البوتات الفرعية.`
    };
}

/**
 * فحص وإرسال أي تحديثات جديدة معلقة لم يتم إرسالها بعد للبوتات الفرعية
 * (تم تعطيل الإرسال التلقائي بناء على رغبة المطور، والاعتماد على أمر الإذاعة اليدوي)
 */
export async function checkAndBroadcastPendingUpdates(mainConn) {
    return;
}
