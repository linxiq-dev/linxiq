// No templating of file names, account data, tickets or error text in HTML.
export const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>共享存储 · 灵栖</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f8fa;color:#162f3b;font:15px/1.6 system-ui,sans-serif}
main{max-width:1080px;margin:auto;padding:36px 5%}h1{font-size:26px;margin:0}h2{font-size:17px}
header,.row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}header{justify-content:space-between}
section,details{border:1px solid #dce4e7;border-radius:14px;background:white;padding:18px;margin:14px 0}
button,select,input{font:inherit;color:inherit;background:white;border:1px solid #c8d6da;border-radius:8px;padding:6px 11px;max-width:100%}
button,summary{cursor:pointer}button:hover{background:#e8f5f1}button.primary{color:white;background:#116b5e;border-color:#116b5e}
summary{font-weight:600}small,#summary{color:#526975}.file{border-top:1px solid #ebeff1;padding:11px 0}.grow{flex:1;min-width:155px;overflow-wrap:anywhere}
label{display:block;margin:10px 0}#notice{color:#9c4611;overflow-wrap:anywhere}#token{overflow-wrap:anywhere;user-select:all}
#summary{overflow-wrap:anywhere;margin-top:6px}section header{margin-bottom:16px}.row>*{max-width:100%}#folder{max-width:45%}
.upload{display:flex;align-items:center;border:1px dashed #92ada3;border-radius:8px;padding:6px 12px;cursor:pointer;margin:0;color:#116b5e;overflow-wrap:anywhere}
#upload{position:absolute;opacity:0;width:1px;height:1px} .upload:focus-within{outline:2px solid #116b5e}
#count{color:#526975}#files .file:last-child{padding-bottom:0}
@media (max-width:650px){main{padding:22px 4%}.file>.grow{flex-basis:100%}.file{gap:8px}.file button{font-size:14px}#search,#folder{max-width:100%;width:100%}.upload{flex-basis:100%}}
</style><main>
<header><h1>共享存储</h1><div class="row"><button id="directory" hidden>打开目录</button><button id="refresh">刷新</button></div></header>
<div id="summary"></div><div role="status" id="finder"></div><div role="status" id="notice"></div>
<details><summary>本机目录与云端空间</summary>
<label>共享目录（更换时选择空目录，原文件留在原处）<input class="grow" size="60" id="root"></label>
<div class="row"><label>自动同步至多 <input type="number" min="0" id="light" style="width:6em"> MB 的文件</label>
<label>缓存目标 <input type="number" min="0" id="cache" style="width:6em"> MB</label></div>
<div>常驻项目</div><div id="projects" class="row"></div>
<label>云端方案 <select id="plan"></select></label>
<small>按需中转只在请求文件时上传。切换到持久云盘或自带桶后，本机会同步已有文件。唯一副本不会自动释放。</small>
<p><button id="apply" class="primary">保存设置</button> <button id="historyFiles" hidden>历史公司资料</button></p></details>
<details><summary>项目授权</summary>
<div class="row"><input id="who" placeholder="使用者名称，如 Muse"><select id="project"></select>
<input id="prefix" placeholder="子目录，留空为整个项目"></div>
<div class="row"><label><input id="write" type="checkbox"> 允许写入</label>
<label>累计 <input id="bytes" type="number" min="1" value="100" style="width:6em"> MB</label>
<label>有效 <input id="minutes" type="number" min="1" max="1440" value="30" style="width:5em"> 分钟</label>
<button id="issue">生成短期授权</button></div>
<div id="token"></div><div id="grants"></div></details>
<section><header><div class="row"><button id="live">文件</button><button id="trash">回收站 · 30 天</button></div>
<select id="folder" aria-label="文件夹"></select><input id="search" type="search" placeholder="筛选项目或文件"></header>
<div class="row"><input id="path" placeholder="项目名/文件名" class="grow"><label class="upload"><input type="file" id="upload"><span id="chosen">选择本机文件</span></label><button class="primary" id="add">添加文件</button></div>
<p id="count"></p><div id="files"></div></section>
</main><script type="module" src="/page.js"></script></html>`

function client() {
  const $=id=>document.getElementById(id)
  const code=location.hash.slice(1)||sessionStorage.getItem('access')
  if(code)sessionStorage.setItem('access',code)
  history.replaceState(null,'','/')
  const headers={authorization:'Bearer '+code}
  const mb=1024*1024
  let tree,trash=false
  const size=n=>n<1024?n+' B':n<mb?Math.ceil(n/1024)+' KB':(n/mb).toFixed(1)+' MB'
  function run(fn){return async()=>{ $('notice').textContent=''; try {await fn()} catch(e){$('notice').textContent=e.message} }}
  async function request(url,options={}) {
    const response=await fetch('/storage/'+url,{...options,headers:{...headers,...options.headers}})
    if (!response.ok) throw Error('操作未完成，请核对文件版本、权限、配额或重新从客户端打开')
    return response
  }
  const action=async(op,data)=> (await request(op,{method:'POST',body:JSON.stringify(data)})).json()
  const node=(tag,text,cls='')=>{const el=document.createElement(tag);el.textContent=text;el.className=cls;return el}
  const button=(title,fn)=>{const el=node('button',title);el.onclick=run(fn);return el}
  const file=path=>'file/'+path.split('/').map(encodeURIComponent).join('/')
  function render() {
    $('files').replaceChildren()
    const list=tree.items.filter(e=>!!e.deletedAt===trash)
    const folders=new Set([''])
    for(const e of list) {
      const parts=e.path.split('/')
      parts.pop()
      while(parts.length){folders.add(parts.join('/')+'/');parts.pop()}
    }
    const selected=$('folder').value
    $('folder').replaceChildren(...[...folders].sort().map(key=>new Option(key||'全部文件夹',key,false,key===selected)))
    const items=list.filter(e=>e.path.startsWith($('folder').value) && e.path.includes($('search').value))
    $('count').textContent=items.length+' 个文件'
    for(const e of items) {
      const row=node('div','','file row'), key=e.path
      const edit=async(action,to)=>{await requestEdit({action,path:key,baseRev:e.rev,to});await reload()}
      const fixed=e.pin.includes(tree.device)
      row.append(node('span',key,'grow'),node('small',size(e.size)+' · '+(trash?'已移入回收站':fixed?'已常驻':e.replicas.includes(tree.device)?'本机可用':'按需获取')))
      if (trash) row.append(button('恢复',()=>edit('restore')))
      else row.append(button('下载',async()=>{
        const a=document.createElement('a')
        a.href=URL.createObjectURL(await (await request(file(key))).blob());a.download=key.split('/').pop();a.click()
        setTimeout(()=>URL.revokeObjectURL(a.href),60000)
      }),button(fixed?'取消常驻':'常驻',()=>edit(fixed?'unpin':'pin')),
      button('移动',()=>{const to=prompt('新的项目与文件路径',key);if(to && to!==key)return edit('move',to)}),
      button('移入回收站',()=>{if(confirm('将「'+key+'」移入回收站？其他电脑也会同步这一变化。'))return edit('delete')}))
      $('files').append(row)
    }
  }
  const requestEdit=data=>action('edit',data)
  async function grants(){
    $('grants').replaceChildren()
    for(const g of await action('grants',{})){
      const row=node('div','','row file')
      row.append(node('span',g.name+' · '+g.allowedPrefixes.join('、')+' · '+(g.write?'读写':'只读')+' · '+size(g.used)+' / '+size(g.maxBytes)+' · '+new Date(g.expiresAt).toLocaleString()+' 到期','grow'),
        button('撤销',async()=>{await action('revoke',{id:g.id});$('token').textContent='';await grants()}))
      $('grants').append(row)
    }
  }
  async function reload(config=false) {
    tree=await (await request('tree')).json()
    $('directory').hidden=!tree.canOpen
    $('historyFiles').hidden=!tree.hasHistory
    $('finder').textContent=({
      starting:'正在连接 Finder…',
      ready:'Finder 已启用按需下载。',
      disabled:'Finder 同步未启用。请在系统设置的“登录项与扩展”中找到文件提供程序，开启“灵栖共享存储”。普通同步目录仍可使用。',
      unavailable:'Finder 暂时无法连接。请先使用普通同步目录，检查系统扩展设置后重新打开灵栖。'
    })[tree.provider]||''
    $('summary').textContent=(tree.error||'已连接')+' · '+(tree.settings.defaultRoot?'默认共享目录':tree.settings.root)
    render()
    if(!config)return
    const s=tree.settings
    $('root').placeholder='默认共享目录';$('root').value=s.defaultRoot?'':s.root;$('light').value=s.lightBytes/mb;$('cache').value=s.cacheBytes/mb
    $('plan').replaceChildren();$('projects').replaceChildren();$('project').replaceChildren()
    const names={bridge:'免费按需中转',paid:'付费持久云盘',byo:'自带存储桶'}
    for(const id of Object.keys(names)){
      const plan=tree.plans.find(p=>p.id===id)
      const option=new Option(names[id]+(plan?' · '+size(plan.used)+' / '+size(plan.quotaBytes):id==='bridge'?' · 仅设备直连':' · 未开通'),id)
      option.disabled=!plan&&id!=='bridge';$('plan').add(option)
    }
    $('plan').value=tree.tier
    for(const project of new Set(tree.items.map(e=>e.path.split('/')[0]))){
      const label=node('label',project), box=document.createElement('input')
      box.type='checkbox';box.value=project;box.checked=s.projects.includes(project);label.prepend(box);$('projects').append(label)
      $('project').add(new Option(project,project))
    }
    await grants()
  }
  $('directory').onclick=run(()=>action('folder',{}))
  $('historyFiles').onclick=run(()=>action('history',{}))
  $('apply').onclick=run(async()=>{
    await action('configure',{root:$('root').value,lightBytes:+$('light').value*mb,cacheBytes:+$('cache').value*mb,
      tier:$('plan').value,projects:[...$('projects').querySelectorAll(':checked')].map(x=>x.value)})
    await reload(true)
  })
  $('issue').onclick=run(async()=>{
    const workspaceId=$('project').value,sub=$('prefix').value.trim()
    const g=await action('grant',{workspaceId,allowedPrefixes:[workspaceId+(sub?'/'+sub:'')],name:$('who').value,write:$('write').checked,
      maxBytes:+$('bytes').value*mb,expiresAt:Date.now()+$('minutes').value*60000})
    $('token').textContent='仅显示一次，请交给获准使用者。 '+g.token
    await grants()
  })
  $('add').onclick=run(async()=>{
    const body=$('upload').files[0]
    if(!body)throw Error('请选择文件')
    await request(file($('path').value),{method:'PUT',headers:{'x-base-rev':'0'},body})
    await reload(true)
  })
  $('live').onclick=()=>{trash=false;render()};$('trash').onclick=()=>{trash=true;render()}
  $('upload').onchange=()=>{$('chosen').textContent=$('upload').files[0]?.name||'选择本机文件'}
  $('folder').onchange=render
  $('search').oninput=render;$('refresh').onclick=run(()=>reload(true))
  run(async()=>{await reload(true);const reader=(await request('events')).body.getReader()
    while(!(await reader.read()).done)await reload()})()
}
export const pageScript='('+client.toString()+')()'
