/** Only the setup command touches the Cloudflare management API. Never echo its input or API error bodies. */
const week = 7 * 86400
const required = {
  lock: [{ id: 'linxiq-delivery-30d', enabled: true, prefix: '交付/', condition: { type: 'Age', maxAgeSeconds: 30 * 86400 } }],
  lifecycle: [
    { id: 'linxiq-temporary-7d', enabled: true, conditions: { prefix: '临时/' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: week } } },
    { id: 'linxiq-unfinished-7d', enabled: true, conditions: { prefix: '' }, abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: week } } },
  ],
}
const matches = (value, rule) => rule !== null && typeof rule === 'object' ? Object.entries(rule).every(([key, part]) => matches(value?.[key], part)) : value === rule

export async function setupDisk({ account, bucket, prefix = '', create = true, input = process.stdin, print = console.log, request = fetch }) {
  if (!/^[a-f\d]{32}$/i.test(account ?? '') || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? '')) throw new Error('请用 --account 填账号编号，--bucket 填桶名')
  if (input.isTTY) throw new Error('请通过标准输入管道传入令牌，不要把令牌写在命令里')
  let token = ''
  try { for await (const part of input) { token += part; if (token.length > 4096) throw new Error() } } catch { throw new Error('没能从标准输入读到令牌') }
  token = token.trim()
  if (!token || /\s/.test(token)) throw new Error('请从标准输入传入一行令牌')
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets`
  async function api(method, path, data) {
    try {
      const response = await request(base + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: data && JSON.stringify(data), signal: AbortSignal.timeout(25000), redirect: 'error' })
      const answer = await response.json()
      if (response.status === 404 && path === '/' + bucket && answer.errors?.some(one => one.code === 10006)) return null
      if (response.ok && answer.success === true) return answer.result
    } catch { /* Responses and thrown errors may contain credentials. */ }
    throw new Error('公司盘设置请求失败，请核对网络、账号、桶名和令牌权限')
  }
  const read = async kind => {
    const result = await api('GET', '/' + bucket + '/' + kind)
    if (!Array.isArray(result?.rules)) throw new Error('没读到完整的规则，已停下')
    return result.rules
  }
  if (prefix && !/^linxiq-[a-f0-9-]{36}\/$/.test(prefix)) throw new Error('公司专属目录无效')
  const exists=await api('GET', '/' + bucket)
  if (!exists && !create) throw new Error('存储桶已变化，请重选')
  if (exists && prefix && create) throw new Error('同名存储桶已存在')
  if (!exists) await api('POST', '', prefix ? {name:bucket} : { name: bucket, locationHint: 'wnam' })
  const plans = []
  for (const [kind, templates] of Object.entries(required)) {
    const rules=prefix ? templates.map(rule=>({
      ...rule,id:rule.id+'-'+prefix.slice(7,19),
      ...(kind==='lock'?{prefix:prefix+rule.prefix}:{conditions:{prefix:prefix+rule.conditions.prefix}}),
    })) : templates
    const before = await read(kind)
    if (before.length) print((kind === 'lock' ? '已有桶锁规则 ' : '已有清理规则 ') + JSON.stringify(before).replaceAll(token, '***'))
    const add = rules.filter(rule => !before.some(one => matches(one, rule)))
    if (add.some(rule => before.some(one => rule.id === one.id))) throw new Error('已经有同名但内容不同的规则，请先核对，未修改规则')
    plans.push({ kind, before, add })
  }
  for (const { kind, before, add } of plans) {
    const rules = [...before, ...add]
    if (add.length) {
      if (JSON.stringify(await read(kind)) !== JSON.stringify(before)) throw new Error('规则刚刚变了，请核对后再试')
      await api('PUT', '/' + bucket + '/' + kind, { rules })
    }
    const got = await read(kind)
    if (!rules.every(rule => got.some(one => matches(one, rule)))) throw new Error('读回的公司盘规则对不上，请核对')
  }
  print('已核对交付文件锁定 30 天，临时文件和未完成的分块上传 7 天清理。')
}
