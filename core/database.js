import fs from 'fs';
import path from 'path';

const dbPath = path.join(process.cwd(), 'scramble_db.json');

// مسارات النسخ الاحتياطية المحمية داخل مجلدات الجلسات (غير متبعة في Git Pull)
const BACKUP_PATHS = [
    path.join(process.cwd(), 'session_data', 'scramble_db_backup.json'),
    path.join(process.cwd(), 'sessions', 'scramble_db_backup.json')
];

let _dbCache = {
    path: '',
    sig: '',
    data: null,
    checkedAt: 0
};

function getSafeMtime(filePath) {
    try {
        return fs.statSync(filePath).mtimeMs || 0;
    } catch (_) {
        return 0;
    }
}

export function loadLocalDB() {
    const activeDbPath = path.join(process.cwd(), 'scramble_db.json');
    const now = Date.now();
    if (_dbCache.data && _dbCache.path === activeDbPath && (now - _dbCache.checkedAt) < 2000) {
        return _dbCache.data;
    }
    const mainSig = `${activeDbPath}|${getSafeMtime(activeDbPath)}|${getSafeMtime(BACKUP_PATHS[0])}|${getSafeMtime(BACKUP_PATHS[1])}`;
    if (_dbCache.data && _dbCache.path === activeDbPath && _dbCache.sig === mainSig) {
        _dbCache.checkedAt = now;
        return _dbCache.data;
    }

    let db = null;
    let backupDb = null;

    // 1. قراءة قاعدة البيانات الأساسية إن وجدت
    try {
        if (fs.existsSync(activeDbPath)) {
            const raw = fs.readFileSync(activeDbPath, 'utf-8');
            if (raw && raw.trim() !== '') {
                db = JSON.parse(raw);
            }
        }
    } catch (e) {
        console.error("خطأ في قراءة قاعدة البيانات الأساسية:", e?.message || e);
    }

    // 2. فحص أحدث نسخة احتياطية محمية من مجلدات الجلسات (session_data و sessions)
    for (const bp of BACKUP_PATHS) {
        try {
            if (fs.existsSync(bp)) {
                const bRaw = fs.readFileSync(bp, 'utf-8');
                if (bRaw && bRaw.trim() !== '') {
                    const b = JSON.parse(bRaw);
                    if (!backupDb || (b.lastSavedAt && b.lastSavedAt > (backupDb.lastSavedAt || 0))) {
                        backupDb = b;
                    }
                }
            }
        } catch (_) {}
    }

    // 3. إذا كانت النسخة الاحتياطية أحدث (بسبب قيام المستخدم بـ Git Pull على السيرفر واسترجاع نسخة قديمة):
    // نعتمد النسخة الاحتياطية المحمية ونسترجعها فوراً إلى scramble_db.json
    if (backupDb) {
        const dbTime = Number(db?.lastSavedAt) || 0;
        const backupTime = Number(backupDb?.lastSavedAt) || 0;

        if (!db || backupTime > (dbTime + 1000)) {
            db = backupDb;
            try {
                fs.writeFileSync(activeDbPath, JSON.stringify(db, null, 2), 'utf-8');
                console.log('🛡️ [Database Safety] تم استرجاع أحدث بيانات قاعدة البيانات والحجاج من النسخة المحمية بنجاح!');
            } catch (_) {}
        } else if (db) {
            // دمج الحجاج والأقسام الحساسة لضمان عدم ضياع أي رتبة تمت ترقيتها
            if (Array.isArray(backupDb.hajjUsers)) {
                if (!db.hajjUsers) db.hajjUsers = [];
                for (const u of backupDb.hajjUsers) {
                    if (!db.hajjUsers.includes(u)) db.hajjUsers.push(u);
                }
            }
            if (Array.isArray(backupDb.mainHajjUsers)) {
                if (!db.mainHajjUsers) db.mainHajjUsers = [];
                for (const u of backupDb.mainHajjUsers) {
                    if (!db.mainHajjUsers.includes(u)) db.mainHajjUsers.push(u);
                }
            }
            if (backupDb.users && typeof backupDb.users === 'object') {
                if (!db.users) db.users = {};
                for (const [k, v] of Object.entries(backupDb.users)) {
                    if (!db.users[k]) db.users[k] = v;
                }
            }
            if (backupDb.mutedUsers && typeof backupDb.mutedUsers === 'object') {
                if (!db.mutedUsers) db.mutedUsers = {};
                for (const [gid, list] of Object.entries(backupDb.mutedUsers)) {
                    if (!db.mutedUsers[gid]) db.mutedUsers[gid] = list;
                }
            }
            if (backupDb.watchedAdmins && typeof backupDb.watchedAdmins === 'object') {
                if (!db.watchedAdmins) db.watchedAdmins = {};
                for (const [gid, list] of Object.entries(backupDb.watchedAdmins)) {
                    if (!db.watchedAdmins[gid]) db.watchedAdmins[gid] = list;
                }
            }
            if (Array.isArray(backupDb.disabledMuslim)) {
                if (!db.disabledMuslim) db.disabledMuslim = [];
                for (const g of backupDb.disabledMuslim) {
                    if (!db.disabledMuslim.includes(g)) db.disabledMuslim.push(g);
                }
            }
            if (Array.isArray(backupDb.disabledWelcomes)) {
                if (!db.disabledWelcomes) db.disabledWelcomes = [];
                for (const g of backupDb.disabledWelcomes) {
                    if (!db.disabledWelcomes.includes(g)) db.disabledWelcomes.push(g);
                }
            }
            // لا ندمج lidMap القديمة منعاً لاختلاط المعرفات وتوجيه الأوامر لأشخاص آخرين
            if (backupDb.telegramToken && !db.telegramToken) {
                db.telegramToken = backupDb.telegramToken;
            }
        }
    }

    if (!db) {
        db = {
            users: {},
            bannedUsers: [],
            bannedGroups: [],
            disabledWelcomes: [],
            disabledMuslim: [],
            warns: {},
            warnGivers: {},
            hajjUsers: [],
            mainHajjUsers: [],
            timedGroupControls: {},
            mutedUsers: {},
            watchedAdmins: {},
            antiBan: {},
            knownGroups: [],
            lidMap: {}
        };
    }

    // التأكد من تهيئة كافة الحقول لعدم حدوث أخطاء برمجية
    if (!db.users) db.users = {};
    if (!db.warns) db.warns = {};
    if (!db.warnGivers) db.warnGivers = {};
    if (!db.hajjUsers) db.hajjUsers = [];
    if (!db.mainHajjUsers) db.mainHajjUsers = [];
    if (!db.bannedGroups) db.bannedGroups = [];
    if (!db.disabledWelcomes) db.disabledWelcomes = [];
    if (!db.disabledMuslim) db.disabledMuslim = [];
    if (!db.bannedUsers) db.bannedUsers = [];
    if (!db.timedGroupControls) db.timedGroupControls = {};
    if (!db.mutedUsers) db.mutedUsers = {};
    if (!db.watchedAdmins) db.watchedAdmins = {};
    if (!db.antiBan) db.antiBan = {};
    if (!db.knownGroups) db.knownGroups = [];
    
    // 🔒 تطهير وحماية خريطة lidMap للحج شادو الأصلي فقط، ومسح كافة المخططات الخاطئة السابقة
    db.lidMap = {
        '201129249396': '194961618301016',
        '194961618301016': '201129249396'
    };
    if (!db.telegramToken || db.telegramToken.startsWith('9183897015') || db.telegramToken.includes('AAF80Wa')) {
        db.telegramToken = '9240074974:AAF8OWaXmW1ET_BqucTgkZ4qa0uMQWzJGNA';
    }

    _dbCache = {
        path: activeDbPath,
        sig: `${activeDbPath}|${getSafeMtime(activeDbPath)}|${getSafeMtime(BACKUP_PATHS[0])}|${getSafeMtime(BACKUP_PATHS[1])}`,
        data: db,
        checkedAt: Date.now()
    };

    return db;
}

let _lastBackupFlushAt = 0;

export function saveLocalDB(data) {
    if (!data || typeof data !== 'object') return;
    const activeDbPath = path.join(process.cwd(), 'scramble_db.json');
    try {
        if (!data.telegramToken || data.telegramToken.startsWith('9183897015') || data.telegramToken.includes('AAF80Wa')) {
            data.telegramToken = '9240074974:AAF8OWaXmW1ET_BqucTgkZ4qa0uMQWzJGNA';
        }
        data.lastSavedAt = Date.now();
        const jsonStr = JSON.stringify(data, null, 2);

        // حفظ في المسار الرئيسي
        fs.writeFileSync(activeDbPath, jsonStr, 'utf-8');

        // حفظ في النسخ المحمية كل 5 ثوانٍ كحد أقصى أو في بيئة غير مكتظة لتخفيف الضغط على القرص
        const now = Date.now();
        if (now - _lastBackupFlushAt >= 5000 || !fs.existsSync(BACKUP_PATHS[0])) {
            _lastBackupFlushAt = now;
            for (const bp of BACKUP_PATHS) {
                try {
                    const dir = path.dirname(bp);
                    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                    fs.writeFileSync(bp, jsonStr, 'utf-8');
                } catch (_) {}
            }
        }

        _dbCache = {
            path: activeDbPath,
            sig: `${activeDbPath}|${getSafeMtime(activeDbPath)}|${getSafeMtime(BACKUP_PATHS[0])}|${getSafeMtime(BACKUP_PATHS[1])}`,
            data,
            checkedAt: Date.now()
        };
    } catch (e) {
        console.error("خطأ في حفظ قاعدة البيانات:", e?.message || e);
    }
}

export { dbPath };
export default { loadLocalDB, saveLocalDB, dbPath };
