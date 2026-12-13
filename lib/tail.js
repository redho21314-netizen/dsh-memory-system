import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'

/**
 * 从文件尾部读最后 n 条非空行，默认只读尾部 64KB；行数不够才退回全读。
 *
 * 只在「文件只增、且每行自洽」的场合用（因果链、折叠账、回忆账）：每轮注入都全读一个
 * 只增文件，是长跑进程里最容易慢慢变慢的一处（2026-11-21 Kimi 复核 K5）。
 * 尾部按字节切时第一行可能是半行，所以丢掉首行；切点正好落在行首时不多丢。
 */
export function tailLines(path, n, tailBytes = 64 * 1024) {
  const want = Math.max(1, Math.floor(Number(n) || 1))
  if (!existsSync(path)) return []
  let size = 0
  try {
    size = statSync(path).size
  } catch {
    return []
  }
  if (!size) return []
  let bytes = Math.min(size, Math.max(1024, Math.floor(Number(tailBytes) || 64 * 1024)))
  for (;;) {
    let text = ''
    let startsAtLineStart = false
    let fd = null
    try {
      fd = openSync(path, 'r')
      const buf = Buffer.allocUnsafe(bytes)
      const read = readSync(fd, buf, 0, bytes, size - bytes)
      startsAtLineStart = read > 0 && buf[0] === 0x0a
      text = buf.subarray(0, read).toString('utf8')
    } catch {
      return []
    } finally {
      try {
        if (fd !== null) closeSync(fd)
      } catch {
        /* 关不掉也没关系，读已经结束了 */
      }
    }
    const rows = text.split('\n').filter((l) => l.trim())
    const whole = bytes >= size
    const usable = whole || startsAtLineStart ? rows : rows.slice(1)
    if (whole) return usable.slice(-want)
    if (usable.length >= want) return usable.slice(-want)
    // 尾部还不够 n 行：步子放大四倍再读，够到文件头就退化成全读。
    bytes = Math.min(size, bytes * 4)
    if (bytes >= size) {
      try {
        return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).slice(-want)
      } catch {
        return []
      }
    }
  }
}
