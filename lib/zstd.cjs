/* zstd 多帧解析与解压（从 fold.cjs 拆出，供宿主复用；不依赖 fold.cjs） */
'use strict'
const zlib = require('node:zlib')

const HAS_ZSTD = typeof zlib.zstdDecompressSync === 'function'

/* 日志是「多帧 zstd」追加写的：较老的 Node 的 zstdDecompressSync 只解第一帧。
   这里按 zstd 帧头魔数 28 B5 2F FD 切开，逐帧解压再拼起来。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/* 按 RFC 8878 走一遍帧结构，得到精确边界（不再靠扫魔数猜）：
   帧头 = 魔数(4) + FHD(1) + [Window_Descriptor] + [Dictionary_ID] + [Frame_Content_Size]
   块   = 3 字节块头 + 块体（RLE 块只有 1 字节）+ ... 直到 Last_Block
   末尾可能还有 4 字节 content checksum。
   解析不动数据，只算长度；遇到写了一半的尾帧就停在那里。 */
function zstdFrameEnd(buf, off) {
  if (off + 5 > buf.length) return -1
  if (buf[off] !== 0x28 || buf[off + 1] !== 0xb5 || buf[off + 2] !== 0x2f || buf[off + 3] !== 0xfd) return -1
  let p = off + 4
  const fhd = buf[p++]
  const fcsFlag = fhd >> 6
  const singleSegment = (fhd >> 5) & 1
  const hasChecksum = (fhd >> 2) & 1
  const dictFlag = fhd & 3
  if (!singleSegment) p += 1
  p += [0, 1, 2, 4][dictFlag]
  p += (fcsFlag === 0) ? (singleSegment ? 1 : 0) : [2, 4, 8][fcsFlag - 1]
  if (p > buf.length) return -1
  for (;;) {
    if (p + 3 > buf.length) return -1
    const h = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)
    p += 3
    const last = h & 1
    const type = (h >> 1) & 3
    const size = h >>> 3
    if (type === 3) return -1                 /* 保留类型，说明这不是合法的块头 */
    p += (type === 1) ? 1 : size              /* RLE 块在流里只占 1 字节 */
    if (p > buf.length) return -1
    if (last) break
  }
  if (hasChecksum) p += 4
  if (p > buf.length) return -1
  return p
}

/* 返回 [{start, end}]，解析不了就停（尾帧没写完就是这种情况） */
function zstdFrames(buf) {
  const out = []
  let off = 0
  while (off + 5 <= buf.length) {
    const end = zstdFrameEnd(buf, off)
    if (end < 0) break
    out.push({ start: off, end: end })
    off = end
  }
  return out
}

/* 兼容旧接口：只要起始位置 */
function zstdFrameHeads(buf) {
  const fr = zstdFrames(buf)
  return fr.length ? fr.map(function (f) { return f.start }) : [0]
}
function unzstdAll(buf) {
  const frames = zstdFrames(buf)
  if (frames.length <= 1) return zlib.zstdDecompressSync(buf)
  const parts = []
  for (const f of frames) {
    try { parts.push(zlib.zstdDecompressSync(buf.slice(f.start, f.end))) } catch (e) {
      /* 单帧损坏就跳过它，别让整份日志都读不出来 */
    }
  }
  return Buffer.concat(parts)
}

function zstdDecompress(buf) { return zlib.zstdDecompressSync(buf) }

module.exports = {
  HAS_ZSTD, ZSTD_MAGIC, zstdFrameEnd, zstdFrames, zstdFrameHeads, unzstdAll, zstdDecompress,
}
