/** The live preview of this computer's desktop (Cua): frames, and a person's input while they hold the screen. */
import { desktopAction } from '../../../core/sdk/desktop/index.js'
import { managedDeviceDrivers } from './drivers.js'
import { randomUUID } from 'node:crypto'

const point = (request, key) => {
  const value = request[key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('坐标必须位于当前画面内。')
  return value
}
const desktopActions = ['click', 'double_click', 'right_click', 'drag', 'scroll', 'key', 'text']
export function desktopPreview(device) {
  const settings = device.desktop || {}, session = `preview-${randomUUID()}`
  const params = { session, sdk: settings.sdk || process.env.DSH_CUA_SDK || managedDeviceDrivers().desktop || undefined,
    environment: Object.fromEntries(Object.entries({ DISPLAY: settings.display, XAUTHORITY: settings.xAuthority, DBUS_SESSION_BUS_ADDRESS: settings.dbus }).filter(([, value]) => value)), timeoutMs: 15_000 }
  const call = async (tool, args) => {
    const result = await desktopAction({ ...params, action: 'call', driverTool: tool, driverArgs: { session, ...args } })
    if (!result.ok) throw new Error(result.text || 'Cua 操作失败；请确认设备已安装驱动并有图形桌面。')
    return result
  }
  return { name: device.local ? '本机' : device.name, kind: 'computer', actions: desktopActions, version: device.revision,
    close() { void call('end_session', {}).catch(() => {}) },
    async capture() {
      const result = await call('get_desktop_state', { max_image_dimension: 1600 }), data = result.data, image = result.images?.[0]
      if (!image || !data?.capture_id) throw new Error('Cua 未返回桌面画面；请确认图形会话可用。')
      return { bytes: Buffer.from(image.dataBase64, 'base64'), mimeType: image.mimeType, width: data.screenshot_width, height: data.screenshot_height,
        rotation: 0, nativeId: data.capture_id, control: true }
    },
    // Serialized by the preview manager; who may send input is decided by the screen control.
    async control(request, frame) {
      {
        const common = { scope: 'desktop', delivery_mode: 'foreground' }
        let tool = request.action, args = { ...common }
        if (['click', 'double_click', 'right_click'].includes(tool)) { args.capture_id = frame.nativeId; args.x = Math.round(point(request, 'x') * (frame.width - 1)); args.y = Math.round(point(request, 'y') * (frame.height - 1)) }
        else if (tool === 'drag') {
          args = { ...common, from_x: Math.round(point(request, 'x') * (frame.width - 1)), from_y: Math.round(point(request, 'y') * (frame.height - 1)), to_x: Math.round(point(request, 'x2') * (frame.width - 1)), to_y: Math.round(point(request, 'y2') * (frame.height - 1)), steps: 20 }
        } else if (tool === 'text') {
          if (typeof request.text !== 'string' || !request.text.length || request.text.length > 4096) throw new Error('请输入 1–4096 字符。')
          tool = 'type_text'; args.text = request.text
        } else if (tool === 'key') {
          if (typeof request.key !== 'string' || !request.key.length || request.key.length > 80 || /[\x00-\x1f]/.test(request.key)) throw new Error('无效按键。')
          const keys = request.key.split('+'); tool = keys.length > 1 ? 'hotkey' : 'press_key'; if (keys.length > 1) args.keys = keys; else args.key = request.key
        } else if (tool === 'scroll') {
          if (!['up', 'down', 'left', 'right'].includes(request.direction)) throw new Error('无效滚动方向。')
          args.direction = request.direction; args.amount = 3; args.by = 'line'; args.x = Math.round(frame.width / 2); args.y = Math.round(frame.height / 2)
        }
        const result = await call(tool, args)
        return { status: 'executed', confirmation: 'driver', detail: result.data }
      }
    } }
}
