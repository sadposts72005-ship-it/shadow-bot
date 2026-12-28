import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import {
    requestSubBotPairing,
    cancelSubBotPairing,
    stopSubBot,
    startSubBotRemote,
    deleteSubBotRemote,
    cleanPhoneNumber,
    getSubBotsList,
    activeSubBots,
    activePairingSockets,
    findSubBotByPassword,
    updateSubBotSettings,
    generateSubBotPassword,
    loadSubBotsRegistry,
    saveSubBotsRegistry,
    loadDeletedSubBots,
    getWorkingSubBotsCount
} from './subbot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_ROOT = path.resolve(__dirname, '..');

// 📄 قراءة ملف .env تلقائياً (لدعم استضافة Wispbyte وغيرها بدون أي مكتبات إضافية)
try {
    const envPath = path.join(BOT_ROOT, '.env');
    if (fs.existsSync(envPath)) {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) continue;
            const eqIdx = line.indexOf('=');
            if (eqIdx <= 0) continue;
            const key = line.slice(0, eqIdx).trim();
            let val = line.slice(eqIdx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
            if (key && !process.env[key]) {
                process.env[key] = val;
            }
        }
    }
} catch (_) {}

const SUB_BOTS_REGISTRY = path.join(BOT_ROOT, 'sessions', 'sub_bots_registry.json');
const SUB_BOTS_DIR = path.join(BOT_ROOT, 'sessions', 'sub_bots');
const ISSUES_DB_FILE = path.join(BOT_ROOT, 'sessions', 'issues_db.json');

const RTDB_URL = (process.env.FIREBASE_RTDB_URL || 'https://shadow-bott-default-rtdb.firebaseio.com').replace(/\/+$/, '');

function resolveStableWorkerId() {
    if (process.env.WORKER_ID && process.env.WORKER_ID.trim()) {
        return process.env.WORKER_ID.trim();
    }
    const isCluster = Boolean(process.env.NODE_ROLE === 'worker' || process.env.WORKER_ROLE === 'worker');
    if (!isCluster) return 'worker_main';
    const idFile = path.join(BOT_ROOT, 'sessions', '.worker_id');
    try {
        if (fs.existsSync(idFile)) {
            const saved = fs.readFileSync(idFile, 'utf8').trim();
            if (saved) return saved;
        }
        const generated = 'worker_' + Math.random().toString(36).substring(2, 7);
        fs.mkdirSync(path.dirname(idFile), { recursive: true });
        fs.writeFileSync(idFile, generated, 'utf8');
        return generated;
    } catch (_) {
        return 'worker_' + Math.random().toString(36).substring(2, 7);
    }
}

export const WORKER_ID = resolveStableWorkerId();
const WORKER_STARTED_AT = Date.now();
const CLUSTER_BACKUP_KEY = crypto.createHash('sha256').update('ShadowBot_Cluster_Session_Vault_2026_v1').digest();
const lastCloudBackupAt = new Map();
const lastLiveMetaDigest = new Map();
const BACKUP_DEBOUNCE_MS = 8 * 60 * 60 * 1000; // كل 8 ساعات للنسخ الاحتياطي التلقائي لتوفير الباندويث مع حفظ فوري عند أي ربط أو تعديل

let isBridgeStarted = false;
const processedTaskIds = new Set();

function loadIssuesDB() {
    try {
        if (fs.existsSync(ISSUES_DB_FILE)) {
            return JSON.parse(fs.readFileSync(ISSUES_DB_FILE, 'utf8') || '[]');
        }
    } catch (_) {}
    return [];
}

function saveIssuesDB(issues) {
    try {
        const dir = path.dirname(ISSUES_DB_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(ISSUES_DB_FILE, JSON.stringify(issues, null, 2), 'utf8');
    } catch (_) {}
}

function buildSubBotMetaRecord(phone, data = {}, isConnOverride = null) {
    const cleanP = cleanPhoneNumber(phone) || phone;
    const isConn = isConnOverride !== null ? isConnOverride : activeSubBots.has(cleanP);
    const platform = data.platform || data.installPlatform || (data.notifyJid?.startsWith('web:') ? 'web' : (data.notifyJid?.startsWith('tg:') ? 'telegram' : 'whatsapp'));
    const genderText = (data.gender === 'female' || data.gender === 'أنثى') ? 'أنثى' : 'ذكر';
    const personalityText = (data.personality === 'bad' || data.personality === 'toxic' || String(data.personality || '').includes('قليل'))
        ? 'قليل الأدب ومشاكس 😈🔥'
        : 'محترم ومؤدب 😇🤍';
    let installedAtStr = 'غير مسجل';
    if (data.installedAt) {
        if (typeof data.installedAt === 'string' && !/^\d{4}-\d{2}-\d{2}T/.test(data.installedAt)) {
            installedAtStr = data.installedAt;
        } else {
            try {
                installedAtStr = new Date(data.installedAt).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' });
            } catch (_) {
                installedAtStr = String(data.installedAt);
            }
        }
    }
    return {
        phone: cleanP,
        workerId: WORKER_ID,
        botName: data.botName || 'بوت فرعي',
        callName: data.callName || 'فرعي',
        gender: genderText,
        personality: personalityText,
        adminPhone: data.adminPhone || '201129249396',
        adminLid: data.adminLid || '',
        platform,
        status: isConn ? 'active' : (data.status || 'stopped'),
        installedAt: installedAtStr,
        botPassword: data.botPassword || '',
        connected: Boolean(isConn),
        updatedAt: Date.now()
    };
}

function isLocalSessionRegistered(cleanP) {
    try {
        const credsPath = path.join(SUB_BOTS_DIR, cleanP, 'creds.json');
        if (!fs.existsSync(credsPath)) return false;
        const c = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        return Boolean(c?.registered && (c?.me?.id || c?.me?.jid));
    } catch (_) {
        return false;
    }
}

function getSubBotsDataForBridge() {
    try {
        const list = getSubBotsList();
        if (Array.isArray(list) && list.length > 0) {
            return list
                .filter(b => b.status !== 'loggedOut' && b.status !== 'banned')
                .map(b => buildSubBotMetaRecord(b.phone, b));
        }
    } catch (_) {}

    try {
        if (fs.existsSync(SUB_BOTS_REGISTRY)) {
            const raw = fs.readFileSync(SUB_BOTS_REGISTRY, 'utf8').trim();
            if (raw && raw !== '{}') {
                const reg = JSON.parse(raw);
                return Object.entries(reg)
                    .filter(([, data]) => data && data.status !== 'loggedOut' && data.status !== 'banned')
                    .map(([phone, data]) => buildSubBotMetaRecord(phone, data));
            }
        }
    } catch (_) {}

    return [];
}

async function rtdbGet(relPath, timeoutMs = 10000) {
    try {
        const res = await fetch(`${RTDB_URL}/${relPath}.json`, {
            signal: AbortSignal.timeout(timeoutMs)
        });
        if (!res.ok) return null;
        const text = await res.text();
        if (!text || text === 'null') return null;
        return JSON.parse(text);
    } catch (_) {
        return null;
    }
}

async function rtdbPut(relPath, body, timeoutMs = 10000) {
    try {
        const res = await fetch(`${RTDB_URL}/${relPath}.json?print=silent`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs)
        });
        return res.ok;
    } catch (_) {
        return false;
    }
}

async function rtdbPatch(relPath, body, timeoutMs = 10000) {
    try {
        const res = await fetch(`${RTDB_URL}/${relPath}.json?print=silent`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs)
        });
        return res.ok;
    } catch (_) {
        return false;
    }
}

async function rtdbDelete(relPath, timeoutMs = 10000) {
    try {
        await fetch(`${RTDB_URL}/${relPath}.json`, {
            method: 'DELETE',
            signal: AbortSignal.timeout(timeoutMs)
        });
    } catch (_) {}
}

/**
 * ضغط وتشفير ملفات جلسة البوت الفرعي للنسخ الاحتياطي السحابي في Firebase RTDB
 */
export function packSubBotSessionBundle(sessionDir, cfgOverride = null) {
    if (!sessionDir || !fs.existsSync(sessionDir)) return null;
    const credsFile = path.join(sessionDir, 'creds.json');
    if (!fs.existsSync(credsFile)) return null;

    let credsParsed = null;
    try {
        credsParsed = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
    } catch (_) {
        return null;
    }
    if (!credsParsed?.registered || (!credsParsed?.me?.id && !credsParsed?.me?.jid)) {
        return null;
    }

    const files = {};
    files['creds.json'] = fs.readFileSync(credsFile, 'utf8');

    const cfgFile = path.join(sessionDir, 'config.json');
    if (fs.existsSync(cfgFile)) {
        try {
            files['config.json'] = fs.readFileSync(cfgFile, 'utf8');
        } catch (_) {}
    } else if (cfgOverride && typeof cfgOverride === 'object') {
        files['config.json'] = JSON.stringify(cfgOverride, null, 2);
    }

    // تضمين المفاتيح الضرورية والحديثة مع حد آمن للحجم
    try {
        const entries = fs.readdirSync(sessionDir)
            .filter(name => name !== 'creds.json' && name !== 'config.json' && name.endsWith('.json'));

        const critical = [];
        const dynamicKeys = [];
        for (const name of entries) {
            if (name.startsWith('app-state-sync-') || name.startsWith('lid-mapping-') || name.startsWith('device-list-')) {
                critical.push(name);
            } else if (name.startsWith('pre-key-') || name.startsWith('session-') || name.startsWith('sender-key-')) {
                try {
                    const st = fs.statSync(path.join(sessionDir, name));
                    dynamicKeys.push({ name, mtimeMs: st.mtimeMs });
                } catch (_) {}
            }
        }

        for (const name of critical.slice(0, 40)) {
            try {
                files[name] = fs.readFileSync(path.join(sessionDir, name), 'utf8');
            } catch (_) {}
        }

        dynamicKeys.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const item of dynamicKeys.slice(0, 35)) {
            try {
                files[item.name] = fs.readFileSync(path.join(sessionDir, item.name), 'utf8');
            } catch (_) {}
        }
    } catch (_) {}

    const jsonBuf = Buffer.from(JSON.stringify({ v: 1, files }), 'utf8');
    const compressed = zlib.gzipSync(jsonBuf);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', CLUSTER_BACKUP_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
        v: 1,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        payload: encrypted.toString('base64'),
        updatedAt: Date.now()
    };
}

/**
 * فك تشفير واسترجاع ملفات جلسة البوت الفرعي من النسخة السحابية
 */
export function unpackSubBotSessionBundle(bundleObj) {
    if (!bundleObj || typeof bundleObj !== 'object' || !bundleObj.payload || !bundleObj.iv || !bundleObj.tag) {
        return null;
    }
    try {
        const iv = Buffer.from(bundleObj.iv, 'base64');
        const tag = Buffer.from(bundleObj.tag, 'base64');
        const encrypted = Buffer.from(bundleObj.payload, 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', CLUSTER_BACKUP_KEY, iv);
        decipher.setAuthTag(tag);
        const compressed = Buffer.concat([decipher.update(encrypted), decipher.final()]);
        const raw = zlib.gunzipSync(compressed).toString('utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed.files !== 'object' || !parsed.files['creds.json']) {
            return null;
        }
        const creds = JSON.parse(parsed.files['creds.json']);
        if (!creds?.registered || (!creds?.me?.id && !creds?.me?.jid)) {
            return null;
        }
        return parsed.files;
    } catch (_) {
        return null;
    }
}

async function resolveBridgeTask(task, success, data = null, error = null) {
    const targetPath = task?.resultPath || `results/${task?.id}`;
    try {
        await rtdbPut(targetPath, {
            success,
            data,
            error,
            workerId: WORKER_ID,
            resolvedAt: Date.now()
        });
    } catch (e) {
        console.error(`❌ [Bridge Worker] فشل إرسال حل المهمة ${task?.id}:`, e.message);
    }
}

function detectWorkerRamMb() {
    const hostMb = Math.max(256, Math.round((os.totalmem() || (256 * 1024 * 1024)) / (1024 * 1024)));
    try {
        for (const p of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
            if (!fs.existsSync(p)) continue;
            const raw = fs.readFileSync(p, 'utf8').trim();
            if (raw && raw !== 'max') {
                const bytes = Number(raw);
                if (Number.isFinite(bytes) && bytes > 64 * 1024 * 1024 && bytes < 64 * 1024 * 1024 * 1024) {
                    return Math.min(Math.round(bytes / (1024 * 1024)), hostMb);
                }
            }
        }
    } catch (_) {}
    return hostMb;
}

function computeWorkerMaxSubBots(ramMb) {
    const envMax = Number(process.env.MAX_SUB_BOTS);
    if (Number.isFinite(envMax) && envMax >= 1) return Math.round(envMax);
    if (ramMb >= 3500) return 55;
    if (ramMb >= 1700) return 30; // سيرفرات 2GB RAM (مثل prized.dev Nano) تشيل لحد 30 بوت بسلاسة
    if (ramMb >= 850) return 18;
    if (ramMb >= 420) return 12;
    return 9; // سيرفرات 256MB RAM (مثل Bot-Hosting) حدها الآمن 9 بوتات
}

const WORKER_RAM_MB = detectWorkerRamMb();
const WORKER_MAX_SUB_BOTS = computeWorkerMaxSubBots(WORKER_RAM_MB);

async function syncWorkerMetaNow() {
    try {
        const list = getSubBotsDataForBridge();
        const registeredCount = list.filter(b => b.status === 'active' || b.status === 'stopped' || activePairingSockets.has(b.phone)).length;
        const workingCount = typeof getWorkingSubBotsCount === 'function' ? getWorkingSubBotsCount() : registeredCount;
        const payload = {
            workerId: WORKER_ID,
            lastHeartbeat: Date.now(),
            online: true,
            ramMb: WORKER_RAM_MB,
            maxSubBots: WORKER_MAX_SUB_BOTS,
            botsCount: workingCount,
            workingBotsCount: workingCount,
            acceptingInstalls: workingCount < WORKER_MAX_SUB_BOTS
        };
        const ok = await rtdbPut(`workers/${encodeURIComponent(WORKER_ID)}/meta`, payload, 8000);
        if (!ok) {
            await new Promise(r => setTimeout(r, 2500));
            payload.lastHeartbeat = Date.now();
            await rtdbPut(`workers/${encodeURIComponent(WORKER_ID)}/meta`, payload, 10000);
        }
    } catch (_) {}
}

async function syncSubBotLiveAndBackup(cleanP, cfgOverride = null, sessionDirOverride = null, options = {}) {
    if (!cleanP) return;
    const { backup = true, forceBackup = false, isConnected = null } = options;
    try {
        const reg = typeof loadSubBotsRegistry === 'function' ? (loadSubBotsRegistry() || {}) : {};
        const cfg = cfgOverride || reg[cleanP] || null;
        if (!cfg || cfg.status === 'loggedOut' || cfg.status === 'banned') return;

        const connFlag = isConnected !== null ? isConnected : activeSubBots.has(cleanP);
        const liveMeta = buildSubBotMetaRecord(cleanP, cfg, connFlag);
        const digest = JSON.stringify({
            botName: liveMeta.botName,
            callName: liveMeta.callName,
            gender: liveMeta.gender,
            personality: liveMeta.personality,
            status: liveMeta.status,
            connected: liveMeta.connected,
            workerId: liveMeta.workerId,
            adminPhone: liveMeta.adminPhone
        });
        if (forceBackup || lastLiveMetaDigest.get(cleanP) !== digest) {
            const putOk = await rtdbPut(`subbots_live/${cleanP}`, liveMeta).catch(() => false);
            if (putOk) lastLiveMetaDigest.set(cleanP, digest);
        }

        if (backup) {
            const now = Date.now();
            const prevAt = lastCloudBackupAt.get(cleanP) || 0;
            if (forceBackup || (now - prevAt) >= BACKUP_DEBOUNCE_MS) {
                const sessionDir = sessionDirOverride || path.join(SUB_BOTS_DIR, cleanP);
                const bundle = packSubBotSessionBundle(sessionDir, cfg);
                if (bundle) {
                    const ok = await rtdbPut(`subbot_backups/${encodeURIComponent(WORKER_ID)}/${cleanP}`, {
                        ...bundle,
                        phone: cleanP,
                        workerId: WORKER_ID,
                        botName: cfg.botName || 'بوت فرعي',
                        status: cfg.status || 'active'
                    }).catch(() => false);
                    if (ok) {
                        lastCloudBackupAt.set(cleanP, now);
                    }
                }
            }
        }
    } catch (_) {}
}

async function markSubBotConnectedInRTDB(cleanP, cfgOverride = null, sessionDirOverride = null) {
    if (!cleanP) return;
    const isFirstBackupOnWorker = !lastCloudBackupAt.has(cleanP);
    if (isFirstBackupOnWorker) {
        await rtdbPut(`status/${cleanP}`, {
            connected: true,
            status: 'active',
            workerId: WORKER_ID,
            updatedAt: Date.now()
        }).catch(() => {});
    }
    await syncSubBotLiveAndBackup(cleanP, cfgOverride, sessionDirOverride, {
        backup: true,
        forceBackup: isFirstBackupOnWorker,
        isConnected: true
    });
    if (isFirstBackupOnWorker) {
        await syncWorkerMetaNow();
    }
}

async function removeSubBotFromCloud(cleanP) {
    if (!cleanP) return;
    lastCloudBackupAt.delete(cleanP);
    await rtdbDelete(`subbot_backups/${encodeURIComponent(WORKER_ID)}/${cleanP}`);
    const liveEntry = await rtdbGet(`subbots_live/${cleanP}`);
    if (!liveEntry || !liveEntry.workerId || liveEntry.workerId === WORKER_ID) {
        await rtdbDelete(`subbots_live/${cleanP}`);
        await rtdbDelete(`status/${cleanP}`);
    }
    await syncWorkerMetaNow();
}

global.onSubBotConnectedForBridge = (cleanP, cfgOverride = null, sessionDirOverride = null) => {
    markSubBotConnectedInRTDB(cleanP, cfgOverride, sessionDirOverride).catch(() => {});
};

global.onSubBotCredsUpdatedForBridge = (cleanP, cfgOverride = null, sessionDirOverride = null) => {
    syncSubBotLiveAndBackup(cleanP, cfgOverride, sessionDirOverride, {
        backup: true,
        forceBackup: false
    }).catch(() => {});
};

global.onSubBotConfigUpdatedForBridge = (cleanP, cfgOverride = null, sessionDirOverride = null) => {
    syncSubBotLiveAndBackup(cleanP, cfgOverride, sessionDirOverride, {
        backup: true,
        forceBackup: true
    }).then(() => syncWorkerMetaNow()).catch(() => {});
};

global.onSubBotRemovedForBridge = (cleanP) => {
    removeSubBotFromCloud(cleanP).catch(() => {});
};

/**
 * استرجاع جلسات البوتات الفرعية المسجلة من Firebase عند إقلاع السيرفر (لحمايتها من الضياع مع أي تحديث أو إعادة نشر)
 */
global.restoreSubBotsFromCloudForWorker = async () => {
    try {
        const backups = await rtdbGet(`subbot_backups/${encodeURIComponent(WORKER_ID)}`);
        if (!backups || typeof backups !== 'object' || Object.keys(backups).length === 0) {
            global._cloudRestoreCompleted = true;
            return 0;
        }
        const liveMap = await rtdbGet('subbots_live');

        const deletedList = typeof loadDeletedSubBots === 'function' ? loadDeletedSubBots() : new Set();
        const registry = typeof loadSubBotsRegistry === 'function' ? (loadSubBotsRegistry() || {}) : {};
        let restoredCount = 0;
        let regModified = false;

        for (const [phoneKey, backupObj] of Object.entries(backups)) {
            const cleanP = cleanPhoneNumber(phoneKey) || phoneKey;
            if (!cleanP) continue;

            if (deletedList.has(cleanP)) {
                await rtdbDelete(`subbot_backups/${encodeURIComponent(WORKER_ID)}/${cleanP}`);
                continue;
            }

            // إذا انتقل البوت لسيرفر آخر أحدث، ننظف النسخة القديمة هنا لتجنب التعارض (440)
            const liveOwner = liveMap && typeof liveMap === 'object' ? liveMap[cleanP]?.workerId : null;
            if (liveOwner && liveOwner !== WORKER_ID) {
                await rtdbDelete(`subbot_backups/${encodeURIComponent(WORKER_ID)}/${cleanP}`);
                continue;
            }

            if (isLocalSessionRegistered(cleanP)) {
                continue;
            }

            const files = unpackSubBotSessionBundle(backupObj);
            if (!files) continue;

            const sessionDir = path.join(SUB_BOTS_DIR, cleanP);
            fs.mkdirSync(sessionDir, { recursive: true });
            for (const [fname, fcontent] of Object.entries(files)) {
                if (!fname || fname.includes('..') || fname.includes('/') || fname.includes('\\')) continue;
                try {
                    fs.writeFileSync(path.join(sessionDir, fname), String(fcontent), 'utf8');
                } catch (_) {}
            }

            let cfg = null;
            if (files['config.json']) {
                try { cfg = JSON.parse(files['config.json']); } catch (_) {}
            }
            if (!cfg || typeof cfg !== 'object') {
                cfg = {
                    phone: cleanP,
                    botName: backupObj.botName || 'بوت فرعي',
                    callName: 'فرعي',
                    gender: 'male',
                    personality: 'respectful',
                    adminPhone: '201129249396',
                    status: backupObj.status === 'stopped' ? 'stopped' : 'active',
                    installedAt: new Date().toISOString()
                };
            } else if (cfg.status === 'loggedOut' || cfg.status === 'banned' || cfg.status === 'pairing') {
                cfg.status = 'active';
                try { fs.writeFileSync(path.join(sessionDir, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8'); } catch (_) {}
            }

            registry[cleanP] = cfg;
            regModified = true;
            restoredCount++;
            console.log(`☁️♻️ [Cloud Restore: ${WORKER_ID}] تم استرجاع البوت الفرعي (+${cleanP}) وحفظ جلسته بنجاح بعد التحديث!`);
        }

        if (regModified && typeof saveSubBotsRegistry === 'function') {
            saveSubBotsRegistry(registry);
        }
        global._cloudRestoreCompleted = true;
        return restoredCount;
    } catch (e) {
        console.error(`⚠️ [Cloud Restore: ${WORKER_ID}] تعذر الاسترجاع السحابي:`, e?.message || e);
        global._cloudRestoreCompleted = true;
        return 0;
    }
};

/**
 * مزامنة البوتات الشغالة وتنظيف أي بوتات ميتة أو منتهية من لوحة الأدمن والنسخة السحابية
 */
global.reconcileSubBotsWithCloud = async () => {
    try {
        if (!global._cloudRestoreCompleted) return;
        const registry = typeof loadSubBotsRegistry === 'function' ? (loadSubBotsRegistry() || {}) : {};
        const deletedList = typeof loadDeletedSubBots === 'function' ? loadDeletedSubBots() : new Set();
        const liveMap = await rtdbGet('subbots_live');

        const validLocalPhones = new Set();
        for (const [phoneKey, cfg] of Object.entries(registry)) {
            const cleanP = cleanPhoneNumber(phoneKey) || phoneKey;
            if (!cleanP || deletedList.has(cleanP)) continue;
            if (!cfg || cfg.status === 'loggedOut' || cfg.status === 'banned') continue;
            if (!isLocalSessionRegistered(cleanP)) continue;
            validLocalPhones.add(cleanP);

            await syncSubBotLiveAndBackup(cleanP, cfg, path.join(SUB_BOTS_DIR, cleanP), {
                backup: true,
                forceBackup: !lastCloudBackupAt.has(cleanP)
            });
        }

        if (liveMap && typeof liveMap === 'object' && (Date.now() - WORKER_STARTED_AT) > 45000) {
            for (const [phoneKey, liveItem] of Object.entries(liveMap)) {
                const cleanP = cleanPhoneNumber(phoneKey) || phoneKey;
                if (!cleanP) continue;
                if (liveItem?.workerId !== WORKER_ID) continue;
                if (validLocalPhones.has(cleanP) || activePairingSockets.has(cleanP) || activeSubBots.has(cleanP)) continue;
                if ((Date.now() - (Number(liveItem?.updatedAt) || 0)) < 30000) continue;

                await removeSubBotFromCloud(cleanP);
            }
        }
        await syncWorkerMetaNow();
    } catch (_) {}
};

function watchPairingStatus(cleanP) {
    const startedAt = Date.now();
    const timer = setInterval(async () => {
        try {
            const isStillPairing = activePairingSockets.has(cleanP);
            const hasSocket = activeSubBots.has(cleanP) && Boolean(activeSubBots.get(cleanP)?.sock?.user?.id || activeSubBots.get(cleanP)?.sock?.ws?.isOpen);
            let isRegActive = false;
            try {
                const reg = typeof loadSubBotsRegistry === 'function' ? loadSubBotsRegistry() : {};
                isRegActive = reg?.[cleanP]?.status === 'active';
            } catch (_) {}

            if ((!isStillPairing && hasSocket) || (hasSocket && isRegActive)) {
                clearInterval(timer);
                await markSubBotConnectedInRTDB(cleanP);
                return;
            }

            // لا نوقف المراقب قبل انتهاء مهلة الـ 3 دقائق ونصف إلا لو اتأكدنا إن العملية اتلغت أو فات 210 ثانية
            if ((Date.now() - startedAt) > 210000) {
                clearInterval(timer);
            }
        } catch (_) {}
    }, 1000);
}

async function handleBridgeTask(task) {
    const { id, type, payload = {} } = task;
    if (type !== 'get-subbots' && type !== 'subbot-status') {
        console.log(`📥 [Bridge Worker: ${WORKER_ID}] مهمة واردة من الموقع: [${type}] (ID: ${id})`);
    }

    try {
        if (type === 'relay-notify') {
            const { notifyJid, text } = payload;
            if (notifyJid && text) {
                const targetStr = String(notifyJid);
                if (targetStr.startsWith('tg:')) {
                    const chatId = targetStr.slice(3);
                    const { sendTelegramMessage, getSanitizedTelegramToken } = await import('./telegram.js');
                    const tgToken = getSanitizedTelegramToken();
                    if (tgToken && chatId) {
                        await sendTelegramMessage(tgToken, chatId, text).catch(() => {});
                    }
                } else if (global.conn) {
                    await global.conn.sendMessage(targetStr, { text }).catch(() => {});
                }
            }
            await resolveBridgeTask(task, true, { relayed: true });
            return;
        }

        if (type === 'install-subbot') {
            const { phone, botName, callName, adminPhone, adminLid, gender, personality, notifyJid, relayWorkerId } = payload;
            const cleanP = cleanPhoneNumber ? cleanPhoneNumber(phone) : phone;

            const cleanAdminPhone = (cleanPhoneNumber ? cleanPhoneNumber(adminPhone) : String(adminPhone || '').replace(/[^0-9]/g, '')) || cleanP;
            let resolvedAdminLid = adminLid ? String(adminLid).replace(/[^0-9]/g, '') : '';
            if (!resolvedAdminLid && cleanAdminPhone === '201129249396') {
                resolvedAdminLid = '194961618301016';
            }
            if (!resolvedAdminLid && cleanAdminPhone) {
                try {
                    const dbPath = path.join(BOT_ROOT, 'scramble_db.json');
                    if (fs.existsSync(dbPath)) {
                        const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
                        if (db?.lidMap?.[cleanAdminPhone]) {
                            resolvedAdminLid = String(db.lidMap[cleanAdminPhone]).replace(/[^0-9]/g, '');
                        }
                    }
                } catch (_) {}
            }
            const effectiveNotifyJid = notifyJid || `web:${Date.now()}`;
            const shouldRelayNotify = Boolean(relayWorkerId && notifyJid && !String(notifyJid).startsWith('web:'));

            await rtdbPut(`status/${cleanP}`, {
                connected: false,
                status: 'waiting',
                workerId: WORKER_ID,
                updatedAt: Date.now()
            }).catch(() => {});

            // تحديث عداد البوتات للسيرفر فوراً لحظة استلام طلب الربط حتى لا يتكرر اختيار نفس السيرفر لطلبات متتالية
            setTimeout(() => { syncWorkerMetaNow().catch(() => {}); }, 1200);

            let pairResultSent = false;
            const codePromise = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    if (!pairResultSent) {
                        pairResultSent = true;
                        reject(new Error('انتهت مهلة استخراج الكود (60 ثانية). يرجى التأكد من كتابة الرقم بشكل صحيح مع كود الدولة.'));
                    }
                }, 60000);

                requestSubBotPairing(
                    cleanP,
                    botName,
                    callName,
                    cleanAdminPhone,
                    resolvedAdminLid,
                    gender,
                    personality,
                    global.conn || null,
                    effectiveNotifyJid,
                    null,
                    async (notifyText) => {
                        const text = String(notifyText || '').trim();
                        if (shouldRelayNotify && text) {
                            const rId = `relay_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
                            rtdbPut(`tasks/${encodeURIComponent(relayWorkerId)}/${rId}`, {
                                id: rId,
                                type: 'relay-notify',
                                payload: { notifyJid: effectiveNotifyJid, text },
                                createdAt: Date.now()
                            }).catch(() => {});
                        }
                        const cleanCodeMatch = text.match(/^[A-Za-z0-9]{8}$/) || text.match(/^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/);
                        if (cleanCodeMatch && !pairResultSent) {
                            pairResultSent = true;
                            clearTimeout(timer);
                            const raw = cleanCodeMatch[0].replace(/[^A-Za-z0-9]/g, '');
                            const formatted = raw.match(/.{1,4}/g)?.join('-') || raw;
                            resolve({ cleanCode: raw, formattedCode: formatted });
                        }
                    }
                ).catch(err => {
                    if (!pairResultSent) {
                        pairResultSent = true;
                        clearTimeout(timer);
                        reject(err);
                    }
                });
            });

            const pairData = await codePromise;
            let botPassword = '';
            try {
                if (fs.existsSync(SUB_BOTS_REGISTRY)) {
                    const reg = JSON.parse(fs.readFileSync(SUB_BOTS_REGISTRY, 'utf8') || '{}');
                    botPassword = reg[cleanP]?.botPassword || '';
                }
            } catch (_) {}
            if (!botPassword) {
                botPassword = typeof generateSubBotPassword === 'function' ? generateSubBotPassword() : ('SB-' + Math.random().toString(36).substring(2, 8).toUpperCase());
            }

            watchPairingStatus(cleanP);
            await syncWorkerMetaNow();

            await resolveBridgeTask(task, true, {
                pairingCode: pairData.cleanCode,
                formattedCode: pairData.formattedCode,
                botPassword,
                workerId: WORKER_ID
            });
            console.log(`✅ [Bridge Worker: ${WORKER_ID}] تم تسليم كود الاقتران بنجاح: ${pairData.formattedCode}`);

        } else if (type === 'cancel-pairing') {
            const phone = payload.phone;
            const cleanP = cleanPhoneNumber(phone) || phone;
            let cancelRes = { success: true, message: 'تم إلغاء التنصيب بنجاح ❌' };
            if (typeof cancelSubBotPairing === 'function') {
                cancelRes = await cancelSubBotPairing(cleanP);
            }
            await rtdbDelete(`status/${cleanP}`);
            await syncWorkerMetaNow();
            await resolveBridgeTask(task, true, cancelRes);

        } else if (type === 'find-subbot') {
            const pwd = (payload.password || '').trim().toUpperCase();
            let found = null;
            if (typeof findSubBotByPassword === 'function') {
                found = findSubBotByPassword(pwd);
            }
            if (!found) {
                found = getSubBotsDataForBridge().find(b => b.botPassword && b.botPassword.trim().toUpperCase() === pwd);
            }
            if (found) found.workerId = WORKER_ID;
            await resolveBridgeTask(task, true, found || null);

        } else if (type === 'user-update') {
            const { password, botName, callName, gender, personality } = payload;
            const pwd = password.trim().toUpperCase();
            const matched = getSubBotsDataForBridge().find(b => b.botPassword && b.botPassword.trim().toUpperCase() === pwd);
            if (!matched) {
                return await resolveBridgeTask(task, false, null, 'NOT_ON_THIS_WORKER');
            }
            if (typeof updateSubBotSettings === 'function') {
                const res = await updateSubBotSettings(matched.phone, { botName, callName, gender, personality });
                await resolveBridgeTask(task, res.success, res, res.message);
            } else {
                await resolveBridgeTask(task, false, null, 'محرك التعديل غير متوفر');
            }

        } else if (type === 'user-action') {
            const { password, action } = payload;
            const pwd = password.trim().toUpperCase();
            const matched = getSubBotsDataForBridge().find(b => b.botPassword && b.botPassword.trim().toUpperCase() === pwd);
            if (!matched) {
                return await resolveBridgeTask(task, false, null, 'NOT_ON_THIS_WORKER');
            }
            const phone = matched.phone;
            if (action === 'stop' && typeof stopSubBot === 'function') {
                await stopSubBot(phone);
                await syncWorkerMetaNow();
                await resolveBridgeTask(task, true, { success: true, message: 'تم إيقاف البوت بنجاح ⏸️' });
            } else if (action === 'start' && typeof startSubBotRemote === 'function') {
                await startSubBotRemote(phone, global.conn || null);
                await syncWorkerMetaNow();
                await resolveBridgeTask(task, true, { success: true, message: 'تم تشغيل البوت بنجاح ▶️' });
            } else if (action === 'delete') {
                if (typeof deleteSubBotRemote === 'function') await deleteSubBotRemote(phone, global.conn || null);
                await syncWorkerMetaNow();
                await resolveBridgeTask(task, true, { success: true, message: 'تم حذف البوت نهائياً 🗑️' });
            } else {
                await resolveBridgeTask(task, false, null, 'إجراء غير مدعوم');
            }

        } else if (type === 'admin-action') {
            const { phone, action } = payload;
            const cleanP = cleanPhoneNumber(phone) || phone;
            if (action === 'stop' && typeof stopSubBot === 'function') {
                await stopSubBot(cleanP);
                await syncWorkerMetaNow();
                await resolveBridgeTask(task, true, { success: true, message: `تم إيقاف البوت (+${cleanP}) بنجاح.` });
            } else if (action === 'start' && typeof startSubBotRemote === 'function') {
                await startSubBotRemote(cleanP, global.conn || null);
                await syncWorkerMetaNow();
                await resolveBridgeTask(task, true, { success: true, message: `تم تشغيل البوت (+${cleanP}) بنجاح.` });
            } else if (action === 'delete') {
                if (typeof deleteSubBotRemote === 'function') await deleteSubBotRemote(cleanP, global.conn || null);
                await syncWorkerMetaNow();
                await resolveBridgeTask(task, true, { success: true, message: `تم حذف البوت (+${cleanP}) نهائياً بنجاح.` });
            } else {
                await resolveBridgeTask(task, false, null, 'إجراء غير مدعوم');
            }

        } else if (type === 'get-subbots') {
            const list = getSubBotsDataForBridge();
            await resolveBridgeTask(task, true, list);

        } else if (type === 'report-issue') {
            const { name, contact, issueText } = payload;
            const issues = loadIssuesDB();
            const newIssue = {
                id: 'ISS_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                name: (name || 'مستخدم').trim(),
                contact: (contact || 'غير مسجل').trim(),
                text: String(issueText || '').trim(),
                status: 'pending',
                createdAt: new Date().toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' })
            };
            issues.unshift(newIssue);
            saveIssuesDB(issues);
            await resolveBridgeTask(task, true, { success: true, message: 'تم استلام رسالتك وبلاغك بنجاح! سيقوم الحج شادو بمراجعته فوراً. 📩' });

        } else if (type === 'get-issues') {
            const issues = loadIssuesDB();
            await resolveBridgeTask(task, true, issues);

        } else if (type === 'update-issue') {
            const { issueId, status, deleteIssue } = payload;
            let issues = loadIssuesDB();
            if (deleteIssue) {
                issues = issues.filter(i => i.id !== issueId);
                saveIssuesDB(issues);
                return await resolveBridgeTask(task, true, { success: true, message: 'تم حذف البلاغ بنجاح.' });
            }
            const issue = issues.find(i => i.id === issueId);
            if (issue) {
                issue.status = status || 'resolved';
                saveIssuesDB(issues);
                return await resolveBridgeTask(task, true, { success: true, message: 'تم تحديث حالة البلاغ بنجاح.' });
            }
            await resolveBridgeTask(task, false, null, 'البلاغ غير موجود.');

        } else if (type === 'system-action' || type === 'update' || type === 'clear-all-subbots') {
            const { action } = payload || {};
            if (action === 'clear-all' || action === 'clear-all-subbots' || type === 'clear-all-subbots') {
                const { clearAllSubBots } = await import('./subbot.js');
                const clearRes = await clearAllSubBots();
                await rtdbDelete(`subbot_backups/${encodeURIComponent(WORKER_ID)}`);
                if (typeof global.reconcileSubBotsWithCloud === 'function') {
                    await global.reconcileSubBotsWithCloud();
                } else {
                    await syncWorkerMetaNow();
                }
                await resolveBridgeTask(task, true, clearRes);
                return;
            }
            if (action === 'update' || action === 'git-pull' || type === 'update') {
                const { exec } = await import('child_process');
                const runCmd = (cmd, timeoutMs = 20000) => new Promise((resolve) => {
                    exec(cmd, { cwd: BOT_ROOT, timeout: timeoutMs }, (err, stdout, stderr) => {
                        resolve({
                            ok: !err,
                            stdout: String(stdout || '').trim(),
                            stderr: String(stderr || err?.message || '').trim()
                        });
                    });
                });

                const beforeRes = await runCmd('git rev-parse --short HEAD', 5000);
                const beforeCommit = beforeRes.ok ? beforeRes.stdout : '';

                let pullRes = await runCmd('git fetch origin main && git reset --hard origin/main', 22000);
                if (!pullRes.ok) {
                    pullRes = await runCmd('git pull origin main', 22000);
                }

                const afterRes = await runCmd('git rev-parse --short HEAD', 5000);
                const afterCommit = afterRes.ok ? afterRes.stdout : '';
                const changed = Boolean(beforeCommit && afterCommit && beforeCommit !== afterCommit);

                // تثبيت الباكدجات فقط إذا تغير package.json فعلاً (لحماية رام 256MB من OOM)
                if (changed) {
                    const diffRes = await runCmd(`git diff --name-only ${beforeCommit} ${afterCommit}`, 5000);
                    if (diffRes.ok && /(^|\r?\n)package\.json(\r?\n|$)/.test(diffRes.stdout)) {
                        await runCmd('npm install --no-fund --no-audit --maxsockets=1 --no-package-lock', 45000);
                    }
                }

                const summaryMsg = pullRes.ok
                    ? (changed
                        ? `✅ تم تحديث (${WORKER_ID}) من ${beforeCommit} ➔ ${afterCommit} وجاري إعادة التشغيل!`
                        : `✅ (${WORKER_ID}) على أحدث إصدار (${afterCommit || 'main'}) — جاري إعادة التشغيل!`)
                    : `⚠️ تعذر سحب التحديث على (${WORKER_ID}): ${pullRes.stderr.slice(0, 120)}`;

                console.log(`🔄 [Self-Update: ${WORKER_ID}] ${summaryMsg}`);
                await resolveBridgeTask(task, pullRes.ok, {
                    success: pullRes.ok,
                    workerId: WORKER_ID,
                    beforeCommit,
                    afterCommit,
                    updated: changed,
                    message: summaryMsg
                }, pullRes.ok ? null : summaryMsg);

                if (pullRes.ok) {
                    const exitCode = process.env.pm_id !== undefined ? 0 : 1;
                    setTimeout(() => { process.exit(exitCode); }, 900);
                }
            } else {
                await resolveBridgeTask(task, false, null, 'إجراء نظام غير مدعوم');
            }

        } else if (type === 'broadcast-groups') {
            const msgText = String(payload?.messageText || '').trim();
            if (!msgText) {
                await resolveBridgeTask(task, false, null, 'نص الإذاعة فارغ');
                return;
            }
            const res = await broadcastTextToLocalBotGroups(msgText);
            await resolveBridgeTask(task, true, res);

        } else if (type === 'subbot-status') {
            const phone = payload.phone;
            const cleanP = cleanPhoneNumber(phone) || phone;
            const isStillPairing = activePairingSockets.has(cleanP);
            const hasSocket = activeSubBots.has(cleanP) && Boolean(activeSubBots.get(cleanP)?.sock?.user?.id);
            const isConn = !isStillPairing && hasSocket;
            await resolveBridgeTask(task, true, { connected: isConn });
        }
    } catch (err) {
        console.error(`❌ [Bridge Worker: ${WORKER_ID}] خطأ أثناء تنفيذ المهمة ${id}:`, err?.message || err);
        await resolveBridgeTask(task, false, null, err?.message || 'خطأ غير معروف في تنفيذ المهمة');
    }
}

function enqueueTask(taskId, taskObj) {
    if (!taskObj || typeof taskObj !== 'object' || !taskObj.type) return;
    const id = taskObj.id || taskId;
    if (processedTaskIds.has(id)) return;
    processedTaskIds.add(id);
    if (processedTaskIds.size > 500) {
        const first = processedTaskIds.values().next().value;
        processedTaskIds.delete(first);
    }

    // حذف المهمة فوراً من الطابور لضمان عدم تكرار تنفيذها
    rtdbDelete(`tasks/${encodeURIComponent(WORKER_ID)}/${encodeURIComponent(taskId)}`);
    handleBridgeTask({ ...taskObj, id }).catch(e => {
        console.error(`❌ [Bridge Worker: ${WORKER_ID}] خطأ في المهمة (${id}):`, e?.message || e);
    });
}

export function startBridgeWorker() {
    if (isBridgeStarted) return;
    isBridgeStarted = true;

    console.log(`\n🔥 [Bridge Worker: ${WORKER_ID}] تم تفعيل الجسر السحابي المباشر عبر Firebase Realtime (SSE Stream) بدون أي حدود طلبات!`);

    // 1. نبضة خفيفة كل دقيقة (بمهلة 8 ثواني وإعادة محاولة) لضمان عدم ظهور أي سيرفر كـ متوقف بالغلط
    setTimeout(syncWorkerMetaNow, 800);
    setInterval(syncWorkerMetaNow, 60000);

    // 🔌 إعلان الخروج الفوري عند إيقاف السيرفر (SIGTERM/SIGINT) عشان باقي السيرفرات والموقع ميتأثروش ولا يبطؤوا لحظة واحدة
    if (!global.__shadowOfflineSignalHooked) {
        global.__shadowOfflineSignalHooked = true;
        const markOfflineAndExit = async () => {
            try {
                await rtdbPatch(`workers/${encodeURIComponent(WORKER_ID)}/meta`, {
                    online: false,
                    lastHeartbeat: 0
                }, 1500);
            } catch (_) {}
            process.exit(0);
        };
        process.once('SIGTERM', markOfflineAndExit);
        process.once('SIGINT', markOfflineAndExit);
    }

    // 1b. مزامنة البوتات الشغالة وتنظيف البوتات الميتة تلقائياً كل ساعتين لتوفير استهلاك الباندويث
    setTimeout(() => {
        if (typeof global.reconcileSubBotsWithCloud === 'function') {
            global.reconcileSubBotsWithCloud().catch(() => {});
        }
    }, 10 * 60 * 1000);
    setInterval(() => {
        if (typeof global.reconcileSubBotsWithCloud === 'function') {
            global.reconcileSubBotsWithCloud().catch(() => {});
        }
    }, 2 * 60 * 60 * 1000);

    // 2. اتصال بث مباشر (Server-Sent Events) لاستقبال المهام في جزء من الثانية بدون Polling
    async function startSSEListener() {
        while (true) {
            const controller = new AbortController();
            let lastEventAt = Date.now();
            const watchdog = setInterval(() => {
                if ((Date.now() - lastEventAt) > 75000) {
                    controller.abort();
                }
            }, 15000);

            try {
                const res = await fetch(`${RTDB_URL}/tasks/${encodeURIComponent(WORKER_ID)}.json`, {
                    headers: { 'Accept': 'text/event-stream' },
                    signal: controller.signal
                });

                if (!res.ok || !res.body) {
                    throw new Error(`SSE HTTP ${res.status}`);
                }

                const reader = res.body.getReader();
                const decoder = new TextDecoder('utf-8');
                let buffer = '';

                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    lastEventAt = Date.now();
                    buffer += decoder.decode(value, { stream: true });

                    const blocks = buffer.split(/\r?\n\r?\n/);
                    buffer = blocks.pop() || '';

                    for (const block of blocks) {
                        const lines = block.split(/\r?\n/);
                        let eventName = '';
                        const dataLines = [];
                        for (const line of lines) {
                            if (line.startsWith('event:')) eventName = line.slice(6).trim();
                            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
                        }
                        if (!eventName || eventName === 'keep-alive') continue;
                        if (eventName === 'cancel' || eventName === 'auth_revoked') {
                            controller.abort();
                            break;
                        }
                        if (eventName === 'put' || eventName === 'patch') {
                            const rawData = dataLines.join('\n');
                            if (!rawData || rawData === 'null') continue;
                            try {
                                const parsed = JSON.parse(rawData);
                                const pPath = parsed?.path || '/';
                                const pData = parsed?.data;
                                if (!pData) continue;

                                if (pPath === '/' && typeof pData === 'object') {
                                    for (const [k, v] of Object.entries(pData)) {
                                        enqueueTask(k, v);
                                    }
                                } else if (pPath.startsWith('/')) {
                                    const taskId = pPath.slice(1).split('/')[0];
                                    enqueueTask(taskId, pData);
                                }
                            } catch (_) {}
                        }
                    }
                }
            } catch (err) {
                // إعادة الاتصال التلقائي بهدوء عند انقطاع الشبكة أو إعادة ضبط الـ Keep-Alive
            } finally {
                clearInterval(watchdog);
            }

            await new Promise(r => setTimeout(r, 1500));
        }
    }

    startSSEListener();
}

function compareWorkerIds(a, b) {
    if (a === b) return 0;
    if (a === 'worker_main') return -1;
    if (b === 'worker_main') return 1;
    const numA = parseInt(String(a).replace(/[^0-9]/g, ''), 10) || 9999;
    const numB = parseInt(String(b).replace(/[^0-9]/g, ''), 10) || 9999;
    if (numA !== numB) return numA - numB;
    return String(a).localeCompare(String(b));
}

export async function getActiveClusterWorkers() {
    try {
        const data = await rtdbGet('workers');
        if (!data || typeof data !== 'object') return [];
        const now = Date.now();
        const active = [];
        for (const [key, val] of Object.entries(data)) {
            if (val && typeof val === 'object' && val.meta && typeof val.meta === 'object') {
                if (val.meta.online === false) continue;
                const lastHb = Number(val.meta.lastHeartbeat) || 0;
                if ((now - lastHb) < 130000) {
                    active.push({
                        workerId: String(val.meta.workerId || key),
                        botsCount: Number(val.meta.botsCount) || 0,
                        ramMb: Number(val.meta.ramMb) || 256,
                        maxSubBots: Math.max(1, Number(val.meta.maxSubBots) || 9),
                        acceptingInstalls: val.meta.acceptingInstalls !== false,
                        lastHeartbeat: lastHb
                    });
                }
            }
        }
        active.sort((a, b) => compareWorkerIds(a.workerId, b.workerId));
        return active;
    } catch (_) {
        return [];
    }
}

export async function selectBestWorkerForCluster(overrideWorkers = null) {
    try {
        const active = Array.isArray(overrideWorkers) ? overrideWorkers : await getActiveClusterWorkers();
        if (!active.length) return WORKER_ID;

        // تفضيل السيرفرات التي لم تصل لسعتها القصوى (مثلاً 9 للـ 256MB و 30 للـ 2GB)
        const available = active.filter(w => w.acceptingInstalls !== false && (Number(w.botsCount) || 0) < (Number(w.maxSubBots) || 9));
        const pool = available.length > 0 ? available : active;

        // توزيع ذكي حسب نسبة الامتلاء (botsCount / maxSubBots) عشان سيرفر الـ 2GB يشيل ~3 أضعاف الـ 256MB تلقائياً
        const getRatio = (w) => (Number(w.botsCount) || 0) / Math.max(1, Number(w.maxSubBots) || 9);
        const minRatio = Math.min(...pool.map(getRatio));
        const candidates = pool.filter(w => Math.abs(getRatio(w) - minRatio) < 0.0001);

        let rrIndex = 0;
        if (!Array.isArray(overrideWorkers)) {
            try {
                const rr = await rtdbGet('lb_state/rrIndex');
                if (typeof rr === 'number' && Number.isFinite(rr)) rrIndex = rr;
            } catch (_) {}
        }

        const chosen = candidates[rrIndex % candidates.length];
        if (!Array.isArray(overrideWorkers)) {
            const nextIndex = (rrIndex + 1) % 1000000;
            rtdbPut('lb_state/rrIndex', nextIndex).catch(() => {});
            // رفع عداد السيرفر المختار فقط عبر PATCH دون المساس بـ lastHeartbeat أو ramMb أو maxSubBots
            rtdbPatch(`workers/${encodeURIComponent(chosen.workerId)}/meta`, {
                botsCount: (Number(chosen.botsCount) || 0) + 1
            }).catch(() => {});
        }
        return chosen.workerId;
    } catch (_) {
        return WORKER_ID;
    }
}

/**
 * ⚖️ توزيع طلبات تنصيب البوتات الفرعية من واتساب وتليجرام بالتساوي على الـ 8 سيرفرات مثل الموقع تماماً
 */
export async function dispatchBalancedSubBotPairing(
    targetPhone,
    botName,
    callName,
    adminPhone,
    adminLid,
    gender = 'male',
    personality = 'respectful',
    mainConn = null,
    notifyJid = '',
    quotedMek = null,
    customNotifier = null
) {
    const cleanP = cleanPhoneNumber(targetPhone) || String(targetPhone || '').replace(/[^0-9]/g, '');
    const chosenWorker = await selectBestWorkerForCluster();

    if (!chosenWorker || chosenWorker === WORKER_ID) {
        setTimeout(() => { syncWorkerMetaNow().catch(() => {}); }, 1200);
        return await requestSubBotPairing(
            targetPhone, botName, callName, adminPhone, adminLid,
            gender, personality, mainConn, notifyJid, quotedMek, customNotifier
        );
    }

    const taskId = `cl_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const payload = {
        phone: cleanP,
        botName,
        callName,
        adminPhone,
        adminLid,
        gender,
        personality,
        notifyJid: String(notifyJid || ''),
        relayWorkerId: WORKER_ID
    };

    try {
        const queued = await rtdbPut(`tasks/${encodeURIComponent(chosenWorker)}/${taskId}`, {
            id: taskId,
            type: 'install-subbot',
            payload,
            createdAt: Date.now()
        });
        if (!queued) throw new Error('تعذر إرسال المهمة للسيرفر');

        console.log(`⚖️ [Cluster LB] تم توجيه تنصيب (+${cleanP}) إلى السيرفر الأقل حملاً: ${chosenWorker}`);

        const startedAt = Date.now();
        const deadline = startedAt + 65000;
        let checkedClaim = false;

        while (Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 350));
            const res = await rtdbGet(`results/${taskId}`);
            if (res && typeof res === 'object') {
                rtdbDelete(`results/${taskId}`).catch(() => {});
                if (res.success) {
                    return true;
                }
                const errMsg = res.error || 'فشل استخراج كود الاقتران من السيرفر الفرعي';
                if (typeof customNotifier === 'function') {
                    await customNotifier(`❌ ${errMsg}`).catch(() => {});
                } else if (mainConn && notifyJid) {
                    await mainConn.sendMessage(notifyJid, { text: `❌ ${errMsg}` }, quotedMek ? { quoted: quotedMek } : {}).catch(() => {});
                }
                return false;
            }

            // لو مر 6 ثوانٍ ولم يلتقط السيرفر الفرعي المهمة بعد، نعيدها تلقائياً للسيرفر الرئيسي
            if (!checkedClaim && (Date.now() - startedAt) > 6000) {
                checkedClaim = true;
                const unclaimed = await rtdbGet(`tasks/${encodeURIComponent(chosenWorker)}/${taskId}`);
                if (unclaimed) {
                    await rtdbDelete(`tasks/${encodeURIComponent(chosenWorker)}/${taskId}`);
                    console.log(`⚠️ [Cluster LB] السيرفر (${chosenWorker}) لم يلتقط الطلب، تحويل محلي للسيرفر الرئيسي...`);
                    return await requestSubBotPairing(
                        targetPhone, botName, callName, adminPhone, adminLid,
                        gender, personality, mainConn, notifyJid, quotedMek, customNotifier
                    );
                }
            }
        }

        await rtdbDelete(`tasks/${encodeURIComponent(chosenWorker)}/${taskId}`);
        throw new Error('انتهت مهلة استخراج الكود من السيرفر الفرعي (65 ثانية).');
    } catch (err) {
        console.warn(`⚠️ [Cluster LB] تعذر التنصيب عبر (${chosenWorker}): ${err?.message} — جاري المحاولة محلياً...`);
        return await requestSubBotPairing(
            targetPhone, botName, callName, adminPhone, adminLid,
            gender, personality, mainConn, notifyJid, quotedMek, customNotifier
        );
    }
}

/**
 * 📢 إرسال إذاعة نصية من جميع البوتات المتصلة على هذا السيرفر إلى كل الجروبات المتواجدة بها
 */
export async function broadcastTextToLocalBotGroups(messageText) {
    const cleanText = String(messageText || '').trim();
    if (!cleanText) return { workerId: WORKER_ID, botsCount: 0, groupsSent: 0, groupsFailed: 0 };

    const bots = [];
    if (global.conn && global.conn.user?.id) {
        bots.push({ sock: global.conn, isMain: true });
    }
    for (const item of activeSubBots.values()) {
        if (item?.sock?.user?.id) {
            bots.push({ sock: item.sock, isMain: false });
        }
    }

    let groupsSent = 0;
    let groupsFailed = 0;
    const sentGroupIds = new Set();

    await Promise.allSettled(bots.map(async ({ sock, isMain }) => {
        let gids = [];
        try {
            if (typeof sock.groupFetchAllParticipating === 'function') {
                const groupsObj = await Promise.race([
                    sock.groupFetchAllParticipating(),
                    new Promise((_, rej) => setTimeout(() => rej(new Error('groupFetch timeout')), 10000))
                ]);
                if (groupsObj && typeof groupsObj === 'object') {
                    gids = Object.keys(groupsObj).filter(g => g && g.endsWith('@g.us'));
                }
            }
        } catch (_) {}

        if (gids.length === 0) {
            if (isMain) {
                try {
                    const { loadLocalDB } = await import('./database.js');
                    const db = loadLocalDB();
                    if (Array.isArray(db?.knownGroups)) {
                        gids = db.knownGroups.filter(g => g && g.endsWith('@g.us'));
                    }
                } catch (_) {}
            } else if (Array.isArray(sock.subBotConfig?.knownGroups)) {
                gids = sock.subBotConfig.knownGroups.filter(g => g && g.endsWith('@g.us'));
            }
        }

        const uniqueGids = Array.from(new Set(gids));
        for (const gid of uniqueGids) {
            if (sentGroupIds.has(gid)) continue;
            sentGroupIds.add(gid);
            try {
                await sock.sendMessage(gid, { text: cleanText });
                groupsSent++;
            } catch (_) {
                groupsFailed++;
            }
            await new Promise(r => setTimeout(r, 1200));
        }
    }));

    return {
        workerId: WORKER_ID,
        botsCount: bots.length,
        groupsSent,
        groupsFailed
    };
}

/**
 * 📢 بث الإذاعة عبر جميع السيرفرات النشطة في الكلاستر لتصل لكل جروبات كل البوتات (للأدمن/الحج الأساسي فقط)
 */
export async function dispatchClusterGroupBroadcast(messageText) {
    const cleanText = String(messageText || '').trim();
    const activeWorkers = await getActiveClusterWorkers();
    const remoteWorkers = activeWorkers.filter(w => w.workerId && w.workerId !== WORKER_ID);

    const batchId = `bc_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const now = Date.now();

    // إطلاق الإذاعة على السيرفر المحلي والسيرفرات الأخرى بالتوازي
    const localPromise = broadcastTextToLocalBotGroups(cleanText).catch(() => ({
        workerId: WORKER_ID,
        botsCount: 0,
        groupsSent: 0,
        groupsFailed: 0
    }));

    if (remoteWorkers.length > 0) {
        await Promise.allSettled(remoteWorkers.map(w => {
            const tId = `${batchId}_${w.workerId}`;
            return rtdbPut(`tasks/${encodeURIComponent(w.workerId)}/${tId}`, {
                id: tId,
                type: 'broadcast-groups',
                payload: { messageText: cleanText },
                resultPath: `results/${batchId}/${encodeURIComponent(w.workerId)}`,
                createdAt: now
            });
        }));
    }

    const localRes = await localPromise;
    let totalBots = localRes.botsCount || 0;
    let totalGroupsSent = localRes.groupsSent || 0;
    let totalGroupsFailed = localRes.groupsFailed || 0;
    let workersResponded = 1;

    if (remoteWorkers.length > 0) {
        const deadline = Date.now() + 45000;
        let collected = {};
        while (Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 1000));
            const res = await rtdbGet(`results/${batchId}`);
            if (res && typeof res === 'object') {
                collected = res;
                if (Object.keys(collected).length >= remoteWorkers.length) break;
            }
        }
        rtdbDelete(`results/${batchId}`).catch(() => {});

        for (const item of Object.values(collected)) {
            if (item && item.success && item.data) {
                workersResponded++;
                totalBots += Number(item.data.botsCount) || 0;
                totalGroupsSent += Number(item.data.groupsSent) || 0;
                totalGroupsFailed += Number(item.data.groupsFailed) || 0;
            }
        }
    }

    return {
        totalWorkers: Math.max(1, remoteWorkers.length + 1),
        workersResponded,
        totalBots,
        totalGroupsSent,
        totalGroupsFailed
    };
}
