// This module runs only in the signed-in user's desktop session. All destinations are
// fixed by the application. Never return a management token or a Cloudflare response.
import { createHash } from 'node:crypto'
import { setupDisk } from './disk-setup.js'

const validBucket = s => typeof s==='string' && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(s)
export async function selectCloud({companyId,company,quotaGiB,visibility}, ask, request=fetch) {
  const failure = reason => ({failure:reason})
  const token=(await ask('secret','为「'+company+'」连接 Cloudflare R2。输入有账号读取和 R2 管理权限的 Cloudflare 用户 API 令牌。令牌仅在本机使用，保存的是访问 R2 所需的凭据。') || '').trim()
  if(!token) return failure('cancel')
  if(!/^[\x21-\x7e]{10,4096}$/.test(token))return failure('token')
  async function read(path) {
    const response=await request('https://api.cloudflare.com/client/v4'+path,{headers:{authorization:'Bearer '+token},
      signal:AbortSignal.timeout(12000),redirect:'error'})
    const json=await response.json()
    if(!response.ok || json.success!==true) {
      const kind=json.errors?.some(e=>e.code===10042)?'inactive':response.status===401||response.status===403?'token':'network'
      throw Object.assign(new Error('Cloudflare'),{kind})
    }
    return json
  }
  async function pick(label, choices) {
    if(!choices.length)return null
    const index=Number(await ask('pick',label,choices.map(c=>c.name)))
    return Number.isInteger(index) && index>0 ? choices[index-1] : null
  }
  try {
    const {result:proof}=await read('/user/tokens/verify')
    if(proof?.status!=='active'|| !/^[a-f0-9]{32}$/i.test(proof.id))return failure('token')
    const accounts=[]
    for(let page=1;page<=20;page++){
      const {result,result_info}=await read('/accounts?per_page=50&page='+page)
      if(!Array.isArray(result))return failure('token')
      accounts.push(...result.filter(a=>/^[a-f0-9]{32}$/.test(a.id)&&typeof a.name==='string'&&a.name.trim()))
      if(page>=(result_info?.total_pages??1))break
    }
    if(!accounts.length)return failure('token')
    const chosen=accounts.length===1 ? accounts[0] : await pick('选择 Cloudflare 账号',accounts)
    if(!chosen)return failure('cancel')
    if(accounts.filter(a=>a.name===chosen.name).length!==1)return failure('duplicate')
    const account=chosen.id, buckets=[]
    let cursor=''
    for(let page=0;page<30;page++){
      const result=await read('/accounts/'+account+'/r2/buckets?per_page=100'+(cursor?'&cursor='+encodeURIComponent(cursor):''))
      for (const b of result.result?.buckets??[]) if(validBucket(b.name))buckets.push({name:b.name})
      cursor=result.result_info?.cursor
      if(!cursor)break
    }
    const selected=await pick('为「'+company+'」选择存储桶 · '+chosen.name,[...buckets,{name:'新建公司专用存储桶',create:true}])
    if(!selected)return failure('cancel')
    const bucket=selected.create ? (await ask('name','新存储桶名称，使用 3 至 63 位小写字母、数字和连字符。')||'').trim() : selected.name
    if(!validBucket(bucket) || selected.create && buckets.some(b=>b.name===bucket))return failure('bucket')
    const prefix='linxiq-'+companyId+'/'
    if(await ask('confirm','公司「'+company+'」将使用 '+chosen.name+' 的'+(selected.create?'新存储桶':'存储桶')+'「'+bucket+'」。仅管理公司专属前缀，不导入现有文件。容量上限 '+quotaGiB+' GiB，'+(visibility==='owner'?'仅负责人访问':'在岗成员按权限访问')+'。将为此前缀设置交付保护 30 天和临时文件清理 7 天，读写后删除小型验证文件。宿主保留目录索引和 R2 访问凭据。存储及请求可能计费。是否继续？')!=='yes')return failure('cancel')
    try {
      await setupDisk({account,bucket,prefix,create:!!selected.create,input:[token],request,print:()=>{}})
    }catch {return failure('policy')}
    // Cloudflare's published user-token -> S3 credentials conversion.
    return {cloud:{account,bucket,prefix,accessKeyId:proof.id,secretAccessKey:createHash('sha256').update(token).digest('hex')}}
  }catch(e){return failure(['inactive','token'].includes(e?.kind)?e.kind:'network')}
}
