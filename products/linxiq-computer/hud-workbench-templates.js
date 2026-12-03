const node = (id, type, props = {}, children) => ({ id, type, props, ...(children ? { children } : {}) })
const workbench = (title, children) => ({
  version: 1, slot: 'workbench', title,
  root: node('bench', 'JHudFrameCard', { frameStyle: 'Alpha' }, children),
})

/** Ready-to-edit data trees for Agents. Values here are examples, not runtime measurements. */
export const workbenchTemplates = {
  'task-overview': {
    description: '用指标、进度、趋势和台账展示一项任务。',
    tree: workbench('素材归档 · 示例', [
      node('goal', 'heading', { text: '把旅行素材按拍摄日期归档' }),
      node('metrics', 'grid', { columns: 3 }, [
        node('done', 'JStatCard', { title: '已归档', value: '128', state: 'success' }),
        node('review', 'JStatCard', { title: '待复核', value: '6', state: 'warning' }),
        node('progress', 'JStatCard', { title: '整体进度', value: '64%', barValue: 64 }),
      ]),
      node('charts', 'grid', { columns: 2 }, [
        node('trend', 'JLineChart', {
          data: [{ label: '读取', value: 15 }, { label: '整理', value: 43 }, { label: '归档', value: 64 }], showArea: true, showDots: true,
        }),
        node('distribution', 'JDonutChart', {
          data: [{ label: '已完成', value: 128 }, { label: '待处理', value: 72 }], centerValue: '200', centerLabel: '素材', showLegend: true,
        }),
      ]),
      node('batches', 'JTable', {
        columns: [{ key: 'batch', label: '批次' }, { key: 'count', label: '数量' }, { key: 'state', label: '状态', isBadge: true }],
        rows: [{ batch: '海岸', count: 48, state: 'success' }, { batch: '森林', count: 33, state: 'active' }], stateColumn: 'state',
      }),
    ]),
  },
  'file-review': {
    description: '并排展示同名素材的差异、复核说明和业务操作。',
    tree: workbench('同名素材复核 · 示例', [
      node('prompt', 'notice', { title: '发现两份 海岸_01.jpg', detail: '检查原图与导出版本，选择归档方式。', state: 'warning' }),
      node('versions', 'grid', { columns: 2 }, [
        node('original', 'JStatCard', { title: '原图', value: '6000 × 4000' }),
        node('candidate', 'JStatCard', { title: '导出版本', value: '1920 × 1280' }),
      ]),
      node('path', 'diff', { before: '海岸_01.jpg', after: '旅行素材 / 12月 / 海岸_01.jpg' }),
      node('settings', 'row', {}, [
        node('sameBatch', 'checkbox', { label: '应用到同组文件' }),
        node('naming', 'select', { label: '命名规则', options: ['保留原名', '追加版本号'], value: '追加版本号' }),
      ]),
      node('decisions', 'row', {}, [
        node('keep', 'button', { label: '保留两份', action: 'keep_both', group: 'review', primary: true }),
        node('skip', 'button', { label: '跳过', action: 'skip', group: 'review' }),
      ]),
    ]),
  },
  'batch-health': {
    description: '用最近的里程碑和质量矩阵查看批量任务，重试动作由 Agent 接收。',
    tree: workbench('批量转换 · 示例', [
      node('summary', 'JDataRow', { label: '素材转换', value: '26 / 30', barPercent: 87, state: 'processing' }),
      node('activity', 'JActivityFeed', { showTime: true, showSource: true, items: [
        { id: 'prepare', time: '14:21', source: '图片转换', level: 'success', message: '已核对 30 个输入文件' },
        { id: 'validate', time: '14:23', source: '质量检查', level: 'warning', message: '4 个文件等待重试' },
      ] }),
      node('matrix', 'JHeatmap', { title: '最近三个批次完成率', showValue: true, data: [
        [{ value: 100 }, { value: 100 }, { value: 75 }],
        [{ value: 100 }, { value: 82 }, { value: 67 }],
      ] }),
      node('retry', 'button', { label: '重试失败项目', action: 'retry_failed', primary: true }),
    ]),
  },
}
