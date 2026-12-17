// 静态资源处理器：生产环境托管 dist 构建产物，含目录索引、SPA 回退（未知路径
// 返回应用壳 index.html）与路径穿越防护（禁止访问 dist 之外的文件）。
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { errorBody, json } from './response.mjs'
import { pisperError } from '../../shared/errors.mjs'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

export function createStaticHandler(root, { distRoot } = {}) {
  const dist = resolve(distRoot || join(root, 'dist'))
  return async function serveProduction(_req, res, url) {
    const requested = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '')
    let file = resolve(dist, requested || 'index.html')
    if (file !== dist && !file.startsWith(`${dist}${sep}`)) {
      json(res, 403, errorBody(pisperError('forbidden', 'path')))
      return
    }
    let info = await stat(file).catch(() => null)
    if (info?.isDirectory()) {
      file = join(file, 'index.html')
      info = await stat(file).catch(() => null)
    }
    // assets 下的文件名由构建哈希生成，缺失时不能回退到 HTML；否则浏览器会把
    // HTML 当成 ES module 响应，最终只报「Importing a module script failed」，
    // 也会掩盖真正的资源不一致。
    const isAssetPath = requested === 'assets' || requested.startsWith(`assets${sep}`)
    if (!info?.isFile() && isAssetPath) {
      json(res, 404, errorBody(pisperError('not_found', 'file')))
      return
    }
    // SPA 回退：未知页面路径返回应用壳 index.html。
    if (!info?.isFile()) {
      file = join(dist, 'index.html')
      info = await stat(file).catch(() => null)
    }
    if (!info?.isFile()) {
      json(res, 404, errorBody(pisperError('not_found', 'file')))
      return
    }
    // Vite 的 content-hash 产物位于 assets/ 下，可以无限期缓存。
    const hashed = file.includes(`${sep}assets${sep}`)
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
    createReadStream(file)
      .on('error', () => {
        if (!res.headersSent) json(res, 404, errorBody(pisperError('not_found', 'file')))
        else res.destroy()
      })
      .pipe(res)
  }
}
