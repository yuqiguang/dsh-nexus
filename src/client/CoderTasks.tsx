import { useEffect, useRef, useState } from 'react';
import type { TaskDetailView } from '../coders/index.js';
import type { TaskAction, TaskActionInput, TaskActionResult } from '../coders/controls.js';
import type { TaskChangesView } from '../coders/task-changes.js';
import { forgeChangesAddress } from '../coders/task-changes-address.js';
import { retryText } from '../coders/retry-view.js';
import { ProjectDeployments, type DeploymentApi } from './Deployments.js';
import type { TranscriptEntry } from '../coders/transcript.js';

/** The right-sidebar resource a coding task opens as. */
export const TASK_RESOURCE = 'dsh-resource://nexus-coder-task/';
// Keep the native saved-tab identity across the package rename; it is not a module name.
export const TASK_TAB_ID = 'nexus-next/coder-task';
export const TASK_TAB_KIND = 'nexus-coder-task';

export const taskAddress = (id: string) => `${TASK_RESOURCE}${id}`;
export const taskIdOf = (address: string) => address.startsWith(TASK_RESOURCE) ? address.slice(TASK_RESOURCE.length).split(/[/?#]/)[0] ?? '' : '';

export type TaskApi = (id: string, brief: boolean, signal?: AbortSignal) => Promise<TaskDetailView>;

export async function taskRpc<T>(method: string, payload: unknown, signal?: AbortSignal, timeout = 30_000): Promise<T> {
  const rpcId = crypto.randomUUID();
  const response = await fetch(`/api/nexus-coder-tasks/${method}`, { method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) });
  if (response.status === 401) throw new Error('session_expired');
  if (!response.ok) throw new Error('connection_failed');
  const message = await response.json();
  if (message.rpcId !== rpcId) throw new Error('connection_failed');
  if (!message.result?.ok) throw new Error(message.result?.error?.code ?? 'connection_failed');
  return message.result.value as T;
}
export const taskApi: TaskApi = (id, brief, signal) => taskRpc('get', { id, brief }, signal);
export type TaskActionApi = (input: TaskActionInput, signal?: AbortSignal) => Promise<TaskActionResult>;
export const taskActionApi: TaskActionApi = (input, signal) => taskRpc('action', input, signal, 120_000);
export type TaskChangesApi = (id: string, signal?: AbortSignal) => Promise<TaskChangesView>;
export const taskChangesApi: TaskChangesApi = (id, signal) => taskRpc('changes', { id }, signal);
export type TaskReceiptApi = (input: Pick<TaskActionInput, 'id' | 'ownerSession' | 'requestId'>, signal?: AbortSignal) => Promise<TaskActionResult>;
export const taskReceiptApi: TaskReceiptApi = (input, signal) => taskRpc('action-receipt', input, signal);

const failures: Record<string, string> = { task_not_found: '这个任务的记录已经不在了。', session_expired: '登录已过期，刷新页面后再看。' };
const explainFailure = (error: unknown) => failures[(error as Error)?.message] ?? '读取任务失败，稍后会重试。';
const actionFailures: Record<string, string> = { task_scope_changed: '原任务归属或目录已变化，请刷新后核对。',
  task_action_busy: '这个任务的另一个操作仍在处理，请稍后核对。', task_action_id_reused: '操作编号已使用，请核对上次回执。',
  task_action_not_found: '暂未找到上次操作回执，请查看所属会话和最新任务。', invalid_request: '操作参数无效，请刷新页面。',
  session_expired: '登录已过期，请刷新页面后核对原任务。' };

const ACTION_LABEL: Record<TaskAction, string> = { cancel: '取消任务', steer: '补充 Codex', resume: '续接任务', retry: '重试任务',
  verify: '仅复验', worktree: '新建工作树会话', 'request-commit': '请求提交', 'request-revert': '请求撤销' };

function TaskActions({ view, api, receiptApi, refresh, openSession, openTask }: { view: TaskDetailView; api: TaskActionApi; receiptApi: TaskReceiptApi;
  refresh(): void; openSession?: (id: string) => void; openTask?: (id: string) => void }) {
  const [choice, setChoice] = useState<TaskAction>();
  const [message, setMessage] = useState('');
  const [commands, setCommands] = useState('');
  const [interrupt, setInterrupt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TaskActionResult>();
  const [uncertain, setUncertain] = useState<TaskActionInput>();
  const controller = useRef<AbortController | undefined>(undefined);
  const pending = useRef(false);
  useEffect(() => () => controller.current?.abort(), []);
  if (!view.controls) return null;
  const actions: TaskAction[] = view.active ? ['cancel', ...(view.coder === 'codex' ? ['steer' as const] : [])]
    : ['resume', ...(view.controls.actions.retry.enabled ? ['retry' as const] : []), 'verify'];
  const submit = async () => {
    if (!choice || uncertain || pending.current || !view.controls?.actions[choice].enabled) return;
    pending.current = true;
    const input: TaskActionInput = { ...view.controls.binding, requestId: crypto.randomUUID(), action: choice,
      ...(message.trim() ? { message: message.trim() } : {}), ...(choice === 'steer' && interrupt ? { interrupt: true } : {}),
      ...(choice === 'verify' && commands.trim() ? { verifyCommands: commands.split('\n').map(line => line.trim()).filter(Boolean) } : {}) };
    controller.current = new AbortController();
    setBusy(true); setResult(undefined); setUncertain(undefined);
    try {
      const next = await api(input, controller.current.signal);
      if (controller.current.signal.aborted) return;
      if (next.requestId !== input.requestId || next.taskId !== input.id || next.action !== input.action) throw new Error('connection_failed');
      setResult(next); setChoice(undefined); setMessage(''); setCommands(''); setInterrupt(false);
      if (next.unconfirmed) setUncertain(input);
      refresh();
    } catch (error) {
      if (controller.current.signal.aborted) return;
      const known = actionFailures[(error as Error).message];
      setChoice(undefined);
      setResult({ requestId: input.requestId, taskId: input.id, action: input.action, ok: false,
        message: known ?? '连接中断，操作结果尚未确认。请查询上次回执或查看所属会话，不要重复提交。' });
      if (!known) setUncertain(input);
    } finally { pending.current = false; if (!controller.current.signal.aborted) setBusy(false); }
  };
  const readReceipt = async () => {
    if (!uncertain || pending.current) return;
    pending.current = true;
    controller.current = new AbortController(); setBusy(true);
    try {
      const next = await receiptApi({ id: uncertain.id, ownerSession: uncertain.ownerSession, requestId: uncertain.requestId }, controller.current.signal);
      if (controller.current.signal.aborted) return;
      if (next.requestId !== uncertain.requestId || next.taskId !== uncertain.id || next.action !== uncertain.action) throw new Error('connection_failed');
      setResult(next); if (!next.unconfirmed) setUncertain(undefined); refresh();
    } catch (error) {
      if (!controller.current.signal.aborted) setResult(current => current && { ...current, message: actionFailures[(error as Error).message] ?? '暂时无法读取回执，请在所属会话核对。' });
    } finally { pending.current = false; if (!controller.current.signal.aborted) setBusy(false); }
  };
  const button = (action: TaskAction) => <button key={action} type="button" disabled={busy || !!uncertain || !view.controls!.actions[action].enabled}
    title={view.controls!.actions[action].reason} onClick={() => { setChoice(action); setResult(undefined); }}>{ACTION_LABEL[action]}</button>;
  const needsMessage = choice === 'steer' || choice === 'resume' || choice === 'retry';
  return <section className="nexus-coder-actions" aria-label="任务操作">
    <div className="nexus-coder-action-buttons">{actions.map(button)}</div>
    {view.active && view.coder !== 'codex' && <p className="nexus-channel-hint">{view.coderName} 需要先停止，再沿原会话续接补充。</p>}
    {!view.active && <div className="nexus-coder-action-buttons">{(['worktree', 'request-commit', 'request-revert'] as TaskAction[]).map(button)}</div>}
    {choice && <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <strong>{ACTION_LABEL[choice]} · {view.id}</strong>
      {choice === 'cancel' && <p>停止这个任务的编码和检查，保留已写入文件及任务记录。</p>}
      {choice === 'worktree' && <p>从成果中的提交新建普通 DSH 会话和工作树；未提交文件留在原目录。请在新会话中安排新的工作。</p>}
      {choice === 'request-commit' && <p>向原会话发出审阅与提交请求，附带任务版本和开始前已有的改动。提交结果在原会话查看。</p>}
      {choice === 'request-revert' && <p>向原会话请求按任务范围制定撤销方案；核对用户已有改动后，由你确认具体操作。</p>}
      {choice !== 'cancel' && choice !== 'worktree' && <label>执行细节{needsMessage ? '（必填）' : '（可选）'}<textarea value={message}
        maxLength={4000} required={needsMessage} disabled={busy} onChange={event => setMessage(event.target.value)} /></label>}
      {needsMessage && <p className="nexus-channel-hint">补充剩余工作与执行细节。目标、约束或验收需要变化时，先在原会话更新说明单。</p>}
      {choice === 'steer' && <label className="nexus-coder-inline"><input type="checkbox" checked={interrupt} disabled={busy || view.status === 'waiting-user'}
        onChange={event => setInterrupt(event.target.checked)} />先打断正在执行的回合</label>}
      {choice === 'verify' && <label>独立验证命令（每行一条；留空保留已有检查）<textarea value={commands} required={view.controls.requiresVerifyCommands}
        disabled={busy} onChange={event => setCommands(event.target.value)} /></label>}
      <div className="nexus-coder-action-buttons"><button type="submit" disabled={busy || !view.controls.actions[choice].enabled}>{busy ? '正在处理…' : '确认操作'}</button>
        <button type="button" disabled={busy} onClick={() => setChoice(undefined)}>返回</button></div>
    </form>}
    {result && <div role={result.ok ? 'status' : 'alert'}><p>{result.message}</p>
      {result.newTaskId && openTask && <button type="button" onClick={() => openTask(result.newTaskId!)}>查看后续任务 {result.newTaskId}</button>}
      {result.newSessionId && openSession && <button type="button" onClick={() => openSession(result.newSessionId!)}>打开新会话</button>}</div>}
    {uncertain && <button type="button" disabled={busy} onClick={() => { void readReceipt(); }}>查询操作回执</button>}
    {!!view.actionReceipts?.length && <details><summary>最近操作回执</summary>{view.actionReceipts.map(receipt => <p key={receipt.requestId}>
      {ACTION_LABEL[receipt.action]}：{receipt.result?.message ?? '尚未确认最终回执，请在所属会话核对。'}{receipt.result?.newTaskId && openTask
        && <button type="button" onClick={() => openTask(receipt.result!.newTaskId!)}>查看 {receipt.result.newTaskId}</button>}</p>)}</details>}
    <p className="nexus-channel-hint">操作属于原会话和目录；原审批在所属会话回答。最后更新：{new Date(view.updatedAt).toLocaleString('zh-CN', { hour12: false })}。</p>
  </section>;
}

function NativeGoal({ view }: { view: TaskDetailView }) {
  const state = view.nativeGoal;
  if (!state) return null;
  const phase = { active: '进行中', paused: '已暂停', blocked: '已阻塞', complete: '已完成' };
  return <section className="nexus-coder-panel-result" aria-label="DSH 原生目标">
    <strong>DSH 原生目标</strong>
    {state.current ? <><p>{state.current.objective}（{phase[state.current.phase]}）</p>
      <p className="nexus-channel-hint">{state.current.id} v{state.current.revision}；目标回合 {state.current.roundsStarted}/{state.current.maxGoalRounds}
        {state.current.activation === 'disarmed' ? '；自动续接当前未激活' : ''}</p>
      {state.current.blockedReason && <p>阻塞原因：{state.current.blockedReason.message}</p>}</>
      : <p>{state.problem ?? (state.available ? '所属会话当前没有原生目标。' : '当前宿主未提供原生目标视图；任务说明单和验收记录仍可查看。')}</p>}
    {state.atDispatch && state.relationship !== 'same' && <p>本任务派发时的原生目标：{state.atDispatch.objective}（{state.atDispatch.id} v{state.atDispatch.revision}）。
      {state.relationship === 'replaced' ? '所属会话已换成另一个目标。' : state.relationship === 'revised' ? '当前目标版本已更新。' : '原目标当前不可用。'}</p>}
    {state.relationship === 'unlinked' && <p className="nexus-channel-hint">这个任务没有保存原生目标关联；编码结果和独立检查保留各自状态。</p>}
  </section>;
}

function ProjectTasks({ view, open }: { view: TaskDetailView; open?: (id: string) => void }) {
  const [scope, setScope] = useState('all');
  const [state, setState] = useState('all');
  const project = view.project;
  if (!project?.tasks.length) return null;
  const goal = project.nativeGoal.current;
  const tasks = project.tasks.filter(task => (scope === 'all' || task.ownerSession === project.ownerSession
    && (scope === 'session' || !!goal && task.nativeGoal?.id === goal.id))
    && (state === 'all' || state === 'active' && task.active || state === 'attention' && (task.status === 'waiting-user' || task.status === 'failed' || task.status === 'interrupted')
      || state === 'finished' && !task.active));
  return <details className="nexus-coder-panel-result"><summary>项目任务（{project.tasks.length}）</summary>
    <p className="nexus-channel-hint">{project.workspace}；每个任务保留自己的所属会话和目标。显示最近 100 项以内的记录。</p>
    <div className="nexus-coder-action-buttons">
      <label>目标范围 <select aria-label="任务目标范围" value={scope} onChange={event => setScope(event.target.value)}>
        <option value="all">全部项目任务</option><option value="session">当前所属会话</option>
        {goal && <option value="goal">当前原生目标（含历史版本）</option>}</select></label>
      <label>任务状态 <select aria-label="任务状态筛选" value={state} onChange={event => setState(event.target.value)}>
        <option value="all">全部状态</option><option value="active">执行或排队中</option><option value="attention">需要处理</option><option value="finished">已结束</option></select></label>
    </div>
    {tasks.length ? <ul>{tasks.map(task => <li key={task.id}>
      {open ? <button type="button" className="nexus-coder-row-open" onClick={() => open(task.id)}>{task.id}</button> : task.id}
      {' '}{task.statusLabel} · {task.description}
      <p className="nexus-channel-hint">{task.ownerSession}；来源：{task.origin === 'channel' ? '手机消息渠道' : task.origin === 'desktop' ? '电脑' : '历史记录未标记'}{task.nativeGoal ? `；原生目标 ${task.nativeGoal.id} v${task.nativeGoal.revision}` : '；未关联原生目标'}
        {task.dependsOn.length ? `；前置任务 ${task.dependsOn.join('、')}` : ''}</p>
      {task.activity && <p>当前：{task.activity}</p>}
      {task.pending && <p>等待你回答：{task.pending}{task.pendingReason ? `；${task.pendingReason}` : ''}</p>}
      {!!task.blockers.length && <p>{task.blockers.join('；')}</p>}
    </li>)}</ul> : <p>这个范围内没有任务。</p>}
  </details>;
}

function Changes({ view, api, open }: { view: TaskDetailView; api: TaskChangesApi; open?: (address: string, params?: { path: string }) => void }) {
  const [checked, setChecked] = useState<TaskChangesView>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => controller.current?.abort(), []);
  const changes = checked ?? view.changes;
  if (!changes) return null;
  const check = async () => {
    if (busy) return;
    controller.current = new AbortController(); setBusy(true); setProblem('');
    try { const next = await api(view.id, controller.current.signal); if (!controller.current.signal.aborted) setChecked(next); }
    catch { if (!controller.current.signal.aborted) setProblem('核对当前版本失败，请稍后重试。'); }
    finally { if (!controller.current.signal.aborted) setBusy(false); }
  };
  return <section className="nexus-coder-panel-result" aria-label="Git 成果">
    <strong>Git 与成果版本</strong>
    <p>{changes.message}</p>
    {changes.repositoryRoot && <p className="nexus-channel-hint">项目：{changes.repositoryRoot}；分支：{changes.branch ?? '分离 HEAD'}</p>}
    {changes.baseCommit && <p className="nexus-channel-hint">开始时提交：<code>{changes.baseCommit}</code></p>}
    {changes.completedCommit && <p className="nexus-channel-hint">检查结束时提交：<code>{changes.completedCommit}</code></p>}
    {changes.fingerprint && <details><summary>成果摘要</summary><code>{changes.fingerprint}</code></details>}
    <div className="nexus-coder-action-buttons"><button type="button" disabled={busy || changes.status === 'not-recorded'} onClick={() => { void check(); }}>{busy ? '正在核对…' : '核对当前版本'}</button>
      {changes.repositoryRoot && changes.forge && open && view.ownerSession && <button type="button" onClick={() => open(forgeChangesAddress(view.ownerSession!))}>打开官方差异视图</button>}</div>
    {changes.repositoryRoot && !changes.forge && <p className="nexus-channel-hint">在插件页启用官方“变更请求与工作树”，可从任务文件进入差异与 PR 审阅。</p>}
    {changes.pullRequests.map(pr => <p key={pr.url}>{changes.forge && open && view.ownerSession
      ? <button type="button" onClick={() => open(forgeChangesAddress(view.ownerSession!, pr.url))}>{pr.title ?? pr.url}</button>
      : <a href={pr.url} target="_blank" rel="noreferrer">{pr.title ?? pr.url}</a>}</p>)}
    {problem && <p role="alert">{problem}</p>}
  </section>;
}

/** The task id `coder_task` printed in its result: "已派发编码任务 ct-xxxxxxxx，…". */
export function dispatchedTaskId(content: readonly unknown[]): string | undefined {
  const text = content.map(block => block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' ? String((block as { text?: unknown }).text ?? '') : '').join('\n');
  return /编码任务 (ct-[0-9a-f]{8})/.exec(text)?.[1];
}

/** Read one task, then again every `interval` while it is active and `live` holds; never two reads at once. */
function useTask(id: string | undefined, brief: boolean, interval: number, live: boolean, api: TaskApi, refresh = 0) {
  const [loaded, setLoaded] = useState<{ id: string; brief: boolean; value: TaskDetailView }>();
  const [failure, setFailure] = useState<{ id: string; brief: boolean; message: string }>();
  useEffect(() => {
    if (!id || !live) return;
    const controller = new AbortController();
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const next = await api(id, brief, controller.signal);
        if (controller.signal.aborted) return;
        setLoaded({ id, brief, value: next });
        setFailure(undefined);
        active = next.active;
      } catch (error) {
        if (controller.signal.aborted) return;
        setFailure({ id, brief, message: explainFailure(error) });
        if ((error as Error)?.message === 'task_not_found') { active = false; setLoaded(undefined); }
      }
      if (active) timer = setTimeout(() => { void load(); }, interval);
    };
    void load();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [id, brief, interval, live, api, refresh]);
  return { view: loaded && loaded.id === id && loaded.brief === brief ? loaded.value : undefined,
    problem: failure && failure.id === id && failure.brief === brief ? failure.message : undefined };
}

const clock = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });

interface RowProps {
  phase: 'preparing' | 'start' | 'result';
  block: { content?: readonly unknown[]; isError?: boolean };
}

/** The `coder_task` row in the chat: which task, how it stands, and the way into its panel. */
export function coderTaskRow(open: (address: string) => void, api: TaskApi = taskApi, live = true) {
  return function CoderTaskRow(props: RowProps) {
    const id = props.phase === 'result' && !props.block.isError ? dispatchedTaskId(props.block.content ?? []) : undefined;
    const { view, problem } = useTask(id, true, 3000, live, api);
    if (props.phase !== 'result') return <div className="nexus-coder-row" data-state="dispatching"><span className="nexus-coder-row-title">正在派发编码任务…</span></div>;
    if (!id) {
      const reason = (props.block.content ?? []).map(block => String((block as { text?: unknown } | null)?.text ?? '')).join(' ').trim();
      return <div className="nexus-coder-row" data-state="error"><span className="nexus-coder-row-title">编码任务没有派发</span>{reason && <span className="nexus-coder-row-detail">{reason}</span>}</div>;
    }
    return (
      <div className="nexus-coder-row" data-state={view?.status ?? 'loading'}>
        <span className="nexus-coder-row-title">{view ? `${view.coderName} 任务` : '编码任务'} {id}</span>
        <span className="nexus-coder-row-status">{view?.statusLabel ?? (live ? '正在读取状态' : '已派发')}</span>
        {problem && <span className="nexus-coder-row-detail">{problem}</span>}
        {view?.activity && <span className="nexus-coder-row-detail">当前：{view.activity}</span>}
        {view?.pending && <span className="nexus-coder-row-detail">等你回答：{view.pending.summary}{view.pending.reason ? `。原因：${view.pending.reason}` : ''}</span>}
        {view?.channelWarning && <span role="alert" className="nexus-coder-row-detail">{view.channelWarning}</span>}
        <button type="button" className="nexus-coder-row-open" onClick={() => open(taskAddress(id))}>查看过程</button>
      </div>
    );
  };
}

const KIND_LABEL: Record<TranscriptEntry['kind'], string> = { user: '输入', message: '说明', reasoning: '思考', command: '命令', edit: '改动', tool: '工具', interrupted: '打断' };

function Entry({ entry }: { entry: TranscriptEntry }) {
  const facts = [entry.exitCode !== undefined ? `退出码 ${entry.exitCode}` : '', entry.durationMs !== undefined ? `${(entry.durationMs / 1000).toFixed(1)} 秒` : '',
    entry.error ? '出错' : ''].filter(Boolean).join('，');
  // Messages are read in full; outputs, thinking and diffs stay folded until asked for.
  const folded = entry.kind === 'command' || entry.kind === 'reasoning' || entry.kind === 'edit' || entry.kind === 'tool';
  return (
    <li className="nexus-coder-entry" data-kind={entry.kind}>
      <div className="nexus-coder-entry-head">
        <time>{clock(entry.at)}</time><span className="nexus-coder-entry-kind">{KIND_LABEL[entry.kind]}</span>
        <span className="nexus-coder-entry-title">{entry.kind === 'message' || entry.kind === 'user' ? '' : entry.title}</span>
        {facts && <span className="nexus-coder-entry-facts">{facts}</span>}
      </div>
      {entry.body && (folded
        ? <details><summary>{entry.kind === 'command' ? '输出' : entry.kind === 'edit' ? '内容' : '展开'}</summary><pre>{entry.body}</pre></details>
        : <p className="nexus-coder-entry-body">{entry.body}</p>)}
    </li>
  );
}

interface PanelProps { useTabInfo: () => { tab: { contentId: string; visible: boolean } } }

/** The right-sidebar body for one coding task: its standing, then its process as the coder logged it. */
export function coderTaskPanel(api: TaskApi = taskApi, openSession?: (id: string) => void, openTask?: (id: string) => void,
  options: { actionApi?: TaskActionApi; receiptApi?: TaskReceiptApi; changesApi?: TaskChangesApi; deploymentApi?: DeploymentApi; openChanges?: (address: string, params?: { path: string }) => void } = {}) {
  return function CoderTaskPanel({ useTabInfo }: PanelProps) {
    const { tab } = useTabInfo();
    const id = taskIdOf(tab.contentId);
    const [refresh, setRefresh] = useState(0);
    const { view, problem } = useTask(id, false, 2000, tab.visible, api, refresh);
    if (!view) return <div className="nexus-coder-panel"><p className="nexus-channel-hint">{problem ?? '正在读取任务…'}</p>
      {problem && <button type="button" onClick={() => setRefresh(value => value + 1)}>重新读取</button>}</div>;
    const entries = view.transcript.entries;
    return (
      <div className="nexus-coder-panel">
        <header>
          <h3>{view.coderName} 任务 {view.id}</h3>
          <span className="nexus-coder-row-status" data-state={view.status}>{view.statusLabel}</span>
        </header>
        <p className="nexus-coder-panel-task">{view.description}</p>
        <p><button type="button" className="nexus-coder-row-open" onClick={() => setRefresh(value => value + 1)}>刷新结果</button></p>
        {view.ownerSession && openSession && <p><button type="button" className="nexus-coder-row-open" onClick={() => openSession(view.ownerSession!)}>回到所属会话</button></p>}
        <TaskActions key={`actions:${view.id}`} view={view} api={options.actionApi ?? taskActionApi} receiptApi={options.receiptApi ?? taskReceiptApi}
          refresh={() => setRefresh(value => value + 1)} openSession={openSession} openTask={openTask} />
        {!view.controls && <p className="nexus-channel-hint">继续修改、取消任务或回答审批，请在任务所属会话中操作。最后更新：{new Date(view.updatedAt).toLocaleString('zh-CN', { hour12: false })}。</p>}
        <NativeGoal view={view} />
        <ProjectTasks key={`project:${view.id}`} view={view} open={openTask} />
        {view.planStep && <p className="nexus-channel-hint">计划步骤：{view.planStep}</p>}
        <p className="nexus-channel-hint">{view.cwd}{view.resumedFrom ? `，续接 ${view.resumedFrom}` : ''}{view.runningFor ? `。${view.runningFor}` : ''}</p>
        {view.brief && <div className="nexus-channel-hint"><p>总体目标：{view.brief.objective}（{view.brief.id} v{view.brief.revision}）</p><p>共同约束：{view.brief.constraints || "无补充"}</p><p>本任务验收项：{view.brief.acceptance.map(item => `${item.id} ${item.text}`).join("；")}</p></div>}
        {!!view.dependsOn?.length && <p className="nexus-channel-hint">前置任务（均需独立验证通过）：{view.dependsOn.join("、")}</p>}
        {view.permissionDescription && <p className="nexus-channel-hint">{view.permissionDescription}</p>}
        {view.retry && <section className="nexus-coder-panel-result" aria-label="请求恢复状态" role="status">
          <strong>{retryText(view.retry)}</strong>
          {view.retry.phase === 'waiting' && view.retry.retryAt !== undefined && <p>预计重试时间：{clock(view.retry.retryAt)}。等待期间可在所属会话取消任务。</p>}
          <p className="nexus-channel-hint">自动续接最多两次，沿用原会话、工作目录和权限；等待计入本次运行时限。额度或认证问题需先处理。</p>
        </section>}
        {view.stopReason && <p className="nexus-coder-panel-pending">{view.stopReason}</p>}
        {view.pending && <p className="nexus-coder-panel-pending">等你回答：{view.pending.summary}（{clock(view.pending.at)} 提出，在聊天里回复）</p>}
        {view.pending?.reason && <p className="nexus-coder-panel-pending">需要你确认的原因：{view.pending.reason}</p>}
        {view.channelWarning && <p role="alert" className="nexus-coder-panel-pending">{view.channelWarning}</p>}
        {view.recovery && <section className="nexus-coder-panel-result" aria-label="恢复建议">
          <strong>{view.recovery.title}</strong>
          <p>{view.recovery.nextStep}</p>
          {view.recovery.context && <p>{view.recovery.context}</p>}
          {view.recovery.blockers.length > 0 && <ul>{view.recovery.blockers.map((line, index) => <li key={index}>{line}</li>)}</ul>}
          {view.recovery.followingTasks.map(task => <p key={task}>{openTask
            ? <button type="button" className="nexus-coder-row-open" onClick={() => openTask(task)}>查看后续任务 {task}</button>
            : `后续任务：${task}`}</p>)}
          <p className="nexus-channel-hint">恢复时仍需检查当前工作区、依赖与审批；一次性授权不会沿用。</p>
        </section>}
        <p className="nexus-channel-hint">升级给你 {view.escalations} 次，常规操作自动放行 {view.autoAllowed} 次{view.decisions.length ? `，决定 ${view.decisions.length} 条` : ''}。</p>
        {view.result && <div className="nexus-coder-panel-result">
          <strong>编码工具报告</strong>
          <p>{view.result.summary || view.result.detail || '（没有文本结果）'}</p>
          {view.result.summary && view.result.detail && <p>执行说明：{view.result.detail}</p>}
          <p className="nexus-channel-hint">改动文件 {view.result.changedFiles.length} 个{view.result.verification === 'passed' && view.result.verifyOk === true ? '，验证通过' : view.result.verification === 'failed' ? '，验证失败' : '，尚未独立验证'}</p>
          {view.result.changedFiles.length > 0 && <ul>{view.result.changedFiles.slice(0, 40).map(file => {
            const path = view.changes?.files.find(item => item.path === file)?.relativePath;
            return <li key={file}>{path && view.changes?.forge && options.openChanges && view.ownerSession
              ? <button type="button" className="nexus-coder-file-link" onClick={() => options.openChanges!(forgeChangesAddress(view.ownerSession!), { path })}>{file}</button> : file}</li>;
          })}</ul>}
          {!!view.result.outsideRoots.length && <p role="alert">发现 {view.result.outsideRoots.length} 项工作区外改动，请先检查改动范围。</p>}
          <h4>独立验证</h4>
          <p className="nexus-channel-hint">以下是自动检查结果，完整要求与用户反馈见“目标与验收”。人工验收仅在你明确要求时进行；没有记录的检查不能视为通过。</p>
          {view.result.verifyChecks?.length ? <ol>{view.result.verifyChecks.map((check, index) => <li key={index}>
            <details><summary>{check.executed ? check.ok ? '通过' : '失败' : '未执行'}：{check.command}</summary><pre>{check.output || '（无输出）'}</pre></details>
          </li>)}</ol> : <p>没有逐条检查记录。</p>}
          {view.result.verifyOutput && <details><summary>验证汇总与原因</summary><pre>{view.result.verifyOutput}</pre></details>}
        </div>}
        {view.diagnostics && <details className="nexus-coder-panel-result"><summary>实际运行诊断</summary>
          {view.diagnostics.platform && <p>{view.diagnostics.platform}；权限：{view.diagnostics.mode}</p>}
          <ul>{view.diagnostics.stages.map(stage => <li key={stage.name}>{stage.name}：{({ passed: '有通过证据', failed: '失败或受阻', waiting: '等待', unknown: '尚未证实', skipped: '未测试' })[stage.state]}；{stage.detail}</li>)}</ul>
          <p>{view.diagnostics.next}</p>
        </details>}
        {view.quality && <section className="nexus-coder-panel-result" aria-label="交付质量">
          <strong>最终改动复核与行为证据</strong><p>{view.quality.message}</p>
          {view.quality.review && <><p>{view.quality.review.summary}</p>
            <ul>{view.quality.review.findings.map((finding, index) => <li key={index}>{finding.resolved ? '已解决' : finding.severity === 'error' ? '待解决' : '建议'}{finding.path ? ` · ${finding.path}` : ''}：{finding.text}</li>)}</ul></>}
          {!!view.quality.evidence.length && <ul>{view.quality.evidence.map((item, index) => <li key={index}>
            {({ screenshot: '截图', trace: '轨迹', report: '报告', reproduction: '复现步骤' })[item.kind]}{item.criterion ? ` · ${item.criterion}` : ''}：{item.current ? '检查时版本' : '旧版本或文件已变化'}
            <p>{item.path ?? item.command}</p><p>{item.note}</p>
          </li>)}</ul>}
          <p className="nexus-channel-hint">复核和证据登记在所属会话完成，按当前成果摘要关联；需要新增证据文件时先声明并沿原任务复验。行为通过仍以实际检查为准。</p>
        </section>}
        <Changes key={`${view.id}:${view.changes?.fingerprint ?? ''}`} view={view} api={options.changesApi ?? taskChangesApi} open={options.openChanges} />
        {view.ownerSession && <ProjectDeployments key={`deploy:${view.id}`} sourceTaskId={view.id} ownerSession={view.ownerSession} api={options.deploymentApi} />}
        {view.goal && <div className="nexus-coder-panel-result">
          <strong>目标与验收</strong>
          {view.brief && view.brief.revision !== view.goal.revision && <p>此任务属于旧目标版本 v{view.brief.revision}；以下显示当前版本 v{view.goal.revision} 的验收进度。</p>}
          <p>{view.goal.report}</p>
          {view.goal.recovery && <details><summary>按当前目标查看恢复清单</summary><pre>{view.goal.recovery}</pre></details>}
        </div>}
        {view.decisions.length > 0 && <details className="nexus-coder-panel-decisions"><summary>监工的决定</summary><ul>{view.decisions.map((line, index) => <li key={index}>{line}</li>)}</ul></details>}
        <h4>过程</h4>
        {problem && <p className="nexus-channel-hint">{problem}</p>}
        {view.transcript.omitted ? <p className="nexus-channel-hint">更早的 {view.transcript.omitted} 条没有显示。</p> : null}
        {entries.length > 0
          ? <ol className="nexus-coder-entries">{entries.map((entry, index) => <Entry key={`${entry.at}-${index}`} entry={entry} />)}</ol>
          : <>
            {view.transcript.problem && <p className="nexus-channel-hint">{view.transcript.problem}下面是监工记下的步骤。</p>}
            {view.trace.length > 0
              ? <ol className="nexus-coder-entries">{view.trace.map((step, index) => <li key={index} className="nexus-coder-entry"><div className="nexus-coder-entry-head"><time>{clock(step.at)}</time><span className="nexus-coder-entry-title">{step.text}</span></div></li>)}</ol>
              : <p className="nexus-channel-hint">还没有记录到任何动作。</p>}
          </>}
      </div>
    );
  };
}
