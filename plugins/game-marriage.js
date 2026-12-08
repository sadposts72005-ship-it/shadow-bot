// plugins/game-marriage.js
import { sendCommandPoll, getConnBotIdKey } from '../core/polls.js';

/**
 * لعبة الزواج الكوميدية في الجروبات 💍😂
 * تختار اثنين عشوائيين من الجروب أو الشخص الممنشن وتعمل زفة وإعلان جواز مضحك جداً
 */
export async function handleMarriageCommand(mek, conn, from, isRealGroup, sender, groupMetadata) {
    if (!isRealGroup) {
        await conn.sendMessage(from, { 
            text: '⚠️ *لعبة الزواج دي بتتلعب جوه الجروبات بس يا نجم!* 💍😂\nضيفني في أي جروب عشان أوفق راسين في الحلال ونفرح بيكم!' 
        }, { quoted: mek });
        return true;
    }

    try {
        const participants = groupMetadata?.participants || [];
        if (!participants || participants.length < 2) {
            await conn.sendMessage(from, { 
                text: '❌ مفيش أعضاء كفاية في الجروب عشان نعمل فرح يا عريس! 😂' 
            }, { quoted: mek });
            return true;
        }

        // استبعاد البوت نفسه من قائمة المرشحين
        const myJid = conn.user?.id ? conn.user.id.split(':')[0] + '@s.whatsapp.net' : '';
        const myLid = conn.user?.lid ? conn.user.lid.split(':')[0] + '@lid' : '';
        const availableParticipants = participants.filter(p => {
            const pId = p.id || '';
            const pLid = p.lid || '';
            return pId !== myJid && pId !== myLid && (!pLid || pLid !== myLid);
        });

        if (availableParticipants.length < 2) {
            await conn.sendMessage(from, { 
                text: '❌ محتاجين على الأقل عضوين في الجروب عشان نعرف نجوزهم لبعض! 👰🤵' 
            }, { quoted: mek });
            return true;
        }

        // فحص هل المستخدم منشن حد معين في الرسالة
        const contextInfo = mek.message?.extendedTextMessage?.contextInfo;
        const mentionedJid = contextInfo?.mentionedJid || [];
        let personA = null;
        let personB = null;

        if (mentionedJid.length >= 2) {
            // منشن اتنين
            personA = mentionedJid[0];
            personB = mentionedJid[1];
        } else if (mentionedJid.length === 1) {
            // منشن شخص واحد ➔ نجوزه للي كتب الأمر أو لعضو عشوائي
            personA = sender;
            personB = mentionedJid[0];
            if (personA === personB) {
                const others = availableParticipants.filter(p => p.id !== sender);
                personB = others.length > 0 ? others[Math.floor(Math.random() * others.length)].id : availableParticipants[0].id;
            }
        } else {
            // اختيار عشوائي تام لاثنين من الجروب
            const shuffled = [...availableParticipants].sort(() => 0.5 - Math.random());
            personA = shuffled[0].id;
            personB = shuffled[1].id;
        }

        if (!personA || !personB || personA === personB) {
            const shuffled = [...availableParticipants].sort(() => 0.5 - Math.random());
            personA = shuffled[0]?.id;
            personB = shuffled[1]?.id;
        }

        if (!personA || !personB || personA === personB) {
            personA = sender;
            personB = availableParticipants.find(p => p.id !== sender)?.id || sender;
        }

        // نسبة التوافق الكوميدية (من 40% إلى 99%)
        const compatibility = Math.floor(Math.random() * 60) + 40;

        // مأذون الجروب وأكلات الفرح وهدايا الفرح الكوميدية
        const foods = [
            'كشري مشكل وطبق بصل مقرمش 🍲',
            'ساندوتشات كبدة وسجق من على العربية 🌭',
            'فول وطعمية سخنة مع باذنجان مخلل 🧆',
            'فرخة مسلوقة ورز بايت من إمبارح 🍗',
            'علبتين تونة وكوبايتين شاي سكر زيادة 🐟☕',
            'بيتزا بايتة من التلاجة وكيلو مخلل 🍕🥒',
            'شاورما وبطاطس بس على حساب المعازيم 🌯'
        ];

        const gifts = [
            'طقم حلل صيني وطفاية سجاير رخام 🫕',
            'غسالة نص أوتوماتيك بتكهرب وكرتونة صابون 🧼',
            'مروحة سقف بتزيق ومضرب ناموس كهربائي 🪭',
            'كيلو سكر وشاي العروسة كفاية عليكم ☕',
            'طقم كاسات مكسور منه كاستين 🥂',
            'ريسيفر صيني بدون قنوات ودش مقفول 📺',
            'كيس شيبسي بالجبنة المتبلة وكانز سبرايت 🍟'
        ];

        const advices = [
            'ربنا يعينك يا بني على ما بلاك، هتشوف أيام عسل بس مقطر نكد! 😂❤️',
            'السر في نجاح الجوازة دي: الراجل يسمع الكلام وميفتحش بقه نهائياً! 🤐🤫',
            'التفاهم مفتاح السعادة.. يعني هي تقول رأيها وأنت توافق فوراً! 👸✨',
            'ألف مبروك لأجدع كابلز، النكد هيبدأ من بكرة الصبح جهز نفسك! 👰🤵🔥',
            'زغروطة يا بنات للعروسين.. والطلاق في المحكمة بعد أسبوع بالكتير! 💃🎊',
            'حبوا بعض في الجروب بس بهدوء عشان الأدمن ميطردكوش أنتوا الاتنين! 💍🚀'
        ];

        const randomFood = foods[Math.floor(Math.random() * foods.length)];
        const randomGift = gifts[Math.floor(Math.random() * gifts.length)];
        const randomAdvice = advices[Math.floor(Math.random() * advices.length)];

        const weddingMsg = 
            `╭━━━━━〔 💍 *إعلان زواج شادو بوت الرسمي* 💍 〕━━━━━╮\n\n` +
            `🔔 *ألف صلاة وسلام عليك يا حبيب الله محمد!* 💃🎊\n` +
            `بارك الله لكما وبارك عليكما وجمع بينكما في هذا الجروب المبارك بالضحك والهزار! 👰🤵✨\n\n` +
            `🤵 *العريس المحترم:* @${personA.split('@')[0]}\n` +
            `👰 *العروسة المصونة:* @${personB.split('@')[0]}\n\n` +
            `📊 *نسبة التوافق في النكد والشر:* [ ${compatibility}% ] ${compatibility > 80 ? '🔥 عشاق للأبد!' : '😂 ربنا يسترها عليكم'}\n` +
            `📜 *المأذون الشرعي:* شادو بوت (حلال المشاكل)\n` +
            `🍽️ *بوفيه الفرح:* ${randomFood}\n` +
            `🎁 *هدية المعازيم:* ${randomGift}\n\n` +
            `💡 *نصيحة المأذون للعروسين:*\n` +
            `"${randomAdvice}"\n\n` +
            `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n` +
            `📢 زغروطة للعروسين وادعولهم بالذرية الصالحة يا رجالة الجروب! 🥳🎉`;

        await conn.sendMessage(from, {
            text: weddingMsg,
            mentions: [personA, personB]
        }, { quoted: mek });

        await sendCommandPoll(conn, from, {
            title: '💍 فرح جديد؟ اختر إجراء:',
            options: [
                { label: '💍 زواج عشوائي جديد', command: 'زواج' },
                { label: '🎮 قائمة الألعاب', command: 'قسم 1' }
            ],
            botIdKey: getConnBotIdKey(conn),
            chatScopeKey: 'game_marriage'
        });

        return true;
    } catch (err) {
        console.error('❌ [Game Marriage Error]:', err?.message || err);
        return false;
    }
}

export default handleMarriageCommand;
