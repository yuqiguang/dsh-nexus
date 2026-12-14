import { useEffect, useRef, useState } from 'react';
import type { DeploymentAction, DeploymentActionInput, DeploymentActionResult, DeploymentTarget, DeploymentTargetConfig, DeploymentView } from '../deploy/types.js';
import { DEPLOY_ACTION_LABEL, RELEASE_LABEL, STEP_LABEL, STEP_STATE_LABEL } from '../deploy/view.js';

export type DeploymentApi = <T>(method: string, payload: unknown, signal?: AbortSignal) => Promise<T>;
export const deploymentApi: DeploymentApi = async (method, payload, signal) => {
  const rpcId = crypto.randomUUID();
  const response = await fetch(`/api/nexus-deployments/${method}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
  if (response.status === 401) throw new Error('session_expired');
  if (!response.ok) throw new Error('connection_failed');
  const message = await response.json();
  if (message.rpcId !== rpcId || !message.result?.ok) throw new Error(message.result?.error?.code ?? 'connection_failed');
  return message.result.value;
};
const failures: Record<string, string> = { session_expired: '登录已过期，请刷新页面后读取原操作回执。', deployment_source_not_found: '源任务不存在或所属会话已变化。',
  deployment_scope_changed: '任务的项目目录或所属会话已变化，请刷新后核对。', deployment_target_changed: '目标配置已变化，请重新读取后编辑。',
  deployment_target_busy: '目标仍有未结束或未确认的发布，请先核对对应记录。', deployment_action_id_reused: '操作编号已经用于其他参数，请读取原回执。',
  deployment_action_not_found: '尚未找到原操作回执，请核对最近操作和发布记录。', configuration_failed: '配置未保存，请核对 SSH 地址、绝对路径、产物清单及必填命令。' };
const explain = (error: unknown) => failures[(error as Error).message] ?? '连接未确认，请稍后读取状态。';
const active = (phase: string) => ['preparing', 'publishing', 'rolling-back', 'reconciling'].includes(phase);
const lines = (value: string) => value.split('\n').map(line => line.trim()).filter(Boolean);
interface TargetDraft { id: string; revision: number; name: string; host: string; user: string; port: string; configFile: string; root: string;
  artifacts: string; build: string; verify: string; deploy: string; start: string; health: string; rollback: string; migration: string; recovery: string; minutes: string }
const draftOf = (target?: DeploymentTarget): TargetDraft => ({ id: target?.id ?? `dt-${crypto.randomUUID()}`, revision: target?.revision ?? 0,
  name: target?.config.name ?? '', host: target?.config.sshHost ?? '', user: target?.config.sshUser ?? '', port: String(target?.config.sshPort ?? 22),
  configFile: target?.config.sshConfigFile ?? '', root: target?.config.remoteRoot ?? '/srv/my-app', artifacts: target?.config.artifacts.join('\n') ?? 'dist',
  build: target?.config.buildCommand ?? '', verify: target?.config.verifyCommands.join('\n') ?? '', deploy: target?.config.deployCommand ?? '',
  start: target?.config.startCommand ?? '', health: target?.config.healthCommand ?? '', rollback: target?.config.rollbackCommand ?? '',
  migration: target?.config.migration?.command ?? '', recovery: target?.config.migration?.recovery ?? '', minutes: String(target?.config.stageMinutes ?? 10) });

/** Every mutation has a stable operation id; a lost connection only enables querying that receipt. */
export function ProjectDeployments({ sourceTaskId, ownerSession, api = deploymentApi }: { sourceTaskId: string; ownerSession: string; api?: DeploymentApi }) {
  const [view, setView] = useState<DeploymentView>();
  const [error, setError] = useState('');
  const [targetId, setTargetId] = useState('');
  const [releaseId, setReleaseId] = useState('');
  const [draft, setDraft] = useState<TargetDraft>();
  const [choice, setChoice] = useState<DeploymentAction>();
  const [migrationRecovered, setMigrationRecovered] = useState(false);
  const [result, setResult] = useState<DeploymentActionResult>();
  const [uncertain, setUncertain] = useState<DeploymentActionInput>();
  const [busy, setBusy] = useState(false);
  const [logs, setLogs] = useState('');
  const [refresh, setRefresh] = useState(0);
  const pending = useRef(false), mounted = useRef(true), controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; controller.current?.abort(); }; }, []);
  useEffect(() => {
    const abort = new AbortController(); let reading = false;
    const load = async () => {
      if (reading || pending.current) return; reading = true;
      try {
        const next = await api<DeploymentView>('get', { sourceTaskId, ownerSession }, abort.signal);
        if (!abort.signal.aborted) { setView(next); setError(''); setTargetId(current => current || next.targets[0]?.id || ''); }
      } catch (failure) { if (!abort.signal.aborted) setError(explain(failure)); }
      finally { reading = false; }
    };
    void load(); const timer = setInterval(() => { void load(); }, 3000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [sourceTaskId, ownerSession, api, refresh]);
  const update = () => setRefresh(value => value + 1);
  const target = view?.targets.find(row => row.id === targetId);
  const release = view?.releases.find(row => row.id === releaseId) ?? view?.releases.find(row => row.sourceTaskId === sourceTaskId);
  const blocked = busy || !!uncertain;
  const uncertainRelease = uncertain && view?.releases.find(row => row.ownerSession === uncertain.ownerSession && row.sourceTaskId === uncertain.sourceTaskId
    && (row.id === (result?.releaseId ?? uncertain.releaseId) || row.jobRequestId === uncertain.requestId));
  const submit = async (action: DeploymentAction) => {
    if (!view || pending.current || uncertain && (action !== 'reconcile' || !uncertainRelease || active(uncertainRelease.phase))
      || action === 'prepare' && (!target || !view.task.sourceSha256)) return;
    const selected = action === 'reconcile' && uncertainRelease ? uncertainRelease : release;
    const input: DeploymentActionInput = action === 'prepare' ? { action, requestId: crypto.randomUUID(), sourceTaskId: view.task.id,
      ownerSession: view.task.ownerSession, cwd: view.task.cwd, workspace: view.task.workspace, sourceSha256: view.task.sourceSha256!, targetId: target!.id, targetRevision: target!.revision }
      : { action, requestId: crypto.randomUUID(), sourceTaskId: selected!.sourceTaskId, ownerSession: selected!.ownerSession,
        cwd: selected!.cwd, workspace: selected!.workspace, sourceSha256: selected!.sourceRevision.sha256, targetId: selected!.target.id, targetRevision: selected!.target.revision,
        releaseId: selected!.id, releaseRevision: selected!.revision, jobId: selected!.jobId, jobRequestId: selected!.jobRequestId, ...(selected!.previewHash ? { previewHash: selected!.previewHash } : {}),
        ...(selected!.reconciliation ? { reconciliationHash: selected!.reconciliation.hash } : {}), ...(migrationRecovered ? { migrationRecovered: true } : {}) };
    pending.current = true; setBusy(true); setResult(undefined); setError(''); controller.current = new AbortController();
    try {
      const next = await api<DeploymentActionResult>('action', input, controller.current.signal);
      if (!mounted.current) return;
      if (next.requestId !== input.requestId || next.sourceTaskId !== input.sourceTaskId || next.ownerSession !== input.ownerSession || next.action !== input.action) throw new Error('connection_failed');
      setResult(next); setUncertain(next.unconfirmed ? input : undefined); setChoice(undefined); if (next.releaseId) setReleaseId(next.releaseId); update();
    } catch (failure) {
      if (mounted.current) { setUncertain(input); setChoice(undefined); setError(`${explain(failure)} 发布请求可能已被受理，请查询这个操作的原回执。`); update(); }
    } finally { pending.current = false; if (mounted.current) setBusy(false); }
  };
  const receipt = async (input: Pick<DeploymentActionInput, 'sourceTaskId' | 'ownerSession' | 'requestId' | 'action'> | undefined = uncertain) => {
    if (!input || pending.current) return;
    pending.current = true; setBusy(true); controller.current = new AbortController();
    try {
      const next = await api<DeploymentActionResult>('action-receipt', { sourceTaskId: input.sourceTaskId, ownerSession: input.ownerSession, requestId: input.requestId }, controller.current.signal);
      if (!mounted.current) return;
      if (next.requestId !== input.requestId || next.sourceTaskId !== input.sourceTaskId || next.ownerSession !== input.ownerSession || next.action !== input.action) throw new Error('connection_failed');
      setResult(next); if (next.releaseId) setReleaseId(next.releaseId); if (!next.unconfirmed) { setUncertain(undefined); setError(''); } update();
    } catch (failure) { if (mounted.current) setError(explain(failure)); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  };
  const save = async () => {
    if (!draft || !view || pending.current) return;
    pending.current = true; setBusy(true); setError(''); controller.current = new AbortController();
    const config: DeploymentTargetConfig = { name: draft.name.trim(), sshHost: draft.host.trim(), sshPort: Number(draft.port), remoteRoot: draft.root.trim(),
      artifacts: lines(draft.artifacts), verifyCommands: lines(draft.verify), deployCommand: draft.deploy.trim(), healthCommand: draft.health.trim(), stageMinutes: Number(draft.minutes),
      ...(draft.user.trim() ? { sshUser: draft.user.trim() } : {}), ...(draft.configFile.trim() ? { sshConfigFile: draft.configFile.trim() } : {}),
      ...(draft.build.trim() ? { buildCommand: draft.build.trim() } : {}), ...(draft.start.trim() ? { startCommand: draft.start.trim() } : {}),
      ...(draft.rollback.trim() ? { rollbackCommand: draft.rollback.trim() } : {}), ...(draft.migration.trim() ? { migration: { command: draft.migration.trim(), recovery: draft.recovery.trim() } } : {}) };
    try {
      const next = await api<DeploymentView>('save-target', { sourceTaskId, ownerSession, cwd: view.task.cwd, workspace: view.task.workspace,
        targetId: draft.id, targetRevision: draft.revision, config }, controller.current.signal);
      if (mounted.current) { setView(next); setTargetId(draft.id); setDraft(undefined); }
    } catch (failure) { if (mounted.current) { setError(explain(failure)); update(); } }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  };
  const readLogs = async () => {
    if (!release || pending.current) return;
    pending.current = true; setBusy(true);
    try { const next = await api<{ output: string; lossy: boolean }>('logs', { sourceTaskId: release.sourceTaskId, ownerSession: release.ownerSession, releaseId: release.id });
      if (mounted.current) setLogs((next.lossy ? '较早的运行日志已省略。\n' : '') + next.output); }
    catch (failure) { if (mounted.current) setError(explain(failure)); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  };
  if (!view) return <section className="nexus-deployments" aria-label="项目部署"><strong>项目部署</strong><p>{error || '正在读取项目部署配置…'}</p>
    {error && <button type="button" onClick={update}>重新读取</button>}</section>;
  const online = release ? view.online.find(row => row.targetId === release.target.id && row.targetRevision === release.target.revision)
    : view.online.find(row => row.targetId === targetId && row.targetRevision === target?.revision);
  const choosing = (action: DeploymentAction) => { setChoice(action); setMigrationRecovered(false); setResult(undefined); };
  const field = (key: keyof TargetDraft, label: string, required = false, multiline = false) => <label key={key}>{label}{multiline
    ? <textarea value={String(draft![key])} required={required} disabled={busy} onChange={event => setDraft(row => row && { ...row, [key]: event.target.value })} />
    : <input value={String(draft![key])} required={required} disabled={busy} onChange={event => setDraft(row => row && { ...row, [key]: event.target.value })} />}</label>;
  const canResume = !!release?.reconciliation && !release.reconciliation.running.length && release.remoteStarted
    && (!release.reconciliation.done.includes('health') || release.reconciliation.health === 'passed') && ['failed', 'unconfirmed'].includes(release.phase);
  const canAbandon = !!release?.reconciliation && release.remoteStarted && !release.reconciliation.running.some(row => row.liveness !== 'stale')
    && release.reconciliation.active?.releaseId !== (release.rollbackTarget?.releaseId ?? release.id) && ['failed', 'unconfirmed'].includes(release.phase);
  return <section className="nexus-deployments" aria-label="项目部署"><h4>项目部署</h4>
    <p>将这个电脑项目的明确产物发布到 Linux SSH 目标，调用项目已有脚本。Nexus 保留构建、发布和健康检查记录。</p>
    <p className="nexus-channel-hint">项目：{view.task.cwd}；源任务：{sourceTaskId}。{view.task.reason}</p>
    {error && <p role="alert">{error}</p>}
    <div className="nexus-coder-action-buttons"><label>部署目标 <select aria-label="部署目标" value={targetId} disabled={blocked || !!draft} onChange={event => setTargetId(event.target.value)}>
      {!view.targets.length && <option value="">尚未配置</option>}{view.targets.map(row => <option key={row.id} value={row.id}>{row.config.name} v{row.revision}</option>)}</select></label>
      <button type="button" disabled={blocked} onClick={() => setDraft(draftOf())}>添加部署目标</button>
      {target && <button type="button" disabled={blocked} onClick={() => setDraft(draftOf(target))}>编辑目标</button>}
      <button type="button" disabled={blocked || !!draft || !target || !view.task.canPrepare} onClick={() => { void submit('prepare'); }}>准备发布预览</button></div>
    {draft && <form onSubmit={event => { event.preventDefault(); void save(); }} aria-label="部署目标配置">
      <p>认证沿用本机 SSH 配置。在此填写配置文件的绝对路径和部署目录，远端运行配置由项目脚本独立管理。</p>
      {field('name', '目标名称', true)}{field('host', 'SSH 主机或别名', true)}{field('user', 'SSH 用户（可选）')}{field('port', 'SSH 端口', true)}
      {field('configFile', '本机 SSH 配置文件（绝对路径，可选）')}{field('root', '远端应用目录（Linux 绝对路径）', true)}
      {field('artifacts', '产物清单（项目相对路径，每行一个文件或目录）', true, true)}{field('build', '本地构建命令（可选）', false, true)}
      {field('verify', '额外本地检查（每行一条，可选）', false, true)}{field('deploy', '部署命令（在远端版本目录执行）', true, true)}
      {field('start', '启动命令（切换版本后执行，可选）', false, true)}{field('health', '健康检查命令（退出 0 表示通过）', true, true)}
      {field('rollback', '回退时的项目脚本（可选）', false, true)}{field('migration', '数据库迁移命令（单独声明，可选）', false, true)}
      {field('recovery', '数据库迁移恢复方法（声明迁移时必填）', !!draft.migration.trim(), true)}{field('minutes', '每阶段最长分钟数（1–60）', true)}
      <div className="nexus-coder-action-buttons"><button type="submit" disabled={blocked}>保存目标配置</button><button type="button" disabled={busy} onClick={() => setDraft(undefined)}>返回</button></div>
    </form>}
    {online && <p>最近核对的线上版本：{online.current?.releaseId ?? '无已管理版本'}；健康：{online.health === 'passed' ? '通过' : online.health === 'failed' ? '失败' : '尚未确认'}
      <span className="nexus-channel-hint">（版本核对 {new Date(online.at).toLocaleString('zh-CN', { hour12: false })}{online.healthCheckedAt
        ? `；健康检查 ${new Date(online.healthCheckedAt).toLocaleString('zh-CN', { hour12: false })}` : ''}）</span></p>}
    {!!view.releases.length && <label>发布记录 <select aria-label="发布记录" value={release?.id ?? ''} disabled={blocked} onChange={event => { setReleaseId(event.target.value); setChoice(undefined); setLogs(''); }}>
      {view.releases.map(row => <option key={row.id} value={row.id}>{row.id} · {row.target.config.name} · {RELEASE_LABEL[row.phase]}</option>)}</select></label>}
    {release && <><p><strong>{release.kind === 'rollback' ? '应用回退' : '发布'} {release.id}：{RELEASE_LABEL[release.phase]}</strong></p><p>{release.message}</p>
      <p>目标：{release.target.config.name} · {release.target.config.sshUser ? release.target.config.sshUser + '@' : ''}{release.target.config.sshHost}:{release.target.config.sshPort}{release.target.config.remoteRoot}</p>
      <p className="nexus-channel-hint">源任务 {release.sourceTaskId}；所属会话 {release.ownerSession}；来源 {release.origin === 'channel' ? '手机消息渠道' : release.origin === 'desktop' ? '电脑' : '未记录'}。</p>
      {release.previewHash && <details><summary>发布预览、版本与产物（{release.artifacts.length} 个）</summary>
        <p>源码提交：{release.sourceRevision.head || '未使用 Git'}；分支：{release.sourceRevision.branch ?? '未记录'}。</p><p>源码摘要：<code>{release.sourceRevision.sha256}</code></p>
        <p>预览摘要：<code>{release.previewHash}</code>；产物摘要：<code>{release.artifactsSha256}</code>。</p>
        <p>准备时线上版本：{release.expectedCurrent?.releaseId ?? '无已管理版本'}。{release.rollbackTarget && `回退目标：${release.rollbackTarget.releaseId}。`}</p>
        <p>本地构建：{release.target.config.buildCommand || '使用现有产物'}；额外检查：{release.target.config.verifyCommands.join('；') || '沿用源任务检查'}。</p>
        <p>部署：{release.target.config.deployCommand}；启动：{release.target.config.startCommand || '由项目脚本负责'}；健康：{release.target.config.healthCommand}。</p>
        {release.target.config.migration && <p>迁移：{release.target.config.migration.command}；恢复方法：{release.target.config.migration.recovery}。</p>}
        <ol>{release.artifacts.map(file => <li key={file.path}>{file.path} · {file.size} 字节 · <code>{file.sha256}</code></li>)}</ol>
      </details>}
      <div className="nexus-coder-action-buttons">
        {release.phase === 'ready' && <button type="button" disabled={blocked || !!draft} onClick={() => choosing('publish')}>发布这个预览</button>}
        {active(release.phase) && <button type="button" disabled={blocked} onClick={() => choosing('cancel')}>取消部署任务</button>}
        {!active(release.phase) && <button type="button" disabled={blocked} onClick={() => { void submit('reconcile'); }}>核对线上状态</button>}
        {!active(release.phase) && release.remoteStarted && release.expectedCurrent && <button type="button" disabled={blocked} onClick={() => choosing('rollback')}>回退上一应用版本</button>}
        {canResume && <button type="button" disabled={blocked} onClick={() => choosing('resume')}>继续未完成步骤</button>}
        {canAbandon && <button type="button" disabled={blocked} onClick={() => choosing('abandon')}>停止恢复并释放本次锁</button>}
        <button type="button" disabled={busy} onClick={() => { void readLogs(); }}>读取执行日志</button></div>
      {choice && <form onSubmit={event => { event.preventDefault(); void submit(choice); }} aria-label="确认部署操作"><strong>{DEPLOY_ACTION_LABEL[choice]}</strong>
        <p>目标 {release.target.config.name}；记录 {release.id}；源码 {release.sourceRevision.head || release.sourceRevision.sha256.slice(0, 12)}。</p>
        {choice === 'publish' && <p>将预览中的明确产物上传到独立版本目录，核验摘要后执行部署、切换、启动和健康检查。</p>}
        {choice === 'rollback' && <p>将应用切回 {release.expectedCurrent?.releaseId}，执行已声明的回退、启动及健康检查。数据库恢复按声明的方法单独处理。</p>}
        {choice === 'resume' && <p>先重新核对线上记录，只继续缺少的步骤；此前明确失败的脚本可能再次执行。已完成步骤保留，结束状态未知的步骤继续等待处理。</p>}
        {choice === 'abandon' && <p>确认此发布未激活且没有运行中的步骤后，释放本次发布锁，保留上传文件、应用版本和未知步骤。</p>}
        {choice === 'cancel' && <p>请求停止本机部署命令；已经开始的远端工作需要另行核对线上状态。</p>}
        {release.target.config.migration && (choice === 'rollback' || choice === 'resume') && <label className="nexus-coder-inline"><input type="checkbox" checked={migrationRecovered} disabled={busy}
          onChange={event => setMigrationRecovered(event.target.checked)} />我已核对数据库，并处理需要的迁移恢复：{release.target.config.migration.recovery}</label>}
        <div className="nexus-coder-action-buttons"><button type="submit" disabled={blocked}>确认操作</button><button type="button" disabled={busy} onClick={() => setChoice(undefined)}>返回</button></div>
      </form>}
      {!!release.steps.length && <ol className="nexus-deploy-steps">{release.steps.map((step, index) => <li key={index}><details><summary>{STEP_LABEL[step.name]}：{step.executed ? STEP_STATE_LABEL[step.state] : step.state === 'running' ? '执行或等待审批中' : '未执行'}{step.exitCode !== undefined ? `（退出 ${step.exitCode}）` : ''}</summary>
        <pre>{step.command}</pre><pre>{step.output || step.detail || '尚无输出'}</pre></details></li>)}</ol>}
      {release.reconciliation && <p className="nexus-channel-hint">核对记录：完成步骤 {release.reconciliation.done.map(name => STEP_LABEL[name]).join('、') || '无'}；运行或结束未确认步骤 {release.reconciliation.running.map(row => `${STEP_LABEL[row.name]}（${row.liveness === 'live' ? '运行中' : row.liveness === 'stale' ? '进程已结束，结果未知' : '运行状态未知'}）`).join('、') || '无'}。</p>}
      {release.migrationRecoveryAcknowledgedAt && <p className="nexus-channel-hint">用户已于 {new Date(release.migrationRecoveryAcknowledgedAt).toLocaleString('zh-CN')} 登记数据库恢复已处理；这是用户登记，执行证据在项目记录中查看。</p>}
    </>}
    {logs && <details open><summary>部署执行日志</summary><pre>{logs}</pre></details>}
    {result && <p role={result.ok ? 'status' : 'alert'}>{result.message}</p>}
    {uncertain && <p role="alert">原操作的受理结果尚未确认，请先查询回执或核对对应发布。</p>}
    {uncertain && <button type="button" disabled={busy} onClick={() => { void receipt(); }}>查询原部署操作回执</button>}
    {uncertainRelease && !active(uncertainRelease.phase) && <button type="button" disabled={busy} onClick={() => { void submit('reconcile'); }}>核对原发布的线上状态</button>}
    {!!view.operations.length && <details><summary>最近部署操作回执</summary>{view.operations.map(row => <p key={row.requestId}>{DEPLOY_ACTION_LABEL[row.action]}：{row.result?.message ?? '受理结果尚未确认'}
      <span className="nexus-channel-hint"> · {row.requestId}</span>{!row.result && <button type="button" disabled={busy} onClick={() => { void receipt({ sourceTaskId: row.sourceTaskId,
        ownerSession: row.ownerSession, requestId: row.requestId, action: row.action }); }}>读取回执</button>}</p>)}</details>}
  </section>;
}
