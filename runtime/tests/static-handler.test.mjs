import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createStaticHandler } from '../http/static-handler.mjs'

function captureResponse() {
  let result
  return {
    response: {
      get headersSent() {
        return Boolean(result)
      },
      writeHead(status, headers) {
        result = { status, headers }
      },
      end(body) {
        result = { ...result, body: Buffer.from(body).toString('utf8') }
      },
    },
    read() {
      return result
    },
  }
}

test('缺失的前端 assets 不回退为 index.html', async () => {
  // 用系统临时目录而非硬编码 /tmp：后者在 Windows 上不存在，mkdtemp 会 ENOENT。
  const root = await mkdtemp(join(tmpdir(), 'pisper-static-handler-'))
  const dist = join(root, 'dist')
  try {
    await mkdir(dist, { recursive: true })
    await writeFile(join(dist, 'index.html'), '<!doctype html>')
    const serve = createStaticHandler(root)
    const capture = captureResponse()

    await serve({}, capture.response, new URL('http://127.0.0.1/assets/missing.js'))

    const result = capture.read()
    assert.equal(result.status, 404)
    assert.equal(result.headers['Content-Type'], 'application/json; charset=utf-8')
    assert.deepEqual(JSON.parse(result.body), {
      error: 'File not found.',
      code: 'not_found',
      params: { subject: 'file' },
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('assets 下的内置字体返回对应 font/* MIME 与长期缓存头', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pisper-static-handler-fonts-'))
  const assets = join(root, 'dist', 'assets')
  try {
    await mkdir(assets, { recursive: true })
    const fixtures = [
      ['noto-sans-sc-0.woff2', 'font/woff2'],
      ['katex.woff', 'font/woff'],
      ['katex.ttf', 'font/ttf'],
    ]
    const serve = createStaticHandler(root)
    for (const [name, expectedType] of fixtures) {
      await writeFile(join(assets, name), 'font-bytes')
      const headersPromise = new Promise((resolve) => {
        const chunks = []
        const response = {
          headersSent: false,
          writeHead(status, headers) {
            this.headersSent = true
            this._meta = { status, headers }
          },
          once() {},
          on() {},
          emit() {},
          write(chunk) {
            chunks.push(Buffer.from(chunk))
            return true
          },
          end(chunk) {
            if (chunk) chunks.push(Buffer.from(chunk))
            resolve({ ...this._meta, body: Buffer.concat(chunks).toString('utf8') })
          },
        }
        void serve({}, response, new URL(`http://127.0.0.1/assets/${name}`))
      })
      const result = await headersPromise
      assert.equal(result.status, 200)
      assert.equal(result.headers['Content-Type'], expectedType)
      assert.equal(result.headers['Cache-Control'], 'public, max-age=31536000, immutable')
      assert.equal(result.body, 'font-bytes')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
