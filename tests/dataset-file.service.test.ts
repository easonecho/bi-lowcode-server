/**
 * 文件数据集解析单测
 * 覆盖从 dataset.service.ts 拆出的 decodeFilename / parseUploadFile 校验逻辑。
 */
import { describe, expect, it } from 'vitest'
import {
  decodeFilename,
  parseUploadFile,
  type UploadFile,
} from '../src/modules/dataset/dataset-file.service'

function makeFile(
  content: string,
  originalname = 'data.csv',
  overrides: Partial<UploadFile> = {},
): UploadFile {
  const buffer = Buffer.from(content)
  return { originalname, size: buffer.length, buffer, ...overrides }
}

describe('decodeFilename', () => {
  it('正常中文文件名保持不变', () => {
    expect(decodeFilename('销售数据.csv')).toBe('销售数据.csv')
  })

  it('修复 latin1 解码造成的 Â/Ã 前缀乱码', () => {
    // 'é' 的 UTF-8 字节 C3 A9 被 latin1 解码为 'Ã©'
    expect(decodeFilename('Ã©')).toBe('é')
    expect(decodeFilename('Â£')).toBe('£')
  })
})

describe('parseUploadFile 文件校验', () => {
  it('未上传文件时抛参数错误', async () => {
    await expect(parseUploadFile(null as unknown as UploadFile)).rejects.toThrow('未上传文件')
    await expect(
      parseUploadFile({ originalname: 'a.csv', size: 0, buffer: undefined as unknown as Buffer }),
    ).rejects.toThrow('未上传文件')
  })

  it('不支持的扩展名给出明确提示', async () => {
    await expect(parseUploadFile(makeFile('a,b\n1,2\n', 'data.txt'))).rejects.toThrow(
      '不支持的文件格式 ".txt"',
    )
    await expect(parseUploadFile(makeFile('a,b\n1,2\n', 'data.xls'))).rejects.toThrow(
      '(旧版 .xls 请另存为 .xlsx)',
    )
  })

  it('超过 10MB 限制时抛错并显示实际大小', async () => {
    const file = makeFile('a,b\n1,2\n', 'data.csv', { size: 11 * 1024 * 1024 })
    await expect(parseUploadFile(file)).rejects.toThrow('超过限制 (最大 10MB)')
  })

  it('文件解析失败时包装为中文错误', async () => {
    await expect(parseUploadFile(makeFile('not-an-xlsx', 'data.xlsx'))).rejects.toThrow(
      '文件解析失败',
    )
  })
})

describe('parseUploadFile 数据解析', () => {
  it('解析 CSV 并返回列名/行数与原始文件名', async () => {
    const result = await parseUploadFile(makeFile('姓名,年龄\n张三,28\n李四,35\n', '员工.csv'))

    expect(result.originalname).toBe('员工.csv')
    expect(result.parsed.columns.map((c) => c.name)).toEqual(['姓名', '年龄'])
    expect(result.parsed.rows).toHaveLength(2)
    expect(result.parsed.rows[0]['姓名']).toBe('张三')
    expect(result.parsed.rows[1]['年龄']).toBe(35)
  })
})
