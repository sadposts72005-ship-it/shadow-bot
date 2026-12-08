export default {
    name: 'chats_responses',
    async execute(mek, currentConn, { from, sender, botName, isHajj, normalizedBody, textLower, dynamicState }) {
        
        // الحفاظ على الأمان لو الـ dynamicState مش مبعوتة صح
        const state = dynamicState || {};

        // 🤫 1. نظام التحقيق بعد الشتيمة
        if (state[sender] === 'waiting_for_shatema_clarification') {
            if (['انت', 'اه انت', 'ايوا انت', 'إنت', 'أنت'].includes(normalizedBody)) {
                delete state[sender];
                await currentConn.sendMessage(from, { text: 'مش هرد عليك لأجل أبويا 🤫' }, { quoted: mek });
                return true;
            }
        }

        // 💀 2. رد الموت
        if (normalizedBody === 'بموت' || normalizedBody === 'مت') {
            await currentConn.sendMessage(from, { text: 'روح موت بعيد 🐤😂' }, { quoted: mek });
            return true;
        }

        // 👑 3. رد هوية المطور
        if (normalizedBody === 'ابوك مين' || normalizedBody === 'أبوك مين') {
            await currentConn.sendMessage(from, { text: 'أبويا وصاحب فضل عليا هو الحج شادو بابا الكل 👑❤️' }, { quoted: mek });
            return true;
        }

        // 🤖 4. نداء البوت (معدل ليقبل اسم المناداة والاسم الرسمي ديناميكياً)
        const currentName = (botName || currentConn.botName || 'شادو').toLowerCase().trim();
        const callName = (currentConn.callName || currentConn.subBotConfig?.callName || '').toLowerCase().trim();
        const normCall = callName;
        const normName = currentName;

        const isCallingThisBot = (
            (normalizedBody !== 'بوت' && normalizedBody !== 'يا بوت') &&
            (
                (!currentConn.isSubBot && (normalizedBody === 'شادو' || normalizedBody === 'يا شادو')) ||
                (normName && normName !== 'بوت' && (normalizedBody === normName || normalizedBody === 'يا ' + normName)) ||
                (normCall && normCall !== 'بوت' && (normalizedBody === normCall || normalizedBody === 'يا ' + normCall))
            )
        );

        if (isCallingThisBot) {
            const isFemale = (currentConn.gender === 'female' || currentConn.subBotConfig?.gender === 'female');
            const fananTitle = isFemale ? 'يا فنان/ة اتفضل/ي يا حبيبي/حبيبتي اؤمر/ي❤️' : 'يا فنان اتفضل يا حبيبي اامر❤️';
            await currentConn.sendMessage(from, { text: `تحت امرك ${fananTitle}` }, { quoted: mek });
            return true;
        }

        // ✨ 5. رد الأخوة
        if (normalizedBody === 'اخويا' || normalizedBody === 'أخويا') {
            await currentConn.sendMessage(from, { text: 'قلب وروح اخوك من جوه ❤️💫' }, { quoted: mek });
            return true;
        }

        // 🤬 6. فلتر الشتايم الصريحة بحدود الكلمات (تجنباً للتداخل مع الكلمات العادية، وقليل الأدب يعالَج في handler.js عند استهداف البوت فقط)
        const isBad = (currentConn.personality === 'bad' || currentConn.subBotConfig?.personality === 'bad');
        const explicitCurseBoundary = /(?:^|[\s.,!?،؛:\-_"'()/\\])(?:و|ف|ب)?(?:يا\s+)?(?:كسمك|كسم|كس\s+امك|كس\s+اختك|كسختك|كسامك|كسمكم|كسمكوا|كسمينك|كسمين|كسك|خول|خوله|معرص|معرصه|عرص|عرصه|متناك|متناكه|منيوك|منيوكه|منيكه|منيك|شرموط|شرموطه|شرمطه|قحبه|بضان|مبضون|زاني|زانيه|انيك|انيكك|نيكو|نيك|اركبك|طيزك|طيز|زبك|ابن\s+الكلب|ابن\s+الوسخه|ابن\s+المتناكه|ابن\s+الشرموطه|ابن\s+القحبه|يلعن\s+امك|يلعن\s+ابوك|يلعن\s+ميتينك|يلعن\s+دينك|كول\s+خرا|كل\s+خرا)(?=$|[\s.,!?،؛:\-_"'()/\\])/i;
        if (!isBad && explicitCurseBoundary.test(normalizedBody)) {
            state[sender] = 'waiting_for_shatema_clarification';
            await currentConn.sendMessage(from, { text: 'انا ولا مين؟ 🤨' }, { quoted: mek });
            return true;
        }

        return false;
    }
};

