// plugins/shadow-economy.js
// 💰 نظام الاقتصاد السريع المرتبط بنقاط البروفايل (يومي | عمل | تحويل | سرقة)
import { loadDB, saveDB, findUserKeyAndData, modifyUserPoints, getUserPoints, getCleanNumber } from '../core/points.js';

function normalizeAr(text) {
    if (!text) return '';
    return String(text).trim().toLowerCase()
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/\s+/g, ' ');
}

function formatRemaining(ms) {
    const totalSec = Math.max(1, Math.ceil(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h} ساعة و ${m} دقيقة`;
    if (m > 0) return `${m} دقيقة و ${s} ثانية`;
    return `${s} ثانية`;
}

const JOBS = [
    'برمجت موقع ويب لصاحبك 💻',
    'اشتغلت كاشير في كافيه ليلي ☕',
    'عملت مونتاج فيديو يوتيوب جامد 🎬',
    'صممت لوجو احترافي لمحل 🎨',
    'وصّلت طلبات أكل بالموتوسيكل 🛵',
    'صلّحت موبايل واحد صاحبك 📱',
    'دربت فريق كورة في الحارة ⚽',
    'بعت تذاكر حفلة وكسبت عمولة 🎟️',
    'ترجمت ملف مهم بسرعة 🌐',
    'اشتغلت جيمر وكسبت بطولة صغيرة 🎮'
];

export async function handleShadowEconomyCommands({
    mek,
    currentConn,
    from,
    sender,
    pushName,
    normalizedBody,
    rawBody,
    isRealGroup,
    botName = 'شادو بوت',
    respondWithStrictTiming
}) {
    const norm = normalizeAr(normalizedBody || rawBody);
    const replyText = async (emoji, text, mentions = []) => {
        await respondWithStrictTiming(emoji, async () => {
            await currentConn.sendMessage(from, mentions.length ? { text, mentions } : { text }, { quoted: mek });
        });
    };

    const getEcoMeta = (jid) => {
        const db = loadDB();
        if (!db.ecoCooldowns) db.ecoCooldowns = {};
        const key = getCleanNumber(jid) || jid;
        if (!db.ecoCooldowns[key]) db.ecoCooldowns[key] = {};
        return { db, eco: db.ecoCooldowns[key], key };
    };

    // 1. أمر يومي (مكافأة كل 24 ساعة)
    if (/^(?:\.|\/|!)?(?:يومي|مكافاه|مكافأة|راتب\s*يومي|daily)$/i.test(norm)) {
        const { db, eco } = getEcoMeta(sender);
        const now = Date.now();
        const cooldown = 24 * 60 * 60 * 1000;
        if (eco.lastDaily && now - eco.lastDaily < cooldown) {
            const left = formatRemaining(cooldown - (now - eco.lastDaily));
            await replyText('⏳', `⏳ *استلمت مكافأتك اليومية بالفعل!*\n🔄 تعالَ بعد: *${left}*`);
            return true;
        }
        const reward = 250 + Math.floor(Math.random() * 251); // 250 - 500
        eco.lastDaily = now;
        saveDB(db);
        const res = modifyUserPoints(sender, reward, pushName);
        await replyText(
            '🎁',
            `🎁 *المكافأة اليومية — ${botName}* ✨\n` +
            `─── 𖤐 ──── 𖤐 ───\n` +
            `💰 *حصلت على:* +${reward} نقطة\n` +
            `🏦 *رصيدك الحالي:* ${res.points.toLocaleString('en-US')} نقطة\n` +
            `🎖️ *مستواك:* ${Math.max(1, Math.floor(res.points / 1000) + 1)}`
        );
        return true;
    }

    // 2. أمر عمل (شغل كل 15 دقيقة)
    if (/^(?:\.|\/|!)?(?:عمل|شغل|اشتغل|work)$/i.test(norm)) {
        const { db, eco } = getEcoMeta(sender);
        const now = Date.now();
        const cooldown = 15 * 60 * 1000;
        if (eco.lastWork && now - eco.lastWork < cooldown) {
            const left = formatRemaining(cooldown - (now - eco.lastWork));
            await replyText('⏳', `⏳ *أنت لسه راجع من الشغل، ارتاح شوية!*\n🔄 تقدر تشتغل تاني بعد: *${left}*`);
            return true;
        }
        const earned = 80 + Math.floor(Math.random() * 141); // 80 - 220
        const job = JOBS[Math.floor(Math.random() * JOBS.length)];
        eco.lastWork = now;
        saveDB(db);
        const res = modifyUserPoints(sender, earned, pushName);
        await replyText(
            '💼',
            `💼 *تقرير العمل — ${botName}* ⚡\n` +
            `─── 𖤐 ──── 𖤐 ───\n` +
            `🛠️ ${job}\n` +
            `💵 *أرباحك:* +${earned} نقطة\n` +
            `🏦 *رصيدك الحالي:* ${res.points.toLocaleString('en-US')} نقطة`
        );
        return true;
    }

    // 3. أمر تحويل نقاط (@منشن + المبلغ)
    const transferMatch = (rawBody || '').trim().match(/^(?:\.|\/|!)?(?:تحويل\s*نقاط|تحويل\s*فلوس|تحويل|حول)\s+([\s\S]+)$/i);
    if (transferMatch && !/https?:\/\//i.test(transferMatch[1])) {
        const rest = transferMatch[1];
        const ctxInfo = mek.message?.extendedTextMessage?.contextInfo;
        const target = ctxInfo?.mentionedJid?.[0] || ctxInfo?.participant || '';
        // استخراج الرقم (المبلغ) مع استبعاد رقم المنشن نفسه
        const withoutMentions = rest.replace(/@\d+/g, ' ').trim();
        const numMatch = withoutMentions.match(/\b(\d+)\b/);
        const amount = numMatch ? parseInt(numMatch[1], 10) : 0;

        if (!target || !amount) {
            // إذا لم يوجد منشن أو مبلغ، قد يكون المستخدم يقصد أمر "تحويل [رابط]" في downloader.js
            if (/^\s*https?:\/\//i.test(rest)) return false;
            if (!target && !numMatch) return false;
            await replyText(
                '💸',
                `💸 *طريقة تحويل النقاط:*\n• اعمل منشن أو ريبلاي واكتب:\n*تحويل @منشن 200*`
            );
            return true;
        }

        if (getCleanNumber(target) === getCleanNumber(sender)) {
            await replyText('😂', `😂 مش هينفع تحوّل نقاط لنفسك يا نجم!`);
            return true;
        }
        if (amount < 10) {
            await replyText('⚠️', `⚠️ أقل مبلغ للتحويل هو *10 نقاط*.`);
            return true;
        }

        const senderBal = getUserPoints(sender);
        if (senderBal < amount) {
            await replyText('❌', `❌ رصيدك لا يكفي!\n🏦 رصيدك الحالي: *${senderBal.toLocaleString('en-US')}* نقطة.`);
            return true;
        }

        const afterSender = modifyUserPoints(sender, -amount, pushName);
        const afterTarget = modifyUserPoints(target, amount);
        const sNum = getCleanNumber(sender);
        const tNum = getCleanNumber(target);

        await replyText(
            '💸',
            `✅ *تم تحويل النقاط بنجاح — ${botName}* 💸\n` +
            `─── 𖤐 ──── 𖤐 ───\n` +
            `📤 *من:* @${sNum}\n` +
            `📥 *إلى:* @${tNum}\n` +
            `💰 *المبلغ:* ${amount.toLocaleString('en-US')} نقطة\n` +
            `🏦 *رصيدك المتبقي:* ${afterSender.points.toLocaleString('en-US')} نقطة\n` +
            `🏦 *رصيد المستلم:* ${afterTarget.points.toLocaleString('en-US')} نقطة`,
            [sender, target]
        );
        return true;
    }

    // 4. أمر سرقة (@منشن أو ريبلاي) — غير متعارض مع "سرقه" (سرقة حقوق الاستيكر عند الرد على ستيكر)
    if (/^(?:\.|\/|!)?(?:سرقه|سرقة)(?:\s|$)/i.test(norm)) {
        const ctxInfo = mek.message?.extendedTextMessage?.contextInfo;
        const quotedSticker = ctxInfo?.quotedMessage?.stickerMessage;
        if (quotedSticker) return false; // نترك سرقة حقوق الستيكر لـ sticker.js!

        if (!isRealGroup) {
            await replyText('⚠️', `⚠️ لعبة السرقة شغالة في الجروبات بس! 🕵️‍♂️`);
            return true;
        }

        const target = ctxInfo?.mentionedJid?.[0] || ctxInfo?.participant || '';
        if (!target) {
            await replyText('🕵️‍♂️', `🕵️‍♂️ اعمل منشن أو ريبلاي على الشخص اللي عايز تسرقه!\n📌 مثال: *سرقة @منشن*`);
            return true;
        }
        if (getCleanNumber(target) === getCleanNumber(sender)) {
            await replyText('😂', `😂 بتسرق نفسك ليه بس؟!`);
            return true;
        }

        const { db, eco } = getEcoMeta(sender);
        const now = Date.now();
        const cooldown = 30 * 60 * 1000;
        if (eco.lastSteal && now - eco.lastSteal < cooldown) {
            const left = formatRemaining(cooldown - (now - eco.lastSteal));
            await replyText('🚓', `🚓 *الشرطة مراقباك دلوقتي!*\n🔄 استنى *${left}* قبل ما تحاول تاني.`);
            return true;
        }

        const targetBal = getUserPoints(target);
        if (targetBal < 100) {
            await replyText('😅', `😅 الشخص ده مفلس أصلاً (رصيده أقل من 100 نقطة)، سيبه في حاله!`);
            return true;
        }

        eco.lastSteal = now;
        saveDB(db);

        const sNum = getCleanNumber(sender);
        const tNum = getCleanNumber(target);
        const success = Math.random() < 0.45;

        if (success) {
            const maxSteal = Math.min(350, Math.floor(targetBal * 0.25));
            const stolen = Math.max(40, Math.floor(Math.random() * maxSteal));
            modifyUserPoints(target, -stolen);
            const after = modifyUserPoints(sender, stolen, pushName);
            await replyText(
                '🥷',
                `🥷 *عملية سرقة ناجحة!* 💸🔥\n` +
                `─── 𖤐 ──── 𖤐 ───\n` +
                `👤 @${sNum} نشل *${stolen}* نقطة من @${tNum} وهرب!\n` +
                `🏦 *رصيدك الآن:* ${after.points.toLocaleString('en-US')} نقطة`,
                [sender, target]
            );
        } else {
            const fine = 80 + Math.floor(Math.random() * 90);
            const after = modifyUserPoints(sender, -fine, pushName);
            await replyText(
                '🚓',
                `🚓 *اتقفشت متلبس يا حرامي!* 😂\n` +
                `─── 𖤐 ──── 𖤐 ───\n` +
                `👤 @${sNum} حاول يسرق @${tNum} بس اتقبض عليه!\n` +
                `💸 *الغرامة:* -${fine} نقطة\n` +
                `🏦 *رصيدك المتبقي:* ${after.points.toLocaleString('en-US')} نقطة`,
                [sender, target]
            );
        }
        return true;
    }

    return false;
}
