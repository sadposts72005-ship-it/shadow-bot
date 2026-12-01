import fs from 'fs';
import path from 'path';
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
    loadSubBotsRegistry
} from './subbot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_ROOT = path.resolve(__dirname, '..');
const SUB_BOTS_REGISTRY = path.join(BOT_ROOT, 'sessions', 'sub_bots_registry.json');
const ISSUES_DB_FILE = path.join(BOT_ROOT, 'sessions', 'issues_db.json');

const RTDB_URL = (process.env.FIREBASE_RTDB_URL || 'https://shadow-bott-default-rtdb.firebaseio.com').replace(/\/+$/, '');
export const WORKER_ID = process.env.WORKER_ID || (process.env.NODE_ROLE === 'worker' ? ('worker_' + Math.random().toString(36).substring(2, 7)) : 'worker_main');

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

function getSubBotsDataForBridge() {
    try {
        const list = getSubBotsList();
        if (Array.isArray(list) && list.length > 0) {
            return list.map(b => {
                const cleanP = cleanPhoneNumber(b.phone) || b.phone;
                const isConn = activeSubBots.has(cleanP);
                return {
                    ...b,
                    workerId: WORKER_ID,
                    status: isConn ? 'active' : (b.status || 'stopped')
                };
            });
        }
    } catch (_) {}

    try {
        if (fs.existsSync(SUB_BOTS_REGISTRY)) {
            const raw = fs.readFileSync(SUB_BOTS_REGISTRY, 'utf8').trim();
            if (raw && raw !== '{}') {
                const reg = JSON.parse(raw);
                return Object.entries(reg).map(([phone, data]) => {
                    const cleanP = cleanPhoneNumber(phone) || phone;
                    const isConn = activeSubBots.has(cleanP);
                    const platform = data.installPlatform || (data.notifyJid?.startsWith('web:') ? 'web' : (data.notifyJid?.startsWith('tg:') ? 'telegram' : 'whatsapp'));
                    return {
                        phone: cleanP,
                        workerId: WORKER_ID,
                        botName: data.botName || 'بوت فرعي',
                        callName: data.callName || 'فرعي',
                        gender: data.gender === 'female' ? 'أنثى' : 'ذكر',
                        personality: data.personality === 'bad' ? 'قليل الأدب ومشاكس 😈🔥' : 'محترم ومؤدب 😇🤍',
                        adminPhone: data.adminPhone || '201129249396',
                        adminLid: data.adminLid || '',
                        platform: platform,
                        status: isConn ? 'active' : (data.status || 'stopped'),
                        installedAt: data.installedAt ? new Date(data.installedAt).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' }) : 'غير مسجل',
                        botPassword: data.botPassword || ''
                    };
                });
            }
        }
    } catch (_) {}

    return [];
}

async function rtdbPut(relPath, body) {
    const res = await fetch(`${RTDB_URL}/${relPath}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    return res.ok;
}

async function rtdbDelete(relPath) {
    try {
        await fetch(`${RTDB_URL}/${relPath}.json`, { method: 'DELETE' });
    } catch (_) {}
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

async function syncWorkerMetaNow() {
    try {
        const list = getSubBotsDataForBridge();
        const activeCount = list.filter(b => b.status === 'active' || b.status === 'stopped' || activePairingSockets.has(b.phone)).length;
        await rtdbPut(`workers/${encodeURIComponent(WORKER_ID)}/meta`, {
            workerId: WORKER_ID,
            lastHeartbeat: Date.now(),
            botsCount: activeCount
        });
    } catch (_) {}
}

async function markSubBotConnectedInRTDB(cleanP) {
    if (!cleanP) return;
    await rtdbPut(`status/${cleanP}`, {
        connected: true,
        status: 'active',
        workerId: WORKER_ID,
        updatedAt: Date.now()
    }).catch(() => {});
    await syncWorkerMetaNow();
}

global.onSubBotConnectedForBridge = (cleanP) => {
    markSubBotConnectedInRTDB(cleanP).catch(() => {});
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
    console.log(`📥 [Bridge Worker: ${WORKER_ID}] مهمة واردة من الموقع: [${type}] (ID: ${id})`);

    try {
        if (type === 'install-subbot') {
            const { phone, botName, callName, adminPhone, gender, personality } = payload;
            const cleanP = cleanPhoneNumber ? cleanPhoneNumber(phone) : phone;

            await rtdbPut(`status/${cleanP}`, {
                connected: false,
                status: 'waiting',
                workerId: WORKER_ID,
                updatedAt: Date.now()
            }).catch(() => {});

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
                    adminPhone,
                    adminPhone === '201129249396' ? '194961618301016' : '',
                    gender,
                    personality,
                    global.conn || null,
                    `web:${Date.now()}`,
                    null,
                    async (notifyText) => {
                        const text = String(notifyText || '').trim();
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
                await syncWorkerMetaNow();
                await resolveBridgeTask(task, true, clearRes);
                return;
            }
            if (action === 'update' || action === 'git-pull' || type === 'update') {
                await resolveBridgeTask(task, true, { success: true, message: `🚀 جاري تحديث الخادم (+${WORKER_ID}) وسحب أحدث كود...` });
                try {
                    const { exec } = await import('child_process');
                    exec('git pull origin main', (err, stdout) => {
                        console.log(`[Bridge Worker: ${WORKER_ID}] تم استلام أمر تحديث وسحب:`, stdout || err?.message);
                        setTimeout(() => { process.exit(0); }, 1500);
                    });
                } catch (_) {
                    setTimeout(() => { process.exit(0); }, 1500);
                }
            } else {
                await resolveBridgeTask(task, false, null, 'إجراء نظام غير مدعوم');
            }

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

    // 1. نبضة خفيفة كل 25 ثانية لتحديث حالة السيرفر وعدد البوتات فقط (استهلاك شبه صفري)
    setTimeout(syncWorkerMetaNow, 800);
    setInterval(syncWorkerMetaNow, 25000);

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
