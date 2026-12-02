const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { GEMINI_MODEL, OUTPUT_DIMENSION, embedText, embedTexts } = require('./gemini-embeddings')

const CHUNKS_PATH = path.join(__dirname, '..', 'data', 'rag-chunks.json')
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const GENERATE_MODEL = process.env.GEMINI_GENERATE_MODEL || 'gemini-2.5-flash'

let pool = null
let indexPromise = null
let cachedIndex = null

function readChunkSource() {
  const raw = fs.readFileSync(CHUNKS_PATH, 'utf8')
  const data = JSON.parse(raw)
  const sourceHash = crypto.createHash('sha256').update(raw).digest('hex')
  if (!Array.isArray(data.chunks) || !data.chunks.length) {
    throw new Error('No RAG chunks found in data/rag-chunks.json')
  }
  return { chunks: data.chunks, sourceHash }
}

function cosineSimilarity(left, right) {
  let score = 0
  for (let index = 0; index < left.length; index += 1) {
    score += left[index] * right[index]
  }
  return score
}

function toVectorLiteral(values) {
  return `[${values.join(',')}]`
}

async function initializeRag(dbPool) {
  pool = dbPool
  if (!pool) {
    console.warn('DATABASE_URL is not set — RAG storage is disabled')
    return
  }

  let usePgvector = false
  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector')
    usePgvector = true
  } catch (error) {
    console.warn(`pgvector unavailable (${error.message}) — storing embeddings as float arrays`)
  }

  if (usePgvector) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS rag_chunks (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        program TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        embedding vector(${OUTPUT_DIMENSION}) NOT NULL,
        source_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS rag_chunks (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        program TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        embedding DOUBLE PRECISION[] NOT NULL,
        source_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)
  }

  await pool.query(`
    CREATE INDEX IF NOT EXISTS rag_chunks_category_idx ON rag_chunks (category);
    CREATE INDEX IF NOT EXISTS rag_chunks_program_idx ON rag_chunks (program);
  `)

  pool.__ragUsePgvector = usePgvector
}

async function loadIndexFromDb(sourceHash) {
  const result = await pool.query(
    `SELECT id, category, program, title, content, embedding, source_hash, model
     FROM rag_chunks
     ORDER BY id`,
  )

  if (!result.rows.length) return null

  const allMatch = result.rows.every(row =>
    row.source_hash === sourceHash && row.model === GEMINI_MODEL)

  if (!allMatch) return null

  return {
    sourceHash,
    model: GEMINI_MODEL,
    usePgvector: Boolean(pool.__ragUsePgvector),
    items: result.rows.map(row => ({
      id: row.id,
      category: row.category,
      program: row.program,
      title: row.title,
      content: row.content,
      embedding: Array.isArray(row.embedding)
        ? row.embedding.map(Number)
        : String(row.embedding)
          .replace(/^\[|\]$/g, '')
          .split(',')
          .map(Number),
    })),
  }
}

async function rebuildIndex(chunks, sourceHash) {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set')

  const texts = chunks.map(chunk => `${chunk.title}\n${chunk.content}`)
  const vectors = await embedTexts(texts, apiKey, 'RETRIEVAL_DOCUMENT')
  const usePgvector = Boolean(pool.__ragUsePgvector)

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('DELETE FROM rag_chunks')

    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]
      const embedding = vectors[index]

      if (usePgvector) {
        await client.query(
          `INSERT INTO rag_chunks
            (id, category, program, title, content, embedding, source_hash, model)
           VALUES ($1, $2, $3, $4, $5, $6::vector, $7, $8)`,
          [
            chunk.id,
            chunk.category,
            chunk.program,
            chunk.title,
            chunk.content,
            toVectorLiteral(embedding),
            sourceHash,
            GEMINI_MODEL,
          ],
        )
      } else {
        await client.query(
          `INSERT INTO rag_chunks
            (id, category, program, title, content, embedding, source_hash, model)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            chunk.id,
            chunk.category,
            chunk.program,
            chunk.title,
            chunk.content,
            embedding,
            sourceHash,
            GEMINI_MODEL,
          ],
        )
      }
    }

    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  return {
    sourceHash,
    model: GEMINI_MODEL,
    usePgvector,
    items: chunks.map((chunk, index) => ({
      ...chunk,
      embedding: vectors[index],
    })),
  }
}

async function ensureIndex() {
  if (!pool) throw new Error('RAG is not initialized')

  if (!indexPromise) {
    indexPromise = (async () => {
      const { chunks, sourceHash } = readChunkSource()
      const existing = await loadIndexFromDb(sourceHash)
      cachedIndex = existing || await rebuildIndex(chunks, sourceHash)
      return cachedIndex
    })().catch(error => {
      indexPromise = null
      cachedIndex = null
      throw error
    })
  }

  return indexPromise
}

const REFUSAL_SNIPPET = 'нарийн мэдээлэл алга'
const RESTRICTED_CHUNK_IDS = new Set(['jobs'])

function isExplicitJobQuery(text) {
  const normalized = String(text || '').toLowerCase()
  return /(ажлын\s*байр|ажил\s*хай|ажилд\s*ор|ажилд\s*ав|ажилтан\s*ав|нээлттэй\s*ажил|ajliin\s*bai|ajild\s*or|ajild\s*av|open\s*role|hiring|ваканси|vacanc|\bjob\b|\bjobs\b|work\s*with\s*us)/i
    .test(normalized)
}

function formatChunkAnswer(hits) {
  const top = hits.slice(0, Math.min(4, hits.length))
  if (top.length === 1) return top[0].content
  return top.map(hit => hit.content).join('\n\n')
}

function isRefusalAnswer(text) {
  return typeof text === 'string' && text.toLowerCase().includes(REFUSAL_SNIPPET)
}

const SHARED_PROGRAMS = ['general', 'all']
const TRACK_PROGRAMS = {
  junior: ['junior_ai', 'general'],
  accelerator: ['ai_accelerator', ...SHARED_PROGRAMS],
  engineer: ['ai_engineer', ...SHARED_PROGRAMS],
  leaders: ['corporate_leaders', ...SHARED_PROGRAMS],
}

function allowedForTrack(program, track) {
  if (TRACK_PROGRAMS[track]) return TRACK_PROGRAMS[track].includes(program)
  return program !== 'junior_ai'
}

// Mongolian words inflect heavily (төлбөр / төлбөрийн), so terms are compared by prefix.
const KEYWORD_STEM_LENGTH = 5

function keywordStems(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(token => token.length >= 3)
    .map(token => token.slice(0, KEYWORD_STEM_LENGTH))
}

let keywordIndex = null

function getKeywordIndex() {
  if (keywordIndex) return keywordIndex
  const { chunks } = readChunkSource()
  const items = chunks.map(chunk => ({
    ...chunk,
    titleStems: new Set(keywordStems(chunk.title)),
    stems: new Set(keywordStems(`${chunk.title} ${chunk.content}`)),
  }))
  const documentFrequency = new Map()
  for (const item of items) {
    for (const stem of item.stems) {
      documentFrequency.set(stem, (documentFrequency.get(stem) || 0) + 1)
    }
  }
  keywordIndex = { items, documentFrequency }
  return keywordIndex
}

// Used when Gemini embeddings are unavailable (quota, billing, outage).
function retrieveByKeywords(text, options = {}) {
  const topK = Number(options.topK || process.env.RAG_TOP_K || 6)
  const { items, documentFrequency } = getKeywordIndex()
  const queryStems = [...new Set(keywordStems(text))]
  if (!queryStems.length) return []

  const allowJobs = isExplicitJobQuery(text)
  const trackProgram = TRACK_PROGRAMS[options.track]?.[0]
  const ranked = items
    .filter(item => allowJobs || !RESTRICTED_CHUNK_IDS.has(item.id))
    .filter(item => allowedForTrack(item.program, options.track))
    .map(item => {
      let score = 0
      for (const stem of queryStems) {
        if (!item.stems.has(stem)) continue
        const idf = Math.log(1 + items.length / documentFrequency.get(stem))
        score += item.titleStems.has(stem) ? idf * 2 : idf
      }
      if (trackProgram && item.program === trackProgram) score *= 1.5
      return {
        id: item.id,
        category: item.category,
        program: item.program,
        title: item.title,
        content: item.content,
        score,
      }
    })
    .filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score)

  return ranked.slice(0, topK)
}

async function retrieveRag(text, options = {}) {
  const topK = Number(options.topK || process.env.RAG_TOP_K || 6)
  const minimumScore = Number(options.minScore || process.env.RAG_MIN_SIMILARITY || 0.5)
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set')

  const index = await ensureIndex()
  const queryEmbedding = await embedText(text, apiKey, 'RETRIEVAL_QUERY')
  const allowJobs = isExplicitJobQuery(text)

  const ranked = index.items
    .filter(item => allowJobs || !RESTRICTED_CHUNK_IDS.has(item.id))
    .filter(item => allowedForTrack(item.program, options.track))
    .map(item => ({
      id: item.id,
      category: item.category,
      program: item.program,
      title: item.title,
      content: item.content,
      score: cosineSimilarity(queryEmbedding, item.embedding),
    }))
    .sort((left, right) => right.score - left.score)

  return ranked.filter(item => item.score >= minimumScore).slice(0, topK)
}

const TRACK_HINTS = {
  junior: 'Хэрэглэгч Junior AI Engineer (10–18 нас, 2026.12.28–2027.01.16, Даваа/Лхагва/Баасан/Бямба, 10–13 нас 09:30–12:30, 14–18 нас 13:00–16:00, 11 өдөр · 22 хичээл = 33 цаг / 44 академик цаг, үнэ 3,600,000₮, 50% урьдчилгаа 1,800,000₮) хөтөлбөрийг сонирхож байна. Бүх асуултад ЗӨВХӨН Junior AI Engineer-ийн мэдээллийг өг. Насанд хүрэгчдийн хөтөлбөрийг бүү дурд.',
  adult: 'Хэрэглэгч насанд хүрэгчдийн AI Accelerator хөтөлбөрийг сонирхож байна. Хуваарь, төлбөр, бүртгэлийн асуултад ЗӨВХӨН AI Accelerator-ийн мэдээллийг өг. Junior AI Engineer-ийг бүү дурд.',
  accelerator: 'Хэрэглэгч насанд хүрэгчдийн AI Accelerator Program (танхим + онлайн хосолсон, 4 долоо хоног · 14 хичээл, эхлэх 11-р сарын 23, Да/Лх/Ба 12:00–13:30, үнэ 2,880,000₮ 20% хөнгөлөлттэй, Storepay боломжтой, AI Academy Asia + ITU хос гэрчилгээ)-ийг сонирхож байна. Бүх асуултад ЗӨВХӨН AI Accelerator-ийн мэдээллийг өг. Бусад хөтөлбөрийг огт бүү дурд.',
  changemakers: 'Хэрэглэгч AI Changemakers 100×100 тэтгэлэгт сонгон шалгаруулалтын хөтөлбөрийг сонирхож байна. Бүх асуултад ЗӨВХӨН Changemakers-ийн мэдээллийг өг (бүртгэл 10.19–10.31, хөтөлбөр 11.07–12.26, анкет https://www.ai-academy.asia/mn/anket). Бусад төлбөртэй сургалтыг огт бүү холь.',
  engineer: 'Хэрэглэгч AI Engineer хөтөлбөрийг (7 сар, 2027.01.14–2027.08.08, Да/Лх/Ба 18:30–20:00, танхим, $5,500 / $5,000 урамшуулалттай, CPD сертификат) сонирхож байна. Бүх асуултад ЗӨВХӨН AI Engineer-ийн мэдээллийг өг. Бусад хөтөлбөрийг огт бүү дурд.',
  leaders: 'Хэрэглэгч AI Leaders (AI4CorpLeaders) хөтөлбөрийг (6 долоо хоног, 2026.12.17–2027.01.28, Мя/Пү 18:30–20:30, танхим, $2,000 / $1,600 урамшуулалттай, 12 хичээл + 2 удаа 1-on-1) сонирхож байна. Бүх асуултад ЗӨВХӨН AI Leaders-ийн мэдээллийг өг. Бусад хөтөлбөрийг огт бүү дурд.',
}

async function generateRagAnswer(question, hits, track = null) {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set')

  const context = hits
    .map((hit, index) => `[${index + 1}] ${hit.title}\n${hit.content}`)
    .join('\n\n')

  const prompt = `Та AI Academy Asia-ийн Messenger чатбот.
Доорх CONTEXT-д байгаа холбоотой мэдээллийг ашиглаж QUESTION-д товч, найрсаг монгол хариулт өг.
Ерөнхий танилцуулга / сургалтын мэдээлэл гэсэн өргөн асуултад хөтөлбөр бүрийн юу сурах (агуулга), хуваарь, үнэ, үр дүнг бүгдийг нь оруул — зөвхөн төлбөр, хуваариар хязгаарлаж болохгүй.
Асуулт олон хэсэгтэй бол (жишээ: хуваарь + танхим/онлайн + төлбөр) бүх хэсэгт нь тусад нь хариул.
CONTEXT-ийн мэдээллийг шууд ашигла — үнэ, хуваарь, хаяг, ур чадвар зэргийг орхигдуулж болохгүй.
URL байвал хариултад үлдээ.
Вэбсайт нийтэд нээлттэй. Хэрэглэгч вэбсайт, сайт, линк гэж асуувал https://ai-academy.asia/mn хаягийг өг. "Вэбсайт нээлттэй биш" гэж хэзээ ч бүү хэл.
Одоо бүртгэл нээлттэй: AI Accelerator Program, Junior AI Engineer, AI Engineer, AI Leaders (Corporate Leaders). Junior AI Engineer-ийг зөвхөн хүүхдийн эсвэл Junior хөтөлбөр гэж асуусан үед л дурд. AI Agents, AI for Business хөтөлбөрийг огт бүү дурд. AI Changemakers 100×100-ийг өөрөө санаачлан бүү дурд — хэрэглэгч шууд асуусан үед л мэдээллийг өг.
Нээлттэй ажлын байр / jobs холбоосыг ЗӨВХӨН хэрэглэгч ажлын байр, ажилд орох, hiring гэж шууд асуусан үед л дурд. Бусад асуултад огт бүү дурд.
${TRACK_HINTS[track] || ''}
Зөвхөн CONTEXT-тай ОГТ холбоогүй асуултад л дараах өгүүлбэрийг хэл:
"Энэ талаар нарийн мэдээлэл алга. 7505-1055 руу холбогдоорой."

QUESTION:
${question}

CONTEXT:
${context}`

  const response = await fetch(
    `${GEMINI_API_BASE}/models/${GENERATE_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 1024,
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
      signal: AbortSignal.timeout(30000),
    },
  )

  if (!response.ok) {
    const details = await response.text()
    throw new Error(`Gemini generate failed (${response.status}): ${details}`)
  }

  const data = await response.json()
  const text = data?.candidates?.[0]?.content?.parts
    ?.filter(part => part.text && !part.thought)
    ?.map(part => part.text)
    .join('')
    .trim()

  if (!text) {
    return formatChunkAnswer(hits)
  }

  return text
}

async function answerWithRag(question, options = {}) {
  let hits
  let keywordFallback = false
  try {
    hits = await retrieveRag(question, options)
  } catch (error) {
    console.error('RAG embedding retrieval failed, using keyword search:', error.message)
    hits = retrieveByKeywords(question, options)
    keywordFallback = true
  }
  if (!hits.length) return null

  // Keyword matches are less precise, so only the best chunk is used as the raw answer.
  const chunkAnswer = keywordFallback ? hits[0].content : formatChunkAnswer(hits)
  const trustChunks = keywordFallback
    || hits[0].score >= Number(process.env.RAG_TRUST_SCORE || 0.58)

  let answer
  try {
    answer = await generateRagAnswer(question, hits, options.track)
    // Model sometimes refuses even when retrieval is clearly relevant — use chunks.
    if (isRefusalAnswer(answer) && trustChunks) {
      answer = chunkAnswer
    }
  } catch (error) {
    console.error('RAG generate failed, falling back to chunks:', error.message)
    answer = chunkAnswer
  }

  return {
    answer,
    hits: hits.map(hit => ({
      id: hit.id,
      title: hit.title,
      score: hit.score,
      category: hit.category,
      program: hit.program,
    })),
  }
}

function warmRag() {
  if (!pool) return Promise.resolve()
  return ensureIndex()
}

module.exports = {
  initializeRag,
  ensureIndex,
  retrieveRag,
  answerWithRag,
  warmRag,
}
