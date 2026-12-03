const kindSchema = (type, properties, required) => ({
  type: 'object',
  additionalProperties: false,
  required: ['type', 'version', 'props'],
  properties: {
    type: { const: type },
    version: { const: 1 },
    props: { type: 'object', additionalProperties: false, properties, required },
  },
})
const title = { type: 'string', minLength: 1, maxLength: 80 }
const detail = { type: 'string', maxLength: 240 }
export const jarvisComponentSchema = {
  description: 'Jarvis UI components rendered in the Windows HUD. Update the same id with new props.',
  oneOf: [
    kindSchema('jarvis.progress', { title, detail, progress: { type: 'integer', minimum: 0, maximum: 100 }, variant: { enum: ['bar', 'ticks'] } }, ['title', 'progress']),
    kindSchema('jarvis.confirm', { title, detail }, ['title']),
    kindSchema('jarvis.notice', { title, detail, state: { enum: ['active', 'success', 'warning', 'error'] } }, ['title']),
  ],
}

function hasOnly(value, allowed) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => allowed.includes(key))
}
function literal(value, max, field, optional = false) {
  if (optional && value === undefined) return ''
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > max || value.includes('@{')) {
    throw new Error('无效的 JARVIS 卡片字段 ' + field)
  }
  return value
}
export function validateJarvisComponent(component) {
  if (!hasOnly(component, ['type', 'version', 'props']) || component.version !== 1 ||
      !['jarvis.progress', 'jarvis.confirm', 'jarvis.notice'].includes(component.type)) {
    throw new Error('仅支持 jarvis.progress、jarvis.confirm 和 jarvis.notice 的版本 1')
  }
  const isProgress = component.type === 'jarvis.progress'
  const props = component.props
  const isNotice = component.type === 'jarvis.notice'
  const allowed = isProgress ? ['title', 'detail', 'progress', 'variant'] : isNotice ? ['title', 'detail', 'state'] : ['title', 'detail']
  if (!hasOnly(props, allowed)) {
    throw new Error('无效的 JARVIS 卡片属性')
  }
  const heading = literal(props.title, 80, 'title')
  const description = literal(props.detail, 240, 'detail', true)
  if (isProgress && (!Number.isInteger(props.progress) || props.progress < 0 || props.progress > 100)) {
    throw new Error('JARVIS 进度必须是 0 到 100 的整数')
  }
  if (isProgress && props.variant !== undefined && !['bar', 'ticks'].includes(props.variant)) throw new Error('无效的 JARVIS 进度样式')
  if (isNotice && props.state !== undefined && !['active', 'success', 'warning', 'error'].includes(props.state)) throw new Error('无效的 JARVIS 提示状态')
  return { type: component.type, title: heading, detail: description, progress: isProgress ? props.progress : null,
    ...(isProgress ? { variant: props.variant ?? 'bar' } : {}), ...(isNotice ? { state: props.state ?? 'active' } : {}) }
}
