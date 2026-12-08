const { Redis } = require('@upstash/redis');

const TOKEN = process.env.BOT_TOKEN;
const SECRET = process.env.WEBHOOK_SECRET;

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
});

const COOLDOWN_SEC = 60; // ប្រើបានម្តងក្នុង 1 នាទី ក្នុងមួយក្រុម
const DELETE_AFTER_MS = 3000; // លុបសារ bot ក្រោយ 3 វិនាទី
const BATCH = 50; // Telegram អនុញ្ញាតអតិបរមា 100 mention ក្នុងមួយសារ
const HIDDEN = '\u2063'; // តួអក្សរមើលមិនឃើញ
const TRIGGER = /(^|\s)(@everyone|\/all|\/mention_everyone)(@\w+)?(?=\s|$)/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
}

const key = (chatId) => `members:${chatId}`;

async function addMember(chatId, user) {
  if (!user || user.is_bot) return;
  const name = user.first_name || user.username || 'member';
  await redis.hset(key(chatId), { [user.id]: name });
}

async function removeMember(chatId, userId) {
  await redis.hdel(key(chatId), String(userId));
}

async function handleUpdate(u) {
  // ការពារ update ស្ទួន
  const fresh = await redis.set(`upd:${u.update_id}`, 1, { nx: true, ex: 300 });
  if (!fresh) return;

  // member ចូល/ចេញ (ត្រូវការ bot ជា admin)
  if (u.chat_member) {
    const { chat, new_chat_member } = u.chat_member;
    const status = new_chat_member.status;
    if (['member', 'administrator', 'creator'].includes(status)) {
      await addMember(chat.id, new_chat_member.user);
    } else if (['left', 'kicked'].includes(status)) {
      await removeMember(chat.id, new_chat_member.user.id);
    }
    return;
  }

  const msg = u.message;
  if (!msg || msg.chat.type === 'private') return;
  const chatId = msg.chat.id;

  await addMember(chatId, msg.from);
  for (const m of msg.new_chat_members || []) await addMember(chatId, m);
  if (msg.left_chat_member) await removeMember(chatId, msg.left_chat_member.id);

  const text = msg.text || '';
  if (!TRIGGER.test(text)) return;

  // Cooldown
  const ok = await redis.set(`cooldown:${chatId}`, 1, { nx: true, ex: COOLDOWN_SEC });
  if (!ok) {
    const ttl = await redis.ttl(`cooldown:${chatId}`);
    await tg('sendMessage', {
      chat_id: chatId,
      text: `⏳ សូមរង់ចាំ ${Math.max(ttl, 1)} វិនាទី មុនប្រើម្តងទៀត`,
    });
    return;
  }

  const members = Object.keys((await redis.hgetall(key(chatId))) || {});
  if (!members.length) {
    await tg('sendMessage', { chat_id: chatId, text: 'មិនទាន់មាន member ក្នុងបញ្ជីទេ។' });
    return;
  }

  // Bot ផ្ញើសារ mention លាក់ ហើយលុបវាវិញ (សារអ្នកផ្ញើនៅដដែល)
  const sent = [];
  for (let i = 0; i < members.length; i += BATCH) {
    const hidden = members
      .slice(i, i + BATCH)
      .map((id) => `<a href="tg://user?id=${id}">${HIDDEN}</a>`)
      .join('');
    const r = await tg('sendMessage', {
      chat_id: chatId,
      text: '📢' + hidden,
      parse_mode: 'HTML',
    });
    if (r.ok) sent.push(r.result.message_id);
    if (i + BATCH < members.length) await sleep(1200);
  }

  await sleep(DELETE_AFTER_MS);
  for (const id of sent) {
    await tg('deleteMessage', { chat_id: chatId, message_id: id });
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(200).send('Bot is running');
  if (SECRET && req.headers['x-telegram-bot-api-secret-token'] !== SECRET) {
    return res.status(401).send('unauthorized');
  }
  try {
    await handleUpdate(req.body);
  } catch (e) {
    console.error(e);
  }
  res.status(200).send('ok'); // ឆ្លើយ 200 ជានិច្ច ដើម្បីកុំឱ្យ Telegram ផ្ញើម្តងទៀត
};
