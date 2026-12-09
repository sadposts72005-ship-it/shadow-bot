// plugins/game-ttt.js
import { shadowTheme } from '../core/theme.js';
import { modifyUserPoints } from '../core/points.js';
import { sendCommandPoll, closePollsByScope, getConnBotIdKey, cleanPhoneNum } from '../core/polls.js';

// دالة للتأخير المخصص
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// دالة موحدة لعمل الريأكشن والتأخير قبل إرسال الرسائل النصية
async function waitAndReact(conn, id, m) {
    await delay(1000);
    await conn.sendMessage(id, { react: { text: '🎮', key: m.key } }).catch(() => {});
    await delay(2500);
}

function collectSenderAliases(m, fallbackSender = null) {
    const raw = [
        m?._pollVoterJid,
        m?.key?.participant,
        m?.key?.participantAlt,
        m?.key?.remoteJidAlt,
        m?.sender,
        fallbackSender
    ].filter(Boolean);
    const out = new Set();
    for (const item of raw) {
        const str = String(item).trim();
        if (!str) continue;
        out.add(str);
        if (str.endsWith('@lid')) {
            out.add(str.replace('@lid', '@s.whatsapp.net'));
        }
    }
    return Array.from(out);
}

function isSameAliasSet(storedAliases, incomingAliases) {
    const aList = Array.isArray(storedAliases) ? storedAliases : (storedAliases ? [storedAliases] : []);
    const bList = Array.isArray(incomingAliases) ? incomingAliases : (incomingAliases ? [incomingAliases] : []);
    if (aList.length === 0 || bList.length === 0) return false;
    const bStr = new Set(bList.map(x => String(x).toLowerCase()));
    const bNums = new Set(bList.map(cleanPhoneNum).filter(Boolean));
    for (const a of aList) {
        if (!a) continue;
        if (bStr.has(String(a).toLowerCase())) return true;
        const num = cleanPhoneNum(a);
        if (num && bNums.has(num)) return true;
    }
    return false;
}

function getTurnAllowedVoters(game) {
    if (!game) return null;
    const turn = game.turn === 'p2' ? 'p2' : 'p1';
    const aliases = game.playerAliases?.[turn];
    if (Array.isArray(aliases) && aliases.length > 0) return aliases;
    const direct = game.players?.[turn];
    return direct && direct !== 'bot' ? [direct] : null;
}

// 🛠️ دالة رسم الساحة وإرسالها بالثيم
async function sendBoard(conn, id, board, m, mode, result = null, allowedVoters = null) {
    let render = board.map((v, i) => v ? v : ['1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣'][i]);

    let boardStr = `${render.slice(0, 3).join(' ')}\n` +
        `> ${render.slice(3, 6).join(' ')}\n` +
        `> ${render.slice(6).join(' ')}`;

    let sections = [
        { type: 'title', text: 'سـاحـة الـمـعـركـة (XO) 🎮' },
        { type: 'spacer' },
        { type: 'line', text: boardStr }
    ];

    if (result) {
        sections.push({ type: 'divider' });
        if (result === 'draw') {
            sections.push({ type: 'line', text: '🤝 *تـعـادل!* محدش عرف يسيطر على الساحة.' });
        } else {
            let winnerText = '';
            let isHumanWinner = false;
            if (mode === 'bot') {
                winnerText = result === '❌' ? 'أنت الفائز! 🎉' : 'البوت الذكي 🤖';
                isHumanWinner = (result === '❌');
            } else {
                winnerText = result === '❌' ? 'اللاعب الأول ❌' : 'اللاعب الثاني ⭕';
                isHumanWinner = true;
            }
            sections.push({ type: 'line', text: `🎉 *الـفـائـز:* ${winnerText}` });
            if (isHumanWinner) {
                sections.push({ type: 'line', text: '🎁 *الجائزة:* +100 نقطة تمت إضافتها إلى بروفايلك! 🪙' });
            }
        }
    } else {
        sections.push({ type: 'divider' });
        sections.push({ type: 'line', text: '👉 الدور الحالي على اللاعب التالي.. أرسل رقم المربع (1-9)' });
    }

    const botIdKey = getConnBotIdKey(conn);
    await conn.sendMessage(id, { text: shadowTheme.build(sections) }, { quoted: m });
    if (result) {
        await delay(500);
        await sendCommandPoll(conn, id, {
            title: '🎮 انتهت جولة XO — ماذا تريد الآن؟',
            options: [
                { label: '🔄 العب XO ضد البوت مجدداً', command: 'اكس او' },
                { label: '⚔️ تحدي XO مع شخص', command: 'اكس او شخص' },
                { label: '🎮 قائمة الألعاب', command: 'قسم 1' }
            ],
            botIdKey,
            chatScopeKey: 'game_ttt'
        });
    } else {
        const numEmojis = ['1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣'];
        const moveOptions = [];
        board.forEach((v, i) => {
            if (v === null) {
                moveOptions.push({ label: `${numEmojis[i]} اختر المربع ${i + 1}`, command: String(i + 1) });
            }
        });
        moveOptions.push({ label: '🏳️ إلغاء لعبة XO', command: 'الغاء اكس او' });
        await delay(400);
        await sendCommandPoll(conn, id, {
            title: '❌⭕ اضغط على المربع اللي عايز تلعب فيه:',
            options: moveOptions,
            botIdKey,
            allowedVoters,
            chatScopeKey: 'game_ttt'
        });
    }
}

const wins = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];

function checkWinner(board) {
    for (let [a,b,c] of wins) {
        if (board[a] && board[a] === board[b] && board[a] === board[c]) return board[a];
    }
    return board.includes(null) ? null : 'draw';
}

// ذكاء اصطناعي بسيط للبوت لاختيار حركة ذكية أو عشوائية
function makeBotMove(board) {
    let emptyCells = [];
    board.forEach((v, i) => { if (v === null) emptyCells.push(i); });

    // 1. هل يمكن للبوت الفوز في هذه الحركة؟
    for (let cell of emptyCells) {
        let testBoard = [...board];
        testBoard[cell] = '⭕';
        if (checkWinner(testBoard) === '⭕') return cell;
    }

    // 2. هل يمكن للاعب الفوز في حركته القادمة؟ (قم بحظره)
    for (let cell of emptyCells) {
        let testBoard = [...board];
        testBoard[cell] = '❌';
        if (checkWinner(testBoard) === '❌') return cell;
    }

    // 3. اختيار عشوائي إذا لم يجد
    if (emptyCells.includes(4)) return 4; // السيطرة على المنتصف أولاً
    return emptyCells[Math.floor(Math.random() * emptyCells.length)];
}

const handler = async (m, conn) => {
    conn.gameSolo = conn.gameSolo || {};

    let from = m.key.remoteJid || m.chat;
    if (!from) return false;
    let id = from.endsWith('@lid') ? from.replace('@lid', '@s.whatsapp.net') : from;

    let rawSender = m.key.participant || m.key.remoteJid || m.sender;
    let sender = rawSender.endsWith('@lid') ? rawSender.replace('@lid', '@s.whatsapp.net') : rawSender;

    let isGroup = id.endsWith('@g.us');
    let body = m.message?.conversation || m.message?.extendedTextMessage?.text || '';
    let text = body.toLowerCase().trim();

    // 💡 أمر المساعدة ومعرفة طريقة اللعب الجديد
    if (text === 'كيف لعب اكس او' || text === 'كيف العب اكس او') {
        let helpMsg = shadowTheme.build([
            { type: 'title', text: '💡 دليل طريقة لعب إكس أو (XO)' },
            { type: 'spacer' },
            { type: 'line', text: '🎮 *الأنماط المتاحة للعب:*' },
            { type: 'line', text: '1️⃣ اكتب (*اكس او*) ➔ للعب ضد شادو بوت الذكي تلقائياً.' },
            { type: 'line', text: '2️⃣ اكتب (*اكس او شخص*) ➔ لفتح غرفة تحدي ضد صديقك داخل الجروب.' },
            { type: 'divider' },
            { type: 'line', text: '📝 *طريقة اللعب الخطوات:*' },
            { type: 'line', text: '• بمجرد بدء اللعبة، ستظهر لك لوحة مكونة من أرقام من (1 إلى 9).' },
            { type: 'line', text: '• في دورك، أرسل رقم المربع الذي تريد وضع علامتك فيه مباشرة في الشات.' },
            { type: 'line', text: '• الهدف هو تشكيل خط أفقي، رأسي، أو قطري مكون من 3 علامات متشابهة قبل خصمك!' },
            { type: 'divider' },
            { type: 'line', text: '🚫 لإلغاء الجيم في أي وقت اكتب: (*الغاء اكس او*)' }
        ]);
        await waitAndReact(conn, id, m);
        await conn.sendMessage(id, { text: helpMsg }, { quoted: m });
        return true;
    }

    // 1️⃣ أمر الإلغاء (مؤمن ومعدل بدون ظهور ID)
    if (text === 'الغاء اكس او' || text === 'إلغاء اكس او') {
        if (!conn.gameSolo[id]) {
            await waitAndReact(conn, id, m);
            await conn.sendMessage(id, { text: shadowTheme.warning('لا توجد لعبة قائمة للإلغاء حالياً.') }, { quoted: m });
            return true;
        }

        let game = conn.gameSolo[id];
        const callerAliases = collectSenderAliases(m, sender);
        const isP1 = isSameAliasSet(game.playerAliases?.p1 || game.players?.p1, callerAliases);
        const isP2 = isSameAliasSet(game.playerAliases?.p2 || game.players?.p2, callerAliases);
        if (game.mode === 'pvp' && (game.players?.p1 || game.players?.p2) && !isP1 && !isP2) {
            await waitAndReact(conn, id, m);
            await conn.sendMessage(id, { text: shadowTheme.error('❌ عذراً، اللاعبين داخل الجيم فقط هم من يمكنهم إلغاء اللعبة!') }, { quoted: m });
            return true;
        }

        if (game.timeout) clearTimeout(game.timeout);
        delete conn.gameSolo[id];
        await closePollsByScope(conn, id, getConnBotIdKey(conn), 'game_ttt');
        await waitAndReact(conn, id, m);
        await conn.sendMessage(id, { text: shadowTheme.success('تم إلغاء لعبة XO بنجاح! 🚫') }, { quoted: m });
        return true;
    }

    // 2️⃣ نمط اللعب ضد البوت تلقائياً (اكس او / اكس_او)
    if (/^(اكس_او|اكس او)$/i.test(text)) {
        if (conn.gameSolo[id]) {
            await waitAndReact(conn, id, m);
            await conn.sendMessage(id, { text: shadowTheme.warning('⚠️ توجد لعبة قائمة بالفعل في هذا الشات!') }, { quoted: m });
            return true;
        }

        const p1Aliases = collectSenderAliases(m, sender);
        conn.gameSolo[id] = {
            board: Array(9).fill(null),
            mode: 'bot',
            turn: 'p1',
            players: { p1: sender, p2: 'bot' },
            playerAliases: { p1: p1Aliases, p2: [] },
            timeout: null
        };

        let botStartMsg = shadowTheme.build([
            { type: 'title', text: '🤖 بدأت جولة XO ضد البوت الذكي!' },
            { type: 'spacer' },
            { type: 'line', text: '⚔️ أنت الآن تلعب بـ (❌) والبوت يلعب بـ (⭕)' },
            { type: 'divider' },
            { type: 'line', text: '👉 افتتح اللعب، أرسل رقم المربع الآن من (1-9).' }
        ]);

        await waitAndReact(conn, id, m);
        await conn.sendMessage(id, { text: botStartMsg, mentions: [sender] }, { quoted: m });
        
        // ⏱️ التأخير المطلوب هنا للفصل بين الرسالتين بثانيتين ونصف
        await delay(2500); 
        await sendBoard(conn, id, conn.gameSolo[id].board, m, 'bot', null, getTurnAllowedVoters(conn.gameSolo[id]));
        return true;
    }

    // 3️⃣ نمط إنشاء الغرفة لشخصين (اكس او شخص)
    if (/^(اكس_او شخص|اكس او شخص)$/i.test(text)) {
        if (!isGroup) {
            await waitAndReact(conn, id, m);
            await conn.sendMessage(id, { text: shadowTheme.error('وضعية التحدي بين شخصين متوفرة داخل الجروبات فقط.') }, { quoted: m });
            return true;
        }

        if (conn.gameSolo[id]) {
            await waitAndReact(conn, id, m);
            await conn.sendMessage(id, { text: shadowTheme.warning('⚠️ توجد لعبة قائمة بالفعل في هذا الشات!') }, { quoted: m });
            return true;
        }

        conn.gameSolo[id] = {
            board: Array(9).fill(null),
            mode: 'pvp',
            turn: 'p1',
            players: { p1: null, p2: null },
            playerAliases: { p1: [], p2: [] },
            timeout: null
        };

        conn.gameSolo[id].timeout = setTimeout(async () => {
            if (conn.gameSolo[id] && (!conn.gameSolo[id].players.p1 || !conn.gameSolo[id].players.p2)) {
                await conn.sendMessage(id, { text: shadowTheme.warning('⏱️ انتهى وقت انتظار اللاعبين لانطلاق التحدي! تم إلغاء الغرفة.') });
                delete conn.gameSolo[id];
                await closePollsByScope(conn, id, getConnBotIdKey(conn), 'game_ttt');
            }
        }, 45000);

        await waitAndReact(conn, id, m);
        const pvpPoll = await sendCommandPoll(conn, id, {
            title: '⚔️ غرفة تحدي XO (تنتظر لاعبين — 45 ثانية) — اضغط للانضمام:',
            options: [
                { label: '✋ انضمام للتحدي الآن', command: 'انضمام' },
                { label: '🏳️ إلغاء الغرفة', command: 'الغاء اكس او' }
            ],
            quoted: m,
            botIdKey: getConnBotIdKey(conn),
            deleteOnVote: false,
            closeOnCommands: ['الغاء اكس او'],
            chatScopeKey: 'game_ttt'
        });
        if (!pvpPoll) {
            let pvpWaitMsg = `⚔️ *غرفة تحدي XO مفتوحة!* اكتب *انضمام* (45 ثانية)`;
            await conn.sendMessage(id, { text: pvpWaitMsg }, { quoted: m });
        }
        return true;
    }
    return false;
};

handler.before = async (m, conn) => {
    conn.gameSolo = conn.gameSolo || {};
    let from = m.key.remoteJid || m.chat;
    if (!from) return false;
    let id = from.endsWith('@lid') ? from.replace('@lid', '@s.whatsapp.net') : from;

    let game = conn.gameSolo[id];
    if (!game) return false;

    let body = m.message?.conversation || m.message?.extendedTextMessage?.text || '';
    let text = body.trim().toLowerCase();

    let rawSender = m.key.participant || m.key.remoteJid || m.sender;
    let sender = rawSender.endsWith('@lid') ? rawSender.replace('@lid', '@s.whatsapp.net') : rawSender;
    const senderAliases = collectSenderAliases(m, sender);

    // 🌟 نظام الانضمام بدون إظهار الـ ID
    if (text === 'انضمام' && game.mode === 'pvp') {
        game.playerAliases = game.playerAliases || { p1: [], p2: [] };
        if (!game.players.p1) {
            game.players.p1 = sender;
            game.playerAliases.p1 = senderAliases;
            await waitAndReact(conn, id, m);
            await conn.sendMessage(id, { text: shadowTheme.success(`✅ انضم اللاعب الأول بنجاح (❌) برقمك الثمين وجاري انتظار الخصم...`), mentions: [sender] }, { quoted: m });
            return true;
        }
        if (game.players.p1 && !game.players.p2) {
            if (isSameAliasSet(game.playerAliases.p1.length ? game.playerAliases.p1 : game.players.p1, senderAliases)) {
                await waitAndReact(conn, id, m);
                await conn.sendMessage(id, { text: shadowTheme.error('❌ أنت مسجل كاللاعب الأول بالفعل! انتظر خصمك.') }, { quoted: m });
                return true;
            }
            game.players.p2 = sender;
            game.playerAliases.p2 = senderAliases;

            if (game.timeout) clearTimeout(game.timeout);

            game.timeout = setTimeout(async () => {
                if (conn.gameSolo[id]) {
                    await conn.sendMessage(id, { text: shadowTheme.warning('⏱️ انتهى وقت الحركة (30 ثانية)! تم إلغاء اللعبة.') });
                    delete conn.gameSolo[id];
                    await closePollsByScope(conn, id, getConnBotIdKey(conn), 'game_ttt');
                }
            }, 30000);

            let startGroupMsg = shadowTheme.build([
                { type: 'title', text: 'اكتملت الغرفة وانطلقت المعركة! ⚔️' },
                { type: 'spacer' },
                { type: 'line', text: '❌ اللاعب الأول: جاهز في الميدان!' },
                { type: 'line', text: '⭕ اللاعب الثاني: دخل التحدي الآن!' },
                { type: 'divider' },
                { type: 'line', text: '👉 البداية عند اللاعب الأول (❌)، أرسل رقم المربع الآن.' }
            ]);

            await waitAndReact(conn, id, m);
            await conn.sendMessage(id, { text: startGroupMsg, mentions: [game.players.p1, game.players.p2] }, { quoted: m });
            
            // ⏱️ التأخير المطلوب هنا للفصل بين الرسالتين عند اكتمال غرفة التحدي
            await delay(2500);
            await sendBoard(conn, id, game.board, m, 'pvp', null, getTurnAllowedVoters(game));
            return true;
        }
        if (game.players.p1 && game.players.p2) {
            await waitAndReact(conn, id, m);
            await conn.sendMessage(id, { text: shadowTheme.warning('⚠️ الغرفة ممتلئة بالفعل والقتال شغال حالياً!') }, { quoted: m });
            return true;
        }
    }

    // فحص الأرقام (1-9) للعب الحركات
    let pos = parseInt(text) - 1;
    if (isNaN(pos) || pos < 0 || pos > 8) return false;

    // التأكد من اكتمال المعطيات
    if (game.mode === 'pvp' && (!game.players.p1 || !game.players.p2)) return false;
    const isP1 = isSameAliasSet(game.playerAliases?.p1?.length ? game.playerAliases.p1 : game.players.p1, senderAliases);
    const isP2 = isSameAliasSet(game.playerAliases?.p2?.length ? game.playerAliases.p2 : game.players.p2, senderAliases);
    if (!isP1 && !isP2) return false;

    if (game.board[pos] !== null) {
        await waitAndReact(conn, id, m);
        await conn.sendMessage(id, { text: shadowTheme.error('هذا المربع محجوز بالفعل! اختر رقماً آخر.') }, { quoted: m });
        return true;
    }

    if ((game.turn === 'p1' && !isP1) || (game.turn === 'p2' && !isP2)) {
        await waitAndReact(conn, id, m);
        await conn.sendMessage(id, { text: shadowTheme.warning('مش دورك! انتظر حركتك المحددة.') }, { quoted: m });
        return true;
    }

    // تنفيذ حركة اللاعب
    game.board[pos] = game.turn === 'p1' ? '❌' : '⭕';
    let result = checkWinner(game.board);

    if (result) {
        if (result !== 'draw') {
            const p1Jid = game.players?.p1 || game.p1;
            const p2Jid = game.players?.p2 || game.p2;
            let winnerJid = (result === '❌') ? p1Jid : (game.mode === 'pvp' ? p2Jid : null);
            if (winnerJid && winnerJid !== 'bot') {
                modifyUserPoints(winnerJid, 100, m.pushName);
            }
        }
        await waitAndReact(conn, id, m);
        await sendBoard(conn, id, game.board, m, game.mode, result);
        if (game.timeout) clearTimeout(game.timeout);
        delete conn.gameSolo[id];
        return true;
    }

    // تبديل الأدوار وتحديث المؤقت
    if (game.timeout) clearTimeout(game.timeout);

    if (game.mode === 'bot') {
        // دور البوت تلقائياً
        let botPos = makeBotMove(game.board);
        if (botPos !== undefined) {
            game.board[botPos] = '⭕';
        }
        result = checkWinner(game.board);
        if (result && result !== 'draw' && result === '❌') {
            const p1Jid = game.players?.p1 || game.p1 || sender;
            if (p1Jid && p1Jid !== 'bot') {
                modifyUserPoints(p1Jid, 100, m.pushName);
            }
        }
        await waitAndReact(conn, id, m);
        await sendBoard(conn, id, game.board, m, 'bot', result, result ? null : getTurnAllowedVoters(game));

        if (result) {
            delete conn.gameSolo[id];
        }
    } else {
        // نمط الأشخاص - تحويل الدور للخصم الآخر
        game.turn = game.turn === 'p1' ? 'p2' : 'p1';
        await waitAndReact(conn, id, m);
        await sendBoard(conn, id, game.board, m, 'pvp', null, getTurnAllowedVoters(game));

        game.timeout = setTimeout(async () => {
            if (conn.gameSolo[id]) {
                await conn.sendMessage(id, { text: shadowTheme.warning('⏱️ انتهى وقت اللعب (30 ثانية)! تم إلغاء اللعبة لعدم الاستجابة.') });
                delete conn.gameSolo[id];
                await closePollsByScope(conn, id, getConnBotIdKey(conn), 'game_ttt');
            }
        }, 30000);
    }

    return true;
};

handler.command = /^(اكس_او شخص|اكس او شخص|انضمام|إلغاء اكس او|الغاء اكس او|اكس او|اكس_او|كيف لعب اكس او|كيف العب اكس او)$/i;
export default handler;
