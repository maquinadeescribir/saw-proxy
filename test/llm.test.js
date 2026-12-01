import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import worker from '../src/index.js'

const RAW = 'sk-ant-SECRET-RAW-KEY'
let store, env
const call = (path, method, body, token) =>
  worker.fetch(new Request('https://x.test' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env)

beforeEach(() => {
  store = new Map()
  env = { LLM_KEYS: { get: async (k) => store.get(k) ?? null, put: async (k, v) => void store.set(k, v), delete: async (k) => void store.delete(k) } }
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'hello ' }, { type: 'text', text: 'there' }] }), { status: 200 })))
})
afterEach(() => vi.unstubAllGlobals())

describe('llm', () => {
  it('mints opaque token and stores key', async () => {
    const r = await call('/api/llm/key', 'POST', { key: ` ${RAW} ` })
    const j = await r.json()
    expect(r.status).toBe(200)
    expect(Object.keys(j)).toEqual(['token'])
    expect(j.token).toMatch(/^[0-9a-f-]{36}$/)
    expect(store.get(j.token)).toBe(RAW)
    expect(JSON.stringify(j)).not.toContain(RAW)
  })
  it('rejects empty key', async () => {
    expect((await call('/api/llm/key', 'POST', { key: '  ' })).status).toBe(400)
    expect((await call('/api/llm/key', 'POST', {})).status).toBe(400)
  })
  it('chat returns text and calls Anthropic correctly', async () => {
    store.set('tok', RAW)
    const r = await call('/api/llm/chat', 'POST', { system: 'sys', text: 'hi', history: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }], context: { dayPart: 'morning', runningTimers: 0 } }, 'tok')
    expect(r.status).toBe(200)
    const body = await r.text()
    expect(JSON.parse(body)).toEqual({ text: 'hello there' })
    expect(body).not.toContain(RAW)
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    expect(init.headers['x-api-key']).toBe(RAW)
    const sent = JSON.parse(init.body)
    expect(sent.max_tokens).toBe(300)
    expect(sent.system).toBe('sys')
    expect(sent.messages).toEqual([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'hi' }])
  })
  it('chat 401 on invalid/missing token', async () => {
    expect((await call('/api/llm/chat', 'POST', { text: 'hi' }, 'nope')).status).toBe(401)
    expect((await call('/api/llm/chat', 'POST', { text: 'hi' })).status).toBe(401)
  })
  it('chat 400 on empty text', async () => {
    store.set('tok', RAW)
    expect((await call('/api/llm/chat', 'POST', { text: '' }, 'tok')).status).toBe(400)
  })
  it('upstream failure -> 502 without leaking', async () => {
    store.set('tok', RAW)
    fetch.mockResolvedValueOnce(new Response(`bad ${RAW}`, { status: 401 }))
    const r = await call('/api/llm/chat', 'POST', { text: 'hi' }, 'tok')
    expect(r.status).toBe(502)
    expect(await r.text()).not.toContain(RAW)
  })
  it('delete removes mapping', async () => {
    store.set('tok', RAW)
    const r = await call('/api/llm/key', 'DELETE', undefined, 'tok')
    expect(await r.json()).toEqual({ ok: true })
    expect(store.has('tok')).toBe(false)
  })
  it('CORS allows authorization, POST, DELETE', async () => {
    const r = await worker.fetch(new Request('https://x.test/api/llm/chat', { method: 'OPTIONS' }), env)
    const h = r.headers.get('Access-Control-Allow-Headers').toLowerCase()
    expect(h).toContain('authorization'); expect(h).toContain('content-type')
    const m = r.headers.get('Access-Control-Allow-Methods')
    expect(m).toContain('POST'); expect(m).toContain('DELETE')
  })
})
