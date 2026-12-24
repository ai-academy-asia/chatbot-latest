require('dotenv').config()

const express = require('express')
const cors = require('cors')
const cron = require('node-cron')
const { randomUUID: uuidv4 } = require('node:crypto')
const { AsyncLocalStorage } = require('node:async_hooks')
const fs = require('node:fs')
const path = require('node:path')
const { classifyIntent, warmIntentClassifier } = require('./intent-classifier')
const { answerWithRag, warmRag } = require('./rag')
const {
  initializeDatabase,
  getOrCreateConversation,
  recordConversationMessage,
  recordThreadMessage,
  claimDueReminderConversations,
  claimWebhookEvent,
  releaseWebhookEvent,
  clearReminderSent,
  getRecentOutgoingTexts,
  setProgramTrack,
  getProgramTrack,
  setConversationPage,
  claimPhoneAsk,
  claimGreetingSent,
  savePhoneLead,
  markPhoneReceived,
  hasPhoneLead,
  DEFAULT_REMINDER_HOURS,
} = require('./database')

const app = express()

app.use(cors({
  origin: ['https://www.ai-academy.asia', 'https://ai-academy.asia'],
}))

// Facebook sends raw JSON — keep this BEFORE express.json() for webhook POST
app.use('/webhook', express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf
  },
}))

app.use(express.json())

const VERIFY_TOKEN = process.env.FB_VERIFY_TOKEN
const FB_PAGE_ACCESS_TOKEN = process.env.FB_PAGE_ACCESS_TOKEN
const FB_PRIVATE_REPLY_TOKEN = process.env.FB_PRIVATE_REPLY_TOKEN
const IG_PAGE_ACCESS_TOKEN = process.env.IG_PAGE_ACCESS_TOKEN
const IG_PAGE_ACCESS_TOKEN_2 = process.env.IG_PAGE_ACCESS_TOKEN_2
const PAGE_ID = process.env.PAGE_ID ? String(process.env.PAGE_ID) : null
const META_API_VERSION = process.env.META_API_VERSION || 'v25.0'

// Facebook pages served by this bot. The default page keeps the original env vars; the second
// page (PAGE_ID_2) is locked to one program track (default: none).
const DEFAULT_PAGE = {
  pageId: PAGE_ID,
  accessToken: FB_PAGE_ACCESS_TOKEN,
  privateReplyToken: FB_PRIVATE_REPLY_TOKEN,
  forcedTrack: null,
}
const PAGES = new Map()
if (PAGE_ID) PAGES.set(PAGE_ID, DEFAULT_PAGE)
if (process.env.PAGE_ID_2) {
  const secondPageId = String(process.env.PAGE_ID_2)
  const secondPageToken = process.env.FB_PAGE_ACCESS_TOKEN_2
  PAGES.set(secondPageId, {
    pageId: secondPageId,
    accessToken: secondPageToken,
    privateReplyToken: process.env.FB_PRIVATE_REPLY_TOKEN_2 || secondPageToken,
    forcedTrack: process.env.PAGE_TRACK_2 || null,
  })
}
// Instagram accounts served by this bot. The first uses IG_PAGE_ACCESS_TOKEN;
// the second (IG_PAGE_ACCESS_TOKEN_2) is locked to one program track like the second Facebook page.
// accountId is discovered from the token at startup (or set via IG_ACCOUNT_ID / IG_ACCOUNT_ID_2).
const DEFAULT_IG = {
  channel: 'instagram',
  pageId: process.env.IG_ACCOUNT_ID ? String(process.env.IG_ACCOUNT_ID) : null,
  accountId: process.env.IG_ACCOUNT_ID ? String(process.env.IG_ACCOUNT_ID) : null,
  accessToken: IG_PAGE_ACCESS_TOKEN,
  privateReplyToken: IG_PAGE_ACCESS_TOKEN || FB_PRIVATE_REPLY_TOKEN,
  forcedTrack: null,
  tokenName: 'IG_PAGE_ACCESS_TOKEN',
}
const IG_ACCOUNTS = [DEFAULT_IG]
if (IG_PAGE_ACCESS_TOKEN_2) {
  const secondAccountId = process.env.IG_ACCOUNT_ID_2 ? String(process.env.IG_ACCOUNT_ID_2) : null
  IG_ACCOUNTS.push({
    channel: 'instagram',
    pageId: secondAccountId,
    accountId: secondAccountId,
    accessToken: IG_PAGE_ACCESS_TOKEN_2,
    privateReplyToken: IG_PAGE_ACCESS_TOKEN_2,
    forcedTrack: process.env.IG_TRACK_2 || process.env.PAGE_TRACK_2 || null,
    tokenName: 'IG_PAGE_ACCESS_TOKEN_2',
  })
}

const pageContext = new AsyncLocalStorage()

function pageConfigFor(pageId) {
  return PAGES.get(String(pageId)) || DEFAULT_PAGE
}

function activeInstagram() {
  const store = pageContext.getStore()
  return store?.channel === 'instagram' ? store : DEFAULT_IG
}

function instagramConfigFor(accountId) {
  if (!accountId) return DEFAULT_IG
  return IG_ACCOUNTS.find(account => account.accountId === String(accountId)) || DEFAULT_IG
}

// Picks the account for a webhook entry; null means the entry belongs to an unknown account.
function instagramAccountForEntry(entryId) {
  const match = IG_ACCOUNTS.find(account => account.accountId === String(entryId))
  if (match) return match
  return IG_ACCOUNTS.some(account => account.accountId) ? null : DEFAULT_IG
}

function activePage() {
  return pageContext.getStore() || DEFAULT_PAGE
}

function pageTokenName(page) {
  return page === DEFAULT_PAGE ? 'FB_PAGE_ACCESS_TOKEN' : 'FB_PAGE_ACCESS_TOKEN_2'
}

const INTENTS_DATA = require('../data/intents.json')
const PRIVATE_REPLY_INTENT_ID = 'surgaltiin_medeelel'
const COMMENT_REPLY_MESSAGE = (
  process.env.COMMENT_REPLY_MESSAGE
  || 'Сайн байна уу! Дэлгэрэнгүй мэдээллийг танд чатаар илгээлээ'
).trim()
const repliedCommentIds = new Set()
const REMINDER_HOURS = Number(process.env.REMINDER_HOURS || DEFAULT_REMINDER_HOURS)
const REMINDER_CRON = process.env.REMINDER_CRON || '*/15 * * * *'
const WEBSITE_URL = process.env.WEBSITE_URL || 'https://ai-academy.asia/mn'
const WELCOME_TEXT_MESSAGE = process.env.WELCOME_TEXT_MESSAGE
  || `Сайн байна уу? Танд юугаар туслах вэ?

Дэлгэрэнгүй мэдээллийг ${WEBSITE_URL}`
const REMINDER_MESSAGE = process.env.REMINDER_MESSAGE
  || `Танд өөр асуух зүйл байна уу?

Дэлгэрэнгүй мэдээллийг ${WEBSITE_URL}`
const DUPLICATE_SIMILARITY = Number(process.env.DUPLICATE_SIMILARITY || 0.88)
const DUPLICATE_LOOKBACK = Number(process.env.DUPLICATE_LOOKBACK || 30)
const recentOutgoingCache = new Map()

// Website chat runs the same handler as Messenger; replies are collected here instead of sent to Meta.
const webReplySink = new AsyncLocalStorage()
const WEB_RATE_LIMIT = Number(process.env.WEB_CHAT_RATE_LIMIT || 20)
const WEB_RATE_WINDOW_MS = 60 * 1000
const webRateHits = new Map()

// Our Instagram/Facebook accounts can end up messaging each other; without these guards
// each bot answers the other's replies forever and burns Gemini credits.
const BLOCKED_SENDER_IDS = new Set(
  String(process.env.BLOCKED_SENDER_IDS || '').split(',').map(id => id.trim()).filter(Boolean),
)
const SENDER_RATE_LIMIT = Number(process.env.SENDER_RATE_LIMIT || 15)
const SENDER_RATE_WINDOW_MS = 5 * 60 * 1000
const senderRateHits = new Map()
const OWN_OUTGOING_LIMIT = 2000
const ownOutgoingTexts = new Set()

function rememberOwnOutgoing(text) {
  const key = normalizeMessageText(text)
  if (!key) return
  ownOutgoingTexts.delete(key)
  ownOutgoingTexts.add(key)
  if (ownOutgoingTexts.size > OWN_OUTGOING_LIMIT) {
    ownOutgoingTexts.delete(ownOutgoingTexts.values().next().value)
  }
}

function isOwnBotText(text) {
  const key = normalizeMessageText(text)
  return Boolean(key) && (
    ownOutgoingTexts.has(key) || key === normalizeMessageText(WELCOME_TEXT_MESSAGE)
  )
}

function senderRateLimited(channel, senderId) {
  const key = `${channel}:${senderId}`
  const now = Date.now()
  const hits = (senderRateHits.get(key) || []).filter(time => now - time < SENDER_RATE_WINDOW_MS)
  hits.push(now)
  senderRateHits.set(key, hits)
  if (senderRateHits.size > 10000) {
    senderRateHits.delete(senderRateHits.keys().next().value)
  }
  return hits.length > SENDER_RATE_LIMIT
}

function logEvent(event, details) {
  process.stdout.write(`${JSON.stringify({
    time: new Date().toISOString(),
    event,
    ...details,
  })}\n`)
}

function outgoingCacheKey(channel, userId) {
  return `${channel}:${userId}`
}

function rememberOutgoingText(channel, userId, text) {
  if (!text) return
  rememberOwnOutgoing(text)
  const key = outgoingCacheKey(channel, userId)
  const list = recentOutgoingCache.get(key) || []
  list.unshift(text)
  if (list.length > DUPLICATE_LOOKBACK) list.length = DUPLICATE_LOOKBACK
  recentOutgoingCache.set(key, list)
}

function normalizeMessageText(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenJaccard(left, right) {
  const leftTokens = left.split(' ').filter(Boolean)
  const rightTokens = right.split(' ').filter(Boolean)
  if (leftTokens.length === 0 || rightTokens.length === 0) return 0

  const leftSet = new Set(leftTokens)
  const rightSet = new Set(rightTokens)
  let intersection = 0
  for (const token of leftSet) {
    if (rightSet.has(token)) intersection += 1
  }
  const union = leftSet.size + rightSet.size - intersection
  return union === 0 ? 0 : intersection / union
}

function messageSimilarity(left, right) {
  const a = normalizeMessageText(left)
  const b = normalizeMessageText(right)
  if (!a || !b) return 0
  if (a === b) return 1

  const shorter = a.length <= b.length ? a : b
  const longer = a.length <= b.length ? b : a
  if (longer.includes(shorter) && shorter.length >= 40) {
    return shorter.length / longer.length
  }

  return tokenJaccard(a, b)
}

async function wasSimilarMessageSent(channel, userId, text) {
  if (!text) return false

  const cached = recentOutgoingCache.get(outgoingCacheKey(channel, userId)) || []
  let stored = []
  try {
    stored = await getRecentOutgoingTexts(channel, userId, { limit: DUPLICATE_LOOKBACK })
  } catch (error) {
    console.error('Recent outgoing lookup failed:', error.message)
  }

  const recent = [...cached, ...stored]
  const threshold = Number.isFinite(DUPLICATE_SIMILARITY) ? DUPLICATE_SIMILARITY : 0.88
  return recent.some(previous => messageSimilarity(previous, text) >= threshold)
}

function normalizeSilentText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

// Meta Business Suite FAQ buttons answer these itself; replying too would double up.
const SILENT_MESSAGES = new Set([
  'Сургалт ямар хуваарьтай, ямар форматаар хичээллэх вэ?',
  'IT эсвэл код бичих урьдчилсан мэдлэг шаардлагатай юу?',
  'Төлбөр шилжүүлэх дансны мэдээлэл?',
  'Төлбөр хэд вэ? Урьдчилгаа төлж болох уу?','Хичээлийн хуваарь',
  'Сургалт хаана, ямар хэлбэрээр хичээллэх вэ?','Насны ангилал?',
  'Хичээл хэзээ эхлэх вэ? Хуваариа хэрхэн сонгох вэ?',
  'Холбогдох дугаар + Байршил',
  '👦 Насны ангилал',
  '📍 Байршил','Байршил',
  '📅 Хичээлийн хуваарь',
  '📅 Хичээлийн хуваарь сонголт',
].map(normalizeSilentText))

// Meta Business Suite quick-reply buttons ("👦 Насны ангилал", "📍 Байршил", ...) arrive
// as plain text with no payload, and Meta already answers them.
const META_BUTTON_LABEL = /^\p{Extended_Pictographic}/u
const META_BUTTON_MAX_LENGTH = 60

function isMetaButtonLabel(text) {
  const normalized = normalizeSilentText(text)
  return normalized.length > 0
    && normalized.length <= META_BUTTON_MAX_LENGTH
    && META_BUTTON_LABEL.test(normalized)
}

const PROGRAM_SCREEN_INTENTS = new Set([
  'surgaltiin_medeelel',
  'result',
  'curriculum',
])

function intentDefaultAnswer(intentId) {
  return INTENTS_DATA.intents.find(intent => intent.id === intentId)?.answers?.default || null
}

const PRIVATE_REPLY_MESSAGE = intentDefaultAnswer('surgaltiin_medeelel')

// Sent exactly once per user, on their first incoming message (including otherwise-ignored
// "silent" messages). See claimPhoneAsk() for the one-time guarantee.
const PHONE_ASK_MESSAGE = 'Та утасны дугаараа үлдээвэл бид тань руу залгаж дэлгэрэнгүй мэдээлэл өгье. 📞'

async function maybeAskForPhone(channel, userId) {
  try {
    if (await claimPhoneAsk(channel, userId)) {
      await sendTextChunks(channel, userId, PHONE_ASK_MESSAGE)
      logEvent('phone_ask_sent', { channel, senderId: userId })
    }
  } catch (error) {
    console.error('Phone ask failed:', error.message)
  }
}

const PHONE_SAVED_MESSAGE = 'Баярлалаа! 📞 Бид тань руу удахгүй залгаж дэлгэрэнгүй мэдээлэл өгөх болно.'

// Extracts a Mongolian phone number from free text, or null. Accepts an optional
// +976 / 976 country code and spaces, dashes or parentheses, and requires an
// 8-digit local number (Mongolian mobiles/landlines). Rejects longer digit runs
// (dates, IDs) to avoid false positives.
const OWN_PHONE_NUMBERS = new Set(['75051055'])

function extractPhoneNumber(text) {
  if (typeof text !== 'string') return null
  // Pull candidate runs that look phone-ish: digits with optional +, spaces, -, ().
  const candidates = text.match(/\+?[\d][\d\s().-]{6,}\d/g)
  if (!candidates) return null
  for (const raw of candidates) {
    let digits = raw.replace(/\D/g, '')
    if (digits.startsWith('976')) digits = digits.slice(3)
    if (OWN_PHONE_NUMBERS.has(digits)) continue
    if (digits.length === 8 && /^[5-9]/.test(digits)) {
      return digits
    }
  }
  return null
}

async function handlePhoneLead(channel, userId, phone) {
  try {
    const programTrack = await currentTrack(channel, userId)
    await savePhoneLead({ channel, userId, phone, programTrack })
    await markPhoneReceived(channel, userId)
    // Burn the one-time "ask for phone" flag so we never ask a user who already gave it.
    await claimPhoneAsk(channel, userId).catch(() => {})
    logEvent('phone_lead_saved', { channel, senderId: userId, phone, programTrack: programTrack || null })
  } catch (error) {
    console.error('Phone lead save failed:', error.message)
  }
}

const MAIN_MENU_OPTIONS = [
  { title: '🚀 AI Engineer', payload: 'PROGRAM_AI_ENGINEER' },
  { title: '👔 AI Leaders', payload: 'PROGRAM_AI_LEADERS' },
  { title: '💻 AI 101 Online', payload: 'PROGRAM_AI101' },
  { title: '🎓 Хүүхдийн AI хөтөлбөр', payload: 'PROGRAM_JUNIOR_AI' },
  { title: '✨ Бусад мэдээлэл', payload: 'MORE_OPTIONS' },
]

const MORE_MENU_OPTIONS = [
  { title: '💳 Төлбөр', payload: 'PAYMENT' },
  { title: '📍 Хаяг байршил', payload: 'LOCATION' },
  { title: '📝 Бүртгүүлэх', payload: 'REGISTER' },
]

const PROGRAM_ACTION_OPTIONS = [
  { title: '💳 Төлбөр', payload: 'PAYMENT' },
  { title: '📝 Бүртгүүлэх', payload: 'REGISTER' },
  { title: '🏠 Үндсэн цэс', payload: 'MAIN_MENU' },
]

const PROGRAM_FAQ_BUTTONS = {
  JUNIOR_AGE: { track: 'junior', intentId: 'age_limit' },
  JUNIOR_SCHEDULE: { track: 'junior', intentId: 'schedule' },
  JUNIOR_LOCATION: { track: 'junior', intentId: 'training_format' },
  JUNIOR_PRICE: { track: 'junior', intentId: 'payment_info' },
  JUNIOR_BANK: { track: 'junior', intentId: 'bank_account' },
  JUNIOR_RESULT: { track: 'junior', intentId: 'result' },
  CM_ABOUT: { track: 'changemakers', intentId: 'ai_changemakers' },
  CM_WHO: { track: 'changemakers', answerKey: 'who' },
  CM_DATES: { track: 'changemakers', answerKey: 'dates' },
  CM_SELECT: { track: 'changemakers', answerKey: 'select' },
  ENG_ABOUT: { track: 'engineer', intentId: 'ai_engineer' },
  ENG_CURRICULUM: { track: 'engineer', intentId: 'curriculum' },
  ENG_SCHEDULE: { track: 'engineer', intentId: 'schedule' },
  ENG_PRICE: { track: 'engineer', intentId: 'payment_info' },
  ENG_BANK: { track: 'engineer', intentId: 'bank_account' },
  ENG_RESULT: { track: 'engineer', intentId: 'result' },
  LDR_ABOUT: { track: 'leaders', intentId: 'corporate_leaders' },
  LDR_CURRICULUM: { track: 'leaders', intentId: 'curriculum' },
  LDR_SCHEDULE: { track: 'leaders', intentId: 'schedule' },
  LDR_PRICE: { track: 'leaders', intentId: 'payment_info' },
  LDR_BANK: { track: 'leaders', intentId: 'bank_account' },
  LDR_RESULT: { track: 'leaders', intentId: 'result' },
  AI101_ABOUT: { track: 'ai101', intentId: 'ai_101_online' },
  AI101_CURRICULUM: { track: 'ai101', intentId: 'curriculum' },
  AI101_SCHEDULE: { track: 'ai101', intentId: 'schedule' },
  AI101_PRICE: { track: 'ai101', intentId: 'payment_info' },
  AI101_BANK: { track: 'ai101', intentId: 'bank_account' },
  AI101_RESULT: { track: 'ai101', intentId: 'result' },
}

const JUNIOR_FAQ_OPTIONS = [
  { title: '👦 Насны ангилал', payload: 'JUNIOR_AGE' },
  { title: '🗓 Хуваарь', payload: 'JUNIOR_SCHEDULE' },
  { title: '📍 Байршил', payload: 'JUNIOR_LOCATION' },
  { title: '💰 Төлбөр', payload: 'JUNIOR_PRICE' },
  { title: '🏛 Дансны мэдээлэл', payload: 'JUNIOR_BANK' },
  { title: '🏆 Үр дүн', payload: 'JUNIOR_RESULT' },
  { title: '📝 Бүртгүүлэх', payload: 'REGISTER' },
  { title: '🏠 Үндсэн цэс', payload: 'MAIN_MENU' },
]

const CHANGEMAKERS_FAQ_OPTIONS = [
  { title: '🌟 Хөтөлбөрийн тухай', payload: 'CM_ABOUT' },
  { title: '👥 Хэн өргөдөл гаргах вэ', payload: 'CM_WHO' },
  { title: '🗓 Огноо', payload: 'CM_DATES' },
  { title: '✅ Шалгаруулалт', payload: 'CM_SELECT' },
  { title: '📝 Анкет бөглөх', payload: 'REGISTER' },
  { title: '🏠 Үндсэн цэс', payload: 'MAIN_MENU' },
]

const ENGINEER_FAQ_OPTIONS = [
  { title: '🚀 Хөтөлбөрийн тухай', payload: 'ENG_ABOUT' },
  { title: '📚 Хичээлийн хөтөлбөр', payload: 'ENG_CURRICULUM' },
  { title: '🗓 Хуваарь', payload: 'ENG_SCHEDULE' },
  { title: '💰 Төлбөр', payload: 'ENG_PRICE' },
  { title: '🏛 Дансны мэдээлэл', payload: 'ENG_BANK' },
  { title: '🏆 Үр дүн', payload: 'ENG_RESULT' },
  { title: '📝 Бүртгүүлэх', payload: 'REGISTER' },
  { title: '🏠 Үндсэн цэс', payload: 'MAIN_MENU' },
]

const LEADERS_FAQ_OPTIONS = [
  { title: '👔 Хөтөлбөрийн тухай', payload: 'LDR_ABOUT' },
  { title: '📚 Юу сурах вэ', payload: 'LDR_CURRICULUM' },
  { title: '🗓 Хуваарь', payload: 'LDR_SCHEDULE' },
  { title: '💰 Төлбөр', payload: 'LDR_PRICE' },
  { title: '🏛 Дансны мэдээлэл', payload: 'LDR_BANK' },
  { title: '🏆 Үр дүн', payload: 'LDR_RESULT' },
  { title: '📝 Бүртгүүлэх', payload: 'REGISTER' },
  { title: '🏠 Үндсэн цэс', payload: 'MAIN_MENU' },
]

const AI101_FAQ_OPTIONS = [
  { title: '💻 Хөтөлбөрийн тухай', payload: 'AI101_ABOUT' },
  { title: '📚 Хичээлийн хөтөлбөр', payload: 'AI101_CURRICULUM' },
  { title: '🗓 Хуваарь', payload: 'AI101_SCHEDULE' },
  { title: '💰 Төлбөр', payload: 'AI101_PRICE' },
  { title: '🏛 Дансны мэдээлэл', payload: 'AI101_BANK' },
  { title: '🏆 Үр дүн', payload: 'AI101_RESULT' },
  { title: '📝 Бүртгүүлэх', payload: 'REGISTER' },
  { title: '🏠 Үндсэн цэс', payload: 'MAIN_MENU' },
]

const CHANGEMAKERS_FAQ_ANSWERS = {
  who: `👥 AI CHANGEMAKERS — ХЭН ӨРГӨДӨЛ ГАРГАХ ВЭ?

Хоёр ангилалтай:

👔 Залуу мэргэжилтэн (25–40 нас)
AI агент болон систем бүтээх, бизнесийн урсгал автоматжуулах, өгөгдөлд суурилсан шийдвэр гаргах, байгууллагадаа AI нэвтрүүлэлтийг манлайлах чадварт суралцана.

🎓 Оюутан залуус (их, дээд сургуульд суралцаж буй)
Хиймэл оюуны програмчлалын суурьтай болж, хэрэглээний AI аппликейшн хөгжүүлэн, ажил олгогчдын шаарддаг техникийн ур чадварыг эзэмшинэ.

🔗 Анкет: https://www.ai-academy.asia/mn/anket`,
  dates: `🗓 AI CHANGEMAKERS — ОГНОО

📝 Бүртгэл (анкет): 2026.10.19 – 10.31
✅ 2-р шатны шалгаруулалт: 2026.10.26 – 11.01
🎓 Хөтөлбөр: 2026.11.07 – 12.26 (7 долоо хоног)

🎁 Тэнцсэн хүмүүст тэтгэлэг олгоно.

🔗 Анкет: https://www.ai-academy.asia/mn/anket
📞 Утас: 7505-1055`,
  select: `✅ AI CHANGEMAKERS — СОНГОН ШАЛГАРУУЛАЛТ

1️⃣ 1-р шат · Анкетийн үнэлгээ (нийт 100 оноо)
60-аас дээш оноотой анкетуудыг эрэмбэлж, залуу мэргэжилтэн / оюутан тус бүрийн эхний 100 хүн 1-р шатанд тэнцэнэ.

2️⃣ 2-р шат (2026.10.26 – 11.01)
20 минутын ур чадвар, логик, асуудал шийдвэрлэх тест. Шаардлагатай тохиолдолд 5–10 минутын богино ярилцлага хийнэ.

Эцсийн шатанд 100 залуу мэргэжилтэн, 100 оюутныг шалгаруулж авна.

🔗 Анкет: https://www.ai-academy.asia/mn/anket`,
}

const PROGRAM_FAQ_MENUS = {
  junior: { title: 'Хүүхдийн AI хөтөлбөр — түгээмэл асуултууд', options: JUNIOR_FAQ_OPTIONS },
  changemakers: { title: 'AI Changemakers 100×100 — мэдээлэл', options: CHANGEMAKERS_FAQ_OPTIONS },
  engineer: { title: 'AI Engineer — түгээмэл асуултууд', options: ENGINEER_FAQ_OPTIONS },
  leaders: { title: 'AI Leaders — түгээмэл асуултууд', options: LEADERS_FAQ_OPTIONS },
  ai101: { title: 'AI 101 Online — түгээмэл асуултууд', options: AI101_FAQ_OPTIONS },
}

const DETAIL_ACTION_OPTIONS = [
  { title: '📝 Бүртгүүлэх', payload: 'REGISTER' },
  { title: '🏠 Үндсэн цэс', payload: 'MAIN_MENU' },
]

const MENU_RESPONSES = {
  PROGRAM_JUNIOR_AI: intentDefaultAnswer('kids_training'),
  PROGRAM_CHANGEMAKERS: intentDefaultAnswer('ai_changemakers'),
  PROGRAM_AI_ENGINEER: intentDefaultAnswer('ai_engineer'),
  PROGRAM_AI_LEADERS: intentDefaultAnswer('corporate_leaders'),
  PROGRAM_AI101: intentDefaultAnswer('ai_101_online'),
  PAYMENT: intentDefaultAnswer('payment_info'),
  LOCATION: `📍 ХАЯГ, БАЙРШИЛ

СБД, 1-р хороо,
Олимпийн гудамж-15,
ITC Tower, 11 давхар

☎️ Утас: 7505-1055`,
  REGISTER: intentDefaultAnswer('register_instruction'),
}

if (!VERIFY_TOKEN) {
  console.error('FB_VERIFY_TOKEN is not set — webhook verification will fail')
}

if (!FB_PRIVATE_REPLY_TOKEN) {
  console.error('FB_PRIVATE_REPLY_TOKEN is not set — comment private replies will fail')
}

if (!PRIVATE_REPLY_MESSAGE) {
  console.error(`Private reply text missing for intent ${PRIVATE_REPLY_INTENT_ID}`)
}

async function validateInstagramConnections() {
  await Promise.all(IG_ACCOUNTS.map(account => validateInstagramConnection(account).catch(error => {
    console.error(`Instagram startup check failed (${account.tokenName}):`, error.message)
  })))
}

const IG_COMMENT_FIELDS = ['comments', 'live_comments']

function instagramTokenCandidates(account) {
  const fallbackNames = account === DEFAULT_IG
    ? ['FB_PRIVATE_REPLY_TOKEN', 'FB_PAGE_ACCESS_TOKEN']
    : ['FB_PAGE_ACCESS_TOKEN_2', 'FB_PRIVATE_REPLY_TOKEN']
  const seen = new Set()
  const candidates = [
    { token: account.accessToken, name: account.tokenName },
    ...fallbackNames.map(name => ({ token: process.env[name], name })),
  ]
  return candidates.filter(candidate => {
    if (!candidate.token || seen.has(candidate.token)) return false
    seen.add(candidate.token)
    return true
  })
}

async function readPageIdentity(token) {
  const response = await fetch(
    `https://graph.facebook.com/${META_API_VERSION}/me`
    + '?fields=id,name,instagram_business_account{id,username}',
    { headers: { Authorization: `Bearer ${token}` } },
  )
  return { ok: response.ok, status: response.status, body: await response.json() }
}

async function ensureInstagramCommentSubscription(account) {
  const response = await fetch(
    `https://graph.facebook.com/${META_API_VERSION}/${account.accountId}/subscribed_apps`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${account.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ subscribed_fields: IG_COMMENT_FIELDS }),
    },
  )
  const body = await response.json()
  if (!response.ok) {
    console.error('Instagram comment subscription failed:', {
      token: account.tokenName,
      accountId: account.accountId,
      code: body.error?.code || null,
      message: body.error?.message || 'Unknown error',
    })
    return
  }
  console.log('Instagram comment webhooks subscribed:', {
    token: account.tokenName,
    accountId: account.accountId,
    fields: IG_COMMENT_FIELDS,
  })
}

async function validateInstagramConnection(account) {
  const candidates = instagramTokenCandidates(account)
  if (candidates.length === 0) {
    console.error(`Instagram startup check failed: ${account.tokenName} is not set`)
    return
  }

  let lastError = null
  for (const candidate of candidates) {
    const identity = await readPageIdentity(candidate.token)
    const instagramAccount = identity.body.instagram_business_account
    if (!identity.ok || !instagramAccount?.id) {
      lastError = {
        token: candidate.name,
        status: identity.status,
        code: identity.body.error?.code || null,
        message: identity.body.error?.message || (identity.ok ? 'No linked Instagram account' : 'Unknown error'),
      }
      continue
    }

    account.accessToken = candidate.token
    account.privateReplyToken = candidate.token
    account.tokenName = candidate.name
    account.accountId = String(instagramAccount.id)
    account.pageId = account.accountId
    await ensureInstagramCommentSubscription(account)

    console.log('Instagram connection ready:', {
      token: account.tokenName,
      forcedTrack: account.forcedTrack,
      pageId: identity.body.id,
      pageName: identity.body.name || null,
      accountId: instagramAccount.id,
      username: instagramAccount.username || null,
    })
    return
  }

  console.error('Instagram token validation failed:', lastError)
}

function getChannelConfig(object) {
  if (object === 'page') {
    const page = activePage()
    return {
      accessToken: page.accessToken,
      apiBase: 'https://graph.facebook.com',
      tokenName: pageTokenName(page),
    }
  }

  if (object === 'instagram') {
    const account = activeInstagram()
    return {
      accessToken: account.accessToken,
      apiBase: 'https://graph.facebook.com',
      tokenName: account.tokenName,
    }
  }

  return null
}

async function sendWebMessage(recipientId, message) {
  const text = message.text || null
  const buttons = (message.quick_replies || []).map(option => ({
    title: option.title,
    payload: option.payload,
  }))
  webReplySink.getStore()?.push({ text, buttons })

  await recordConversationMessage({
    channel: 'web',
    userId: recipientId,
    direction: 'outgoing',
    messageType: buttons.length ? 'quick_replies' : 'text',
    content: text,
    metadata: {},
  })

  return { skipped: false, messageId: null }
}

async function sendMetaMessage(object, recipientId, message, options = {}) {
  if (object === 'web') return sendWebMessage(recipientId, message)

  const channel = getChannelConfig(object)

  if (!channel) return { skipped: true, reason: 'unknown_channel' }
  if (!channel.accessToken) {
    throw new Error(`${channel.tokenName} is not set`)
  }

  if (message.text && !options.allowDuplicate) {
    if (await wasSimilarMessageSent(object, recipientId, message.text)) {
      logEvent('duplicate_reply_skipped', {
        channel: object,
        recipientId,
        answer: message.text.slice(0, 160),
      })
      return { skipped: true, reason: 'duplicate' }
    }
  }

  const body = {
    recipient: { id: recipientId },
    message,
  }

  if (object === 'page' && options.messagingType !== null) {
    body.messaging_type = options.messagingType || 'RESPONSE'
  }

  const response = await fetch(`${channel.apiBase}/${META_API_VERSION}/me/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${channel.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`${object} send failed (${response.status}): ${error}`)
  }

  const result = await response.json()
  const messageType = message.text
    ? 'text'
    : message.attachment?.payload?.template_type || message.attachment?.type || 'unknown'
  const content = message.text
    || message.attachment?.payload?.elements?.[0]?.title
    || (message.attachment?.type ? `[${message.attachment.type}]` : null)

  logEvent('reply_sent', {
    channel: object,
    recipientId,
    type: messageType,
    answer: content,
  })

  if (message.text) {
    rememberOutgoingText(object, recipientId, message.text)
  }

  await recordConversationMessage({
    channel: object,
    userId: recipientId,
    direction: 'outgoing',
    messageType,
    content,
    metadata: { metaMessageId: result.message_id || null },
  })

  return { skipped: false, messageId: result.message_id || null }
}

const AI101_PDF_PATH = path.join(__dirname, '..', 'AI101 Online сургалтын танилцуулга.pdf')
let ai101AttachmentId = null

async function uploadAI101Pdf() {
  const token = FB_PAGE_ACCESS_TOKEN
  if (!token || !fs.existsSync(AI101_PDF_PATH)) return
  try {
    const formData = new FormData()
    formData.append('message', JSON.stringify({
      attachment: { type: 'file', payload: { is_reusable: true } },
    }))
    formData.append('filedata', new Blob([fs.readFileSync(AI101_PDF_PATH)], { type: 'application/pdf' }), 'AI101_Online.pdf')
    const response = await fetch(
      `https://graph.facebook.com/${META_API_VERSION}/me/message_attachments`,
      { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: formData },
    )
    if (!response.ok) {
      console.error('AI101 PDF upload failed:', await response.text())
      return
    }
    const result = await response.json()
    ai101AttachmentId = result.attachment_id
    console.log('AI101 PDF uploaded, attachment_id:', ai101AttachmentId)
  } catch (error) {
    console.error('AI101 PDF upload failed:', error.message)
  }
}

async function sendAI101Pdf(object, recipientId) {
  if (object === 'web' || !ai101AttachmentId) return
  try {
    await sendMetaMessage(object, recipientId, {
      attachment: { type: 'file', payload: { attachment_id: ai101AttachmentId } },
    }, { allowDuplicate: true })
  } catch (error) {
    console.error('AI101 PDF send failed:', error.message)
  }
}

async function sendTextChunks(object, recipientId, text) {
  let sent = 0
  let skipped = 0

  for (const chunk of splitMessage(text)) {
    const result = await sendMetaMessage(object, recipientId, { text: chunk })
    if (result?.skipped) skipped += 1
    else sent += 1
  }

  return { sent, skipped }
}

function getCommentReplyToken(channel) {
  if (channel === 'instagram') {
    return activeInstagram().accessToken || FB_PRIVATE_REPLY_TOKEN
  }
  return activePage().privateReplyToken
}

function commentReplyTokenName(channel) {
  if (channel === 'instagram') {
    const account = activeInstagram()
    return account.accessToken ? account.tokenName : 'FB_PRIVATE_REPLY_TOKEN'
  }
  return activePage() === DEFAULT_PAGE ? 'FB_PRIVATE_REPLY_TOKEN' : 'FB_PRIVATE_REPLY_TOKEN_2'
}

const JUNIOR_POST_RE = /junior|жуниор|жүниор|хүүхд|хүүхэд|huuhd|hvvhd|huuhed|hvvhed/i
const postJuniorCache = new Map()

async function isJuniorPost(channel, postId) {
  if (!postId) return null
  const cacheKey = `${channel}:${postId}`
  if (postJuniorCache.has(cacheKey)) return postJuniorCache.get(cacheKey)

  const accessToken = getCommentReplyToken(channel)
  if (!accessToken) return null

  const field = channel === 'instagram' ? 'caption' : 'message'
  try {
    const response = await fetch(
      `https://graph.facebook.com/${META_API_VERSION}/${encodeURIComponent(postId)}?fields=${field}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    )
    if (!response.ok) return null
    const data = await response.json()
    const isJunior = JUNIOR_POST_RE.test(String(data[field] || ''))
    postJuniorCache.set(cacheKey, isJunior)
    if (postJuniorCache.size > 1000) {
      postJuniorCache.delete(postJuniorCache.keys().next().value)
    }
    return isJunior
  } catch (error) {
    console.error(`${channel} post lookup failed:`, error.message)
    return null
  }
}

const AI101_TEXT_RE = /\bai\s*101|ai101/i
const ADULT_TEXT_RE = /насанд\s*хүрэгч/i
const CHANGEMAKERS_TEXT_RE = /changemaker|чейжмэйкер|чейнжмэйкер|100\s*[x×]\s*100|тэтгэлэгт\s*хөтөлбөр/i
const JUNIOR_TEXT_RE = /junior|жуниор|жүниор|хүүхд|хүүхэд|huuhd|hvvhd|huuhed|hvvhed/i
const ENGINEER_TEXT_RE = /\bai\s*engineer|аи\s*инженер|ai\s*инженер/i
const LEADERS_TEXT_RE = /\bai\s*leaders?|corp(?:orate)?\s*leaders?|аи\s*лидер|корпоратив/i
const WEBSITE_ASK_RE = /вэб\s*сайт|веб\s*сайт|website|web\s*site|вэб\s*хаяг|veb\s*sait|web\s*hayg|сайт(?:аа|ын|ыг|ад)?(?:\s|$)|сайтын\s*хаяг/i
const WEBSITE_REPLY = `Манай вэбсайт: ${WEBSITE_URL}
Дэлгэрэнгүй мэдээлэл авахыг хүсвэл 7505-1055 дугаарт холбогдоорой.`
const JOBS_URL = 'https://ai-academy.asia/mn/work-with-us/jobs'
const JOBS_ASK_RE = /ажлын\s*байр|ажил\s*хай|ажилд\s*ор|ажилд\s*ав|ажилтан\s*ав|нээлттэй\s*ажил|ajliin\s*bai|ajild\s*or|ajild\s*av|open\s*role|hiring|ваканси|vacanc|\bjobs?\b|work\s*with\s*us/i
const JOBS_REPLY = `Нээлттэй ажлын байр:\n${JOBS_URL}`

function normalizeTrack(track) {
  return track
}

function trackFromText(text) {
  const matches = [
    CHANGEMAKERS_TEXT_RE.test(text) && 'changemakers',
    ENGINEER_TEXT_RE.test(text) && 'engineer',
    LEADERS_TEXT_RE.test(text) && 'leaders',
    AI101_TEXT_RE.test(text) && 'ai101',
    JUNIOR_TEXT_RE.test(text) && 'junior',
    ADULT_TEXT_RE.test(text) && 'adult',
  ].filter(Boolean)
  return matches.length === 1 ? matches[0] : null
}

// track === null clears a stale track (e.g. a new ad click we could not classify).
async function rememberTrack(channel, userId, track) {
  if (!userId || track === undefined) return
  if (activePage().forcedTrack) return // page is locked to one program
  try {
    await setProgramTrack(channel, userId, normalizeTrack(track))
    logEvent('program_track_set', { channel, userId, track })
  } catch (error) {
    console.error('Program track save failed:', error.message)
  }
}

async function currentTrack(channel, userId) {
  const forcedTrack = normalizeTrack(activePage().forcedTrack)
  if (forcedTrack) return forcedTrack
  try {
    return normalizeTrack(await getProgramTrack(channel, userId))
  } catch (error) {
    console.error('Program track lookup failed:', error.message)
    return null
  }
}

async function trackFromReferral(channel, referral) {
  if (!referral) return null
  const context = referral.ads_context_data || {}
  const label = [context.ad_title, referral.ref].filter(Boolean).join(' ')
  return trackFromText(label)
}

async function sendPrivateReply(channel, commentId, text, intent = PRIVATE_REPLY_INTENT_ID) {
  const accessToken = getCommentReplyToken(channel)
  if (!accessToken) {
    throw new Error(`${commentReplyTokenName(channel)} is not set`)
  }
  if (!text) {
    throw new Error(`Private reply message missing for intent ${intent}`)
  }

  const response = await fetch(
    `https://graph.facebook.com/${META_API_VERSION}/me/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipient: { comment_id: commentId },
        message: { text },
      }),
    },
  )

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`${channel} private reply failed (${response.status}): ${error}`)
  }

  const result = await response.json()
  logEvent('private_reply_sent', {
    channel,
    commentId,
    intent,
    metaMessageId: result.message_id || null,
  })
  return result
}

async function sendPublicCommentReply(channel, commentId, text) {
  const accessToken = getCommentReplyToken(channel)
  if (!accessToken) {
    throw new Error(`${commentReplyTokenName(channel)} is not set`)
  }
  if (!text) return

  const edge = channel === 'instagram' ? 'replies' : 'comments'
  const response = await fetch(
    `https://graph.facebook.com/${META_API_VERSION}/${encodeURIComponent(commentId)}/${edge}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: text }),
    },
  )

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`${channel} comment reply failed (${response.status}): ${error}`)
  }

  const result = await response.json()
  logEvent('comment_reply_sent', {
    channel,
    commentId,
    replyId: result.id || null,
  })
  return result
}

function isOwnComment(channel, fromId, accountId) {
  if (!fromId) return false
  if (channel === 'page') return PAGES.has(fromId)
  const ownId = accountId || activeInstagram().accountId
  return Boolean(ownId && fromId === String(ownId))
}

async function processComment({
  channel,
  commentId,
  fromId,
  postId,
  text,
  accountId = null,
  canPublicReply = true,
}) {
  if (!commentId) return
  if (isOwnComment(channel, fromId, accountId)) return
  if (repliedCommentIds.has(commentId)) return
  try {
    if (!await claimWebhookEvent(channel, `comment:${commentId}`)) return
  } catch (error) {
    console.error('Comment claim failed:', error.message)
  }

  logEvent('comment_received', {
    channel,
    commentId,
    postId,
    fromId,
    text,
  })

  repliedCommentIds.add(commentId)
  if (repliedCommentIds.size > 5000) {
    const oldest = repliedCommentIds.values().next().value
    repliedCommentIds.delete(oldest)
  }

  // One private reply per comment. Junior posts get the Junior program;
  // every other comment gets general program info. Phone ask follows the first time.
  const forcedTrack = normalizeTrack(activePage().forcedTrack)
  const juniorPost = forcedTrack
    ? forcedTrack === 'junior'
    : JUNIOR_TEXT_RE.test(text || '') || (await isJuniorPost(channel, postId)) === true
  const replyBody = juniorPost
    ? (MENU_RESPONSES.PROGRAM_JUNIOR_AI || PRIVATE_REPLY_MESSAGE)
    : PRIVATE_REPLY_MESSAGE
  let privateText = replyBody
  if (fromId) {
    try {
      if (await claimPhoneAsk(channel, fromId)) {
        privateText = `${replyBody}\n\n${PHONE_ASK_MESSAGE}`
        logEvent('phone_ask_sent', { channel, senderId: fromId, via: 'comment' })
      }
    } catch (error) {
      console.error('Phone ask failed:', error.message)
    }
  }

  let privateReplyResult = null
  try {
    privateReplyResult = await sendPrivateReply(channel, commentId, privateText)
  } catch (error) {
    console.error('Private reply failed:', error.message)
  }

  const recipientId = privateReplyResult?.recipient_id
  if (privateReplyResult) {
    await rememberTrack(channel, recipientId, juniorPost ? 'junior' : null)
  }

  let publicReplyFailed = false
  if (canPublicReply) {
    try {
      await sendPublicCommentReply(channel, commentId, COMMENT_REPLY_MESSAGE)
    } catch (error) {
      publicReplyFailed = true
      console.error('Public comment reply failed:', error.message)
    }
  }

  // A failed attempt must not stay claimed, or Meta's retry is ignored forever.
  if (!privateReplyResult && (!canPublicReply || publicReplyFailed)) {
    repliedCommentIds.delete(commentId)
    await releaseWebhookEvent(channel, `comment:${commentId}`).catch(error => {
      console.error('Comment claim release failed:', error.message)
    })
  }
}

async function handleCommentChange(object, change, entry) {
  const value = change.value || {}

  if (object === 'page') {
    if (change.field !== 'feed') return
    if (value.item !== 'comment' || value.verb !== 'add') return

    await processComment({
      channel: 'page',
      commentId: value.comment_id,
      fromId: value.from?.id ? String(value.from.id) : null,
      postId: value.post_id || null,
      text: value.message || null,
    })
    return
  }

  if (object !== 'instagram') return
  if (change.field !== 'comments' && change.field !== 'live_comments') return

  await processComment({
    channel: 'instagram',
    commentId: value.id || value.comment_id,
    fromId: value.from?.id ? String(value.from.id) : null,
    postId: value.media?.id || value.post_id || null,
    text: value.text || value.message || null,
    accountId: entry?.id ? String(entry.id) : activeInstagram().accountId,
    canPublicReply: change.field !== 'live_comments',
  })
}

function splitMessage(text, maxLength = 900) {
  const chunks = []
  let remaining = text.trim()

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf('\n', maxLength)
    if (splitAt < maxLength / 2) splitAt = remaining.lastIndexOf(' ', maxLength)
    if (splitAt < 1) splitAt = maxLength

    chunks.push(remaining.slice(0, splitAt).trim())
    remaining = remaining.slice(splitAt).trim()
  }

  if (remaining) chunks.push(remaining)
  return chunks
}

// Facebook and Instagram are text-only; only the website chat shows buttons.
async function sendMenuCard(object, recipientId, title, subtitle, options) {
  if (object !== 'web') return

  const text = [title, subtitle].filter(Boolean).join('\n')
  await sendMetaMessage(object, recipientId, {
    text,
    quick_replies: options.map(option => ({
      content_type: 'text',
      title: option.title,
      payload: option.payload,
    })),
  }, { allowDuplicate: true })
}

async function sendWelcomeMenu(object, recipientId) {
  if (object !== 'web') {
    // A saved number already got the thank-you. Do not follow it with the greeting.
    if (await hasPhoneLead(object, recipientId).catch(() => false)) return

    // Send the full greeting only once per user; afterwards use the shorter follow-up
    // ("өөр асуух зүйл байна уу?") so the greeting text is not repeated.
    const firstGreeting = await claimGreetingSent(object, recipientId).catch(() => true)
    const text = firstGreeting ? WELCOME_TEXT_MESSAGE : REMINDER_MESSAGE
    await sendMetaMessage(object, recipientId, { text }, { allowDuplicate: true })
    // After the greeting, ask once for the phone number (greeting first, then phone).
    await maybeAskForPhone(object, recipientId)
    return
  }

  const forcedTrack = normalizeTrack(activePage().forcedTrack)
  if (forcedTrack && PROGRAM_FAQ_MENUS[forcedTrack]) {
    await sendProgramFaqMenu(object, recipientId, forcedTrack)
    await maybeAskForPhone(object, recipientId)
    return
  }

  await sendMenuCard(
    object,
    recipientId,
    'Та ямар мэдээлэл авахыг хүсэж байна вэ?',
    undefined,
    MAIN_MENU_OPTIONS,
  )
  await maybeAskForPhone(object, recipientId)
}

async function sendMoreMenu(object, recipientId) {
  await sendMenuCard(
    object,
    recipientId,
    'Нэмэлт мэдээлэл',
    'Доорх сонголтоос сонгоно уу.',
    MORE_MENU_OPTIONS,
  )
}

async function sendProgramActions(object, recipientId) {
  await sendMenuCard(
    object,
    recipientId,
    'Та үргэлжлүүлэн юу мэдэхийг хүсэж байна вэ?',
    undefined,
    PROGRAM_ACTION_OPTIONS,
  )
}

async function sendProgramFaqMenu(object, recipientId, track) {
  const menu = PROGRAM_FAQ_MENUS[track]
  // A locked page has no main menu to go back to.
  const options = activePage().forcedTrack
    ? menu.options.filter(option => option.payload !== 'MAIN_MENU')
    : menu.options
  await sendMenuCard(
    object,
    recipientId,
    menu.title,
    'Доорх сонголтоос сонгоно уу.',
    options,
  )
}

async function sendDetailActions(object, recipientId) {
  await sendMenuCard(
    object,
    recipientId,
    'Бүртгүүлэх эсвэл үндсэн цэс рүү буцна уу.',
    undefined,
    DETAIL_ACTION_OPTIONS,
  )
}

async function sendIntentAnswer(object, recipientId, prediction) {
  if (prediction.intentId === 'greeting') {
    await sendWelcomeMenu(object, recipientId)
    return
  }

  if (PROGRAM_INTENT_TRACKS[prediction.intentId]) {
    const track = PROGRAM_INTENT_TRACKS[prediction.intentId]
    await rememberTrack(object, recipientId, track)
    await sendTextChunks(object, recipientId, prediction.answer)
    if (track === 'ai101') await sendAI101Pdf(object, recipientId)
    if (object === 'web' && PROGRAM_FAQ_MENUS[track]) {
      await sendProgramFaqMenu(object, recipientId, track)
    }
    return
  }

  const track = await currentTrack(object, recipientId)
  const mainScreen = PROGRAM_MAIN_SCREENS[track]

  if (prediction.intentId === PRIVATE_REPLY_INTENT_ID) {
    if (mainScreen) {
      await sendTextChunks(object, recipientId, MENU_RESPONSES[mainScreen])
      await sendProgramFaqMenu(object, recipientId, track)
    } else {
      await sendTextChunks(object, recipientId, prediction.answer)
      await sendWelcomeMenu(object, recipientId)
    }
    return
  }

  if (mainScreen && prediction.answers?.[track]) {
    await sendTextChunks(object, recipientId, prediction.answers[track])
    return
  }

  if (mainScreen && PROGRAM_SCREEN_INTENTS.has(prediction.intentId)) {
    await sendTextChunks(object, recipientId, MENU_RESPONSES[mainScreen])
    return
  }

  const answer = (track && prediction.answers?.[track])
    || prediction.answer

  await sendTextChunks(object, recipientId, answer)
}

function intentAnswer(intentId, track) {
  const answers = INTENTS_DATA.intents.find(intent => intent.id === intentId)?.answers || {}
  return (track && answers[track]) || null
}

const TRACK_MENU_INTENTS = {
  PAYMENT: 'payment_info',
  REGISTER: 'register_instruction',
}

const PROGRAM_TRACKS = {
  PROGRAM_JUNIOR_AI: 'junior',
  PROGRAM_CHANGEMAKERS: 'changemakers',
  PROGRAM_AI_ENGINEER: 'engineer',
  PROGRAM_AI_LEADERS: 'leaders',
  PROGRAM_AI101: 'ai101',
}

// Intents with no per-program answer that are safe on any page (no other program mentioned).
const TRACK_NEUTRAL_INTENTS = new Set(['greeting', 'phone_number', 'surgaltiin_medeelel'])

function intentAllowedForTrack(intentId, track) {
  return TRACK_NEUTRAL_INTENTS.has(intentId) || Boolean(intentAnswer(intentId, track))
}

const PROGRAM_INTENT_TRACKS = {
  kids_training: 'junior',
  ai_changemakers: 'changemakers',
  ai_engineer: 'engineer',
  corporate_leaders: 'leaders',
  ai_101_online: 'ai101',
}

const PROGRAM_MAIN_SCREENS = {
  junior: 'PROGRAM_JUNIOR_AI',
  changemakers: 'PROGRAM_CHANGEMAKERS',
  engineer: 'PROGRAM_AI_ENGINEER',
  leaders: 'PROGRAM_AI_LEADERS',
  ai101: 'PROGRAM_AI101',
}

async function handleMessagingEvent(object, event) {
  if (!event.sender) {
    return
  }

  const message = event.message || event.message_edit
  const eventType = event.message_edit
    ? 'message_edit'
    : message
      ? message.is_echo
      ? 'echo'
      : message.is_deleted
        ? 'message_deleted'
        : 'message'
    : event.postback
      ? 'postback'
      : event.read
        ? 'read'
        : event.delivery
          ? 'delivery'
          : event.reaction
            ? 'reaction'
            : 'unknown'

  if (message?.is_echo) {
    return
  }

  const referral = event.referral || message?.referral || event.postback?.referral
  if (referral) {
    const track = await trackFromReferral(object, referral)
    logEvent('referral_received', {
      channel: object,
      senderId: event.sender.id,
      source: referral.source || null,
      adId: referral.ad_id || null,
      adTitle: referral.ads_context_data?.ad_title || null,
      postId: referral.ads_context_data?.post_id || null,
      ref: referral.ref || null,
      track,
    })
    await rememberTrack(object, event.sender.id, track)
  }

  if (!message && !event.postback) {
    return
  }

  if (message?.is_deleted) {
    return
  }

  if (event.message_edit) {
    return
  }

  const senderId = event.sender.id
  if (object !== 'web') {
    if (BLOCKED_SENDER_IDS.has(String(senderId))) return
    if (message?.text && isOwnBotText(message.text)) {
      logEvent('bot_loop_skipped', { channel: object, senderId })
      return
    }
    if (senderRateLimited(object, senderId)) {
      logEvent('sender_rate_limited', { channel: object, senderId })
      return
    }
  }

  let payload = message?.quick_reply?.payload || event.postback?.payload
  const forcedTrack = normalizeTrack(activePage().forcedTrack)
  const eventKey = message?.mid
    || event.postback?.mid
    || (payload && event.timestamp ? `postback:${senderId}:${event.timestamp}:${payload}` : null)

  if (eventKey) {
    try {
      if (!await claimWebhookEvent(object, eventKey)) {
        logEvent('duplicate_webhook_skipped', { channel: object, senderId, eventKey })
        return
      }
    } catch (error) {
      console.error('Webhook claim failed:', error.message)
    }
  }

  logEvent('incoming_message', {
    channel: object,
    senderId,
    type: eventType,
    text: message?.text || null,
    payload: payload || null,
  })

  const incomingType = message?.text
    ? 'text'
    : event.postback
      ? 'postback'
      : message?.attachments?.[0]?.type || eventType
  const incomingContent = message?.text || payload || `[${incomingType}]`

  await recordConversationMessage({
    channel: object,
    userId: senderId,
    direction: 'incoming',
    messageType: incomingType,
    content: incomingContent,
    metadata: {
      metaMessageId: message?.mid || null,
      timestamp: event.timestamp || null,
      editCount: event.message_edit?.num_edit ?? null,
      attachmentTypes: message?.attachments?.map(attachment => attachment.type) || [],
    },
  })

  const savePageId = object === 'page' && activePage() !== DEFAULT_PAGE
    ? activePage().pageId
    : object === 'instagram' && activePage() !== DEFAULT_IG
      ? activePage().accountId
      : null
  if (savePageId) {
    setConversationPage(object, senderId, savePageId).catch(error => {
      console.error('Conversation page save failed:', error.message)
    })
  }

  // Silent handling only applies to Facebook; Instagram and web always get a reply.
  // These messages are otherwise ignored, but we still send the one-time phone ask
  // (standalone — no greeting precedes it here).
  if (object === 'page' && SILENT_MESSAGES.has(normalizeSilentText(message?.text))) {
    await maybeAskForPhone(object, senderId)
    return
  }

  if (object === 'page' && !payload && isMetaButtonLabel(message?.text)) {
    logEvent('meta_button_skipped', { channel: object, senderId, text: message.text })
    await maybeAskForPhone(object, senderId)
    return
  }

  // A page locked to one program never shows the other programs' menus or answers.
  if (forcedTrack && payload) {
    const faqTrack = PROGRAM_FAQ_BUTTONS[payload]?.track
    const programTrack = PROGRAM_TRACKS[payload]
    if (payload === 'MORE_OPTIONS' || (faqTrack && faqTrack !== forcedTrack)) {
      payload = 'MAIN_MENU'
    } else if (programTrack && programTrack !== forcedTrack) {
      payload = PROGRAM_MAIN_SCREENS[forcedTrack] || 'MAIN_MENU'
    }
  }

  if (payload === 'MAIN_MENU' || payload === 'WELCOME_MESSAGE') {
    await sendWelcomeMenu(object, senderId)
    return
  }

  if (payload === 'MORE_OPTIONS') {
    await sendMoreMenu(object, senderId)
    return
  }

  if (payload && PROGRAM_FAQ_BUTTONS[payload]) {
    const { track, intentId, answerKey } = PROGRAM_FAQ_BUTTONS[payload]
    await rememberTrack(object, senderId, track)
    const answer = (answerKey && CHANGEMAKERS_FAQ_ANSWERS[answerKey])
      || intentAnswer(intentId, track)
      || intentDefaultAnswer(intentId)
    await sendTextChunks(object, senderId, answer)
    return
  }

  if (payload && MENU_RESPONSES[payload]) {
    if (PROGRAM_TRACKS[payload]) {
      await rememberTrack(object, senderId, PROGRAM_TRACKS[payload])
    }
    const trackAnswer = TRACK_MENU_INTENTS[payload]
      ? intentAnswer(TRACK_MENU_INTENTS[payload], await currentTrack(object, senderId))
      : null
    await sendTextChunks(object, senderId, trackAnswer || MENU_RESPONSES[payload])
    if (payload === 'PROGRAM_AI101') await sendAI101Pdf(object, senderId)

    if (PROGRAM_FAQ_MENUS[PROGRAM_TRACKS[payload]]) {
      await sendProgramFaqMenu(object, senderId, PROGRAM_TRACKS[payload])
    } else if (PROGRAM_TRACKS[payload]) {
      await sendProgramActions(object, senderId)
    } else if (payload === 'PAYMENT' || payload === 'LOCATION') {
      await sendDetailActions(object, senderId)
    }
    return
  }

  // Button taps are answered from the menus above; never send them to the AI.
  if (payload) {
    logEvent('unknown_payload', { channel: object, senderId, payload })
    if (object === 'web') await sendWelcomeMenu(object, senderId)
    return
  }

  if (message?.text) {
    // If the user left a phone number, save it as a lead, thank them, and stop
    // (a bare number is not a question to answer with intent/RAG).
    const phone = extractPhoneNumber(message.text)
    if (phone) {
      await handlePhoneLead(object, senderId, phone)
      await sendTextChunks(object, senderId, PHONE_SAVED_MESSAGE)
      return
    }

    if (WEBSITE_ASK_RE.test(message.text)) {
      logEvent('website_reply', { channel: object, senderId })
      await sendTextChunks(object, senderId, WEBSITE_REPLY)
      await maybeAskForPhone(object, senderId)
      return
    }

    if (JOBS_ASK_RE.test(message.text)) {
      logEvent('jobs_reply', { channel: object, senderId })
      await sendTextChunks(object, senderId, JOBS_REPLY)
      await maybeAskForPhone(object, senderId)
      return
    }

    const textTrack = trackFromText(message.text)
    if (textTrack) await rememberTrack(object, senderId, textTrack)

    let prediction = null

    try {
      prediction = await classifyIntent(message.text)
    } catch (error) {
      console.error('Intent classification failed:', error.message)
    }

    if (forcedTrack && prediction && !prediction.multiIntent
      && !intentAllowedForTrack(prediction.intentId, forcedTrack)) {
      logEvent('intent_out_of_scope', {
        channel: object,
        senderId,
        intent: prediction.intentId,
        track: forcedTrack,
      })
      prediction = null
    }

    if (prediction?.multiIntent) {
      logEvent('multi_intent_to_rag', {
        channel: object,
        senderId,
        intents: prediction.intents,
      })
    } else if (prediction) {
      logEvent('intent_detected', {
        channel: object,
        senderId,
        intent: prediction.intentId,
      })
      await sendIntentAnswer(object, senderId, prediction)
      // After the first reply, ask once for the phone number (one-time per user).
      await maybeAskForPhone(object, senderId)
      return
    }

    try {
      const rag = await answerWithRag(message.text, {
        topK: prediction?.multiIntent ? 6 : undefined,
        track: await currentTrack(object, senderId),
      })
      if (rag?.answer) {
        logEvent('rag_answer', {
          channel: object,
          senderId,
          hits: rag.hits,
        })
        await sendTextChunks(object, senderId, rag.answer)
        // After the first reply, ask once for the phone number (one-time per user).
        await maybeAskForPhone(object, senderId)
        return
      }
    } catch (error) {
      console.error('RAG answer failed:', error.message)
    }
  }

  if (message || event.postback) {
    await sendWelcomeMenu(object, senderId)
  }
}

// ── Health ──────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ ok: true })
})

// ── Facebook Webhook VERIFY (Meta "Verify and save") ─
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode']
  const token = req.query['hub.verify_token']
  const challenge = req.query['hub.challenge']

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(String(challenge))
  }

  return res.sendStatus(403)
})

// ── Facebook and Instagram webhook events ───────────
app.post('/webhook', async (req, res) => {
  const body = req.body

  // Meta requires 200 quickly — always respond first
  res.sendStatus(200)

  const entries = Array.isArray(body.entry) ? body.entry : []
  if (!['page', 'instagram'].includes(body.object)) {
    return
  }

  for (const entry of entries) {
    const page = body.object === 'page'
      ? pageConfigFor(entry.id)
      : instagramAccountForEntry(entry.id)

    if (!page) {
      console.error('Instagram webhook ignored: unrecognized account', entry.id)
      continue
    }

    const messaging = entry.messaging || []
    // Mark numbers before handling, so a greeting in the same batch is not sent
    // after (or beside) the phone thank-you. Instagram often delivers both at once.
    for (const event of messaging) {
      const phone = extractPhoneNumber(event.message?.text || event.message_edit?.text)
      if (phone && event.sender?.id && !event.message?.is_echo) {
        await markPhoneReceived(body.object, event.sender.id).catch(() => {})
      }
    }

    for (const event of messaging) {
      await pageContext.run(page, () => handleMessagingEvent(body.object, event)).catch(error => {
        console.error('Webhook event handling failed:', error.message)
      })
    }

    for (const change of entry.changes || []) {
      await pageContext.run(page, () => handleCommentChange(body.object, change, entry)).catch(error => {
        console.error('Comment webhook handling failed:', error.message)
      })
    }
  }
})

// ── Website chat API ────────────────────────────────
// Pass a stable userId to reuse one conversation per user.
// If omitted, a new anonymous userId is created (new conversation).
app.post('/api/chat/create', async (req, res) => {
  try {
    const userId = typeof req.body.userId === 'string' && req.body.userId.trim()
      ? req.body.userId.trim()
      : uuidv4()
    const conversationId = await getOrCreateConversation('web', userId)
    res.json({
      success: true,
      threadId: conversationId || uuidv4(),
      userId,
    })
  } catch (error) {
    console.error('Conversation creation failed:', error.message)
    res.status(500).json({ success: false, error: 'Could not create conversation' })
  }
})

app.post('/api/chat/message', async (req, res) => {
  const { threadId, message } = req.body

  if (!threadId || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({
      success: false,
      error: 'threadId and message are required',
    })
  }

  try {
    await recordThreadMessage({
      conversationId: threadId,
      direction: 'incoming',
      content: message.trim(),
    })

    const response = {
      messageId: uuidv4(),
      content: `Та "${message.trim()}" гэж бичлээ.`,
    }

    await recordThreadMessage({
      conversationId: threadId,
      direction: 'outgoing',
      content: response.content,
      metadata: { messageId: response.messageId },
    })

    res.json({ success: true, response })
  } catch (error) {
    if (error.code === 'CONVERSATION_NOT_FOUND') {
      return res.status(404).json({
        success: false,
        error: 'Conversation not found or expired',
      })
    }
    console.error('Conversation message storage failed:', error.message)
    res.status(500).json({ success: false, error: 'Could not save message' })
  }
})

// The website proxies visitors through one server, so it passes the visitor IP in X-Chat-Client-IP.
function webRateLimited(req) {
  const ip = String(
    req.headers['x-chat-client-ip'] || req.headers['x-real-ip'] || req.ip || 'unknown',
  )
  const now = Date.now()
  const hits = (webRateHits.get(ip) || []).filter(time => now - time < WEB_RATE_WINDOW_MS)
  hits.push(now)
  webRateHits.set(ip, hits)
  if (webRateHits.size > 10000) {
    webRateHits.delete(webRateHits.keys().next().value)
  }
  return hits.length > WEB_RATE_LIMIT
}

// Website live chat: same bot as Messenger. Send `text` for typed messages or
// `payload` for a button tap; the reply is a list of { text, buttons } bubbles.
app.post('/api/web/message', async (req, res) => {
  const userId = typeof req.body.userId === 'string' ? req.body.userId.trim().slice(0, 100) : ''
  const text = typeof req.body.text === 'string' ? req.body.text.trim().slice(0, 1000) : ''
  const payload = typeof req.body.payload === 'string' ? req.body.payload.trim().slice(0, 64) : ''

  if (!userId || (!text && !payload)) {
    return res.status(400).json({ success: false, error: 'userId and text or payload are required' })
  }
  if (webRateLimited(req)) {
    return res.status(429).json({ success: false, error: 'rate_limit' })
  }

  const event = {
    sender: { id: userId },
    timestamp: Date.now(),
    ...(payload
      ? { postback: { payload, mid: `web:${uuidv4()}` } }
      : { message: { mid: `web:${uuidv4()}`, text } }),
  }

  const messages = []
  try {
    await webReplySink.run(messages, () => handleMessagingEvent('web', event))
    res.json({ success: true, messages })
  } catch (error) {
    console.error('Web chat handling failed:', error.message)
    res.status(500).json({ success: false, error: 'internal' })
  }
})

const port = process.env.PORT || 8010

async function processDueReminders() {
  const due = await claimDueReminderConversations({
    reminderHours: REMINDER_HOURS,
  })

  if (due.length === 0) return

  logEvent('reminder_batch', { count: due.length, reminderHours: REMINDER_HOURS })

  for (const conversation of due) {
    try {
      if (await hasPhoneLead(conversation.channel, conversation.user_id)) {
        await markPhoneReceived(conversation.channel, conversation.user_id)
        logEvent('reminder_skipped_phone', {
          channel: conversation.channel,
          userId: conversation.user_id,
          conversationId: conversation.id,
        })
        continue
      }

      const page = conversation.channel === 'page'
        ? pageConfigFor(conversation.page_id)
        : conversation.channel === 'instagram'
          ? instagramConfigFor(conversation.page_id)
          : DEFAULT_PAGE
      await pageContext.run(page, () => sendMetaMessage(conversation.channel, conversation.user_id, {
        text: REMINDER_MESSAGE,
      }))
      logEvent('reminder_sent', {
        channel: conversation.channel,
        userId: conversation.user_id,
        conversationId: conversation.id,
      })
    } catch (error) {
      await clearReminderSent(conversation.id).catch(() => {})
      console.error(
        `Reminder send failed (${conversation.channel}/${conversation.user_id}):`,
        error.message,
      )
    }
  }
}

function startReminderCron() {
  if (!cron.validate(REMINDER_CRON)) {
    console.error(`Invalid REMINDER_CRON expression: ${REMINDER_CRON}`)
    return
  }

  cron.schedule(REMINDER_CRON, () => {
    processDueReminders().catch(error => {
      console.error('Reminder cron failed:', error.message)
    })
  })

  console.log(`Reminder cron scheduled (${REMINDER_CRON}, after ${REMINDER_HOURS}h idle, once)`)
}

async function start() {
  await initializeDatabase()
  await validateInstagramConnections()
  startReminderCron()
  app.listen(port, '0.0.0.0', () => {
    console.log(`Running on port ${port}`, {
      metaApiVersion: META_API_VERSION,
      verifyTokenSet: Boolean(VERIFY_TOKEN),
      facebookTokenSet: Boolean(FB_PAGE_ACCESS_TOKEN),
      privateReplyTokenSet: Boolean(FB_PRIVATE_REPLY_TOKEN),
      privateReplyMessageReady: Boolean(PRIVATE_REPLY_MESSAGE),
      pageId: PAGE_ID,
      pages: [...PAGES.values()].map(page => ({
        pageId: page.pageId,
        tokenSet: Boolean(page.accessToken),
        forcedTrack: page.forcedTrack,
      })),
      instagramAccounts: IG_ACCOUNTS.map(account => ({
        tokenName: account.tokenName,
        tokenSet: Boolean(account.accessToken),
        forcedTrack: account.forcedTrack,
      })),
    })

  })

  uploadAI101Pdf().catch(error => {
    console.error('AI101 PDF upload failed:', error.message)
  })

  warmIntentClassifier().catch(error => {
    console.error('Intent classifier warmup failed:', error.message)
  })

  warmRag().catch(error => {
    console.error('RAG warmup failed:', error.message)
  })

  uploadAI101Pdf().catch(error => {
    console.error('AI101 PDF upload failed:', error.message)
  })
}

start().catch(error => {
  console.error('Application startup failed:', error.message)
  process.exit(1)
})