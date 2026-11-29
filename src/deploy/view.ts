import type { ReleasePhase, DeploymentStepName, DeploymentStep } from './types.js';

export const RELEASE_LABEL: Record<ReleasePhase, string> = { preparing: '准备发布', ready: '预览已准备，尚未发布', publishing: '发布中',
  'rolling-back': '回退中', reconciling: '核对线上状态', completed: '已完成', failed: '失败', cancelled: '已取消', unconfirmed: '结果未确认' };
export const STEP_LABEL: Record<DeploymentStepName, string> = { build: '本地构建', verify: '本地检查', connect: '远端发布锁与目录', upload: '上传产物',
  checksum: '远端产物校验', migration: '数据库迁移', deploy: '部署脚本', activate: '切换应用版本', start: '启动应用', health: '健康检查',
  probe: '核对线上状态', rollback: '回退脚本', unlock: '释放发布锁' };
export const STEP_STATE_LABEL: Record<DeploymentStep['state'], string> = { running: '执行中', passed: '通过', failed: '失败',
  cancelled: '已取消', unknown: '结果未确认', 'not-run': '未执行' };
export const DEPLOY_ACTION_LABEL = { prepare: '准备发布预览', publish: '发布这个预览', rollback: '回退上一应用版本', reconcile: '核对线上状态',
  cancel: '取消部署任务', resume: '继续未完成步骤', abandon: '停止恢复并释放本次锁' } as const;
