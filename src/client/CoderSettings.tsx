import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { CodersView, CoderStatusView } from '../coders/manager.js';
import type { InstallProgress, InstallStatus } from '../coders/install.js';
import { MANAGED_PACKAGES, isManagedVersion } from '../coders/install-shared.js';
import { explain } from './ChannelSettings.js';
import { DEFAULT_REVIEW_POLICY, type CoderReviewPolicy } from '../coders/review-policy.js';
import { CODER_NAMES, type CoderKind } from '../coders/types.js';

export interface CoderNavigation { openTask(id: string): void }

export type CoderApi = (method: string, payload?: unknown, signal?: AbortSignal) => Promise<CodersView>;

export const coderApi: CoderApi = async (method, payload = {}, signal) => {
  const rpcId = crypto.randomUUID();
  const response = await fetch(`/api/nexus-coders/${method}`, { method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
  if (response.status === 401) throw new Error('session_expired');
  if (!response.ok) throw new Error('connection_failed');
  const message = await response.json();
  if (message.rpcId !== rpcId) throw new Error('connection_failed');
  if (!message.result?.ok) throw new Error(message.result?.error?.code ?? 'connection_failed');
  return message.result.value as CodersView;
};

type Action = (method: string, payload?: unknown) => Promise<boolean>;
const names = CODER_NAMES;
const sources = { managed: 'Nexus 托管', system: '系统安装', none: '未安装' };
const taskStatus: Record<string, string> = { queued: '排队中', running: '运行中', 'waiting-user': '等待回答', verifying: '验证中',
  completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' };
const problems: Record<string, string> = { binary_missing: '缺少可执行文件', platform_package_missing: '缺少匹配本机的平台包', version_check_failed: '无法读取版本',
  install_incomplete: '安装未完成', claude_cli_missing: '缺少 claude 命令和匹配本机的内置二进制',
  claude_sdk_missing: '缺少 Agent SDK，请安装托管版本',
  windows_launcher_unsupported: '检测到命令包装脚本，但无法定位 Windows 原生程序；请使用托管安装' };

interface VersionDraft { managedVersion: string; versionChoice: 'recommended' | 'custom' }

interface Draft {
  revision: number; defaultCoder: CoderKind; roots: string; maxTaskMinutes: number; maxConcurrent: number; autoApproveSafe: boolean; securityMode: 'standard' | 'strict' | 'full'; allowedNetworkDomains: string;
  reviewPolicy: CoderReviewPolicy;
  codex: VersionDraft & { source: 'managed' | 'system'; model: string; baseUrl: string; wireApi: 'responses' | 'chat'; apiKey: string };
  claude: VersionDraft & { source: 'managed' | 'system'; model: string; baseUrl: string; authHeader: 'auth-token' | 'api-key'; token: string };
  gemini: VersionDraft & { source: 'managed' | 'system'; model: string; baseUrl: string; apiKey: string };
  antigravity: VersionDraft & { source: 'managed' | 'system'; model: string; baseUrl: string; apiKey: string };
}

function fromView(view: CodersView): Draft {
  const { settings } = view;
  return { reviewPolicy: { ...DEFAULT_REVIEW_POLICY, ...settings.reviewPolicy }, securityMode: settings.securityMode ?? 'standard', revision: settings.revision, defaultCoder: settings.defaultCoder, roots: (settings.roots ?? []).join('\n'), maxTaskMinutes: settings.maxTaskMinutes ?? 60, maxConcurrent: settings.maxConcurrent ?? 2, autoApproveSafe: settings.autoApproveSafe ?? true, allowedNetworkDomains: (settings.allowedNetworkDomains ?? ['registry.npmjs.org']).join('\n'),
    codex: { managedVersion: settings.codex.managedVersion ?? '', versionChoice: settings.codex.managedVersion ? 'custom' : 'recommended', source: settings.codex.source, model: settings.codex.model ?? '', baseUrl: settings.codex.baseUrl ?? '', wireApi: settings.codex.wireApi ?? 'responses', apiKey: '' },
    claude: { managedVersion: settings.claude.managedVersion ?? '', versionChoice: settings.claude.managedVersion ? 'custom' : 'recommended', source: settings.claude.source, model: settings.claude.model ?? '', baseUrl: settings.claude.baseUrl ?? '', authHeader: settings.claude.authHeader, token: '' },
    gemini: { managedVersion: settings.gemini.managedVersion ?? '', versionChoice: settings.gemini.managedVersion ? 'custom' : 'recommended', source: settings.gemini.source, model: settings.gemini.model ?? '', baseUrl: settings.gemini.baseUrl ?? '', apiKey: '' },
    antigravity: { managedVersion: settings.antigravity?.managedVersion ?? '', versionChoice: settings.antigravity?.managedVersion ? 'custom' : 'recommended', source: settings.antigravity?.source ?? 'managed', model: settings.antigravity?.model ?? '', baseUrl: settings.antigravity?.baseUrl ?? '', apiKey: '' } };
}

function ManagedVersion({ coder, value, disabled, change }: {
  coder: CoderKind; value: VersionDraft; disabled: boolean; change(value: VersionDraft): void;
}) {
  const recommended = MANAGED_PACKAGES[coder].version;
  const custom = value.versionChoice === 'custom';
  const invalid = custom && !isManagedVersion(value.managedVersion.trim());
  return <div>
    <label htmlFor={`${coder}-version-choice`}>{coder === 'claude' ? '托管版本（Agent SDK）' : '托管版本'}</label>
    <select id={`${coder}-version-choice`} value={value.versionChoice} disabled={disabled}
      onChange={event => change({ ...value, versionChoice: event.target.value as VersionDraft['versionChoice'] })}>
      <option value="recommended">推荐版本 {recommended}</option><option value="custom">指定版本</option>
    </select>
    {custom && <>
      <label htmlFor={`${coder}-managed-version`}>指定{coder === 'claude' ? ' Agent SDK ' : ''}版本号</label>
      <input id={`${coder}-managed-version`} maxLength={96} value={value.managedVersion} disabled={disabled} autoComplete="off"
        placeholder={recommended} aria-invalid={invalid} onChange={event => change({ ...value, managedVersion: event.target.value })} />
      <p className="nexus-channel-hint">其他版本尚未通过本插件的兼容性验证；如遇运行问题，可切回推荐版本并重新安装。</p>
      {invalid && <p role="alert">{explain('invalid_managed_version')}</p>}
    </>}
    {coder === 'claude' && <p className="nexus-channel-hint">这里选择 Agent SDK 及配套程序版本，与 Claude Code 命令显示的版本号不同。</p>}
    <p className="nexus-channel-hint">待安装版本：{custom ? value.managedVersion.trim() || '请填写' : recommended}。保存设置后点击安装才会替换托管程序，使用推荐版本也不会自动升级。</p>
  </div>;
}

function Install({ label, status }: { label: string; status: InstallStatus }) {
  const version = status.version ?? (status.installed ? '已安装' : '');
  const detail = status.problem ? `（${problems[status.problem] ?? status.problem}）` : '';
  return <span>{label}：{version || '未安装'}{detail}</span>;
}

function Status({ coder, status }: { coder: CoderKind; status: CoderStatusView }) {
  const installed = status.managed.installed || status.system.installed;
  return <span className={`nexus-channel-state ${status.ready ? 'connected' : status.waitingForInstall || !installed ? '' : 'error'}`}>
    {status.ready ? `可用（${sources[status.active]}${status.fallback ? `，首选的${sources[status.active === 'managed' ? 'system' : 'managed']}不可用` : ''}）`
      : status.waitingForInstall === coder ? '托管安装中'
      : status.waitingForInstall && installed ? '已安装，暂时等待' : installed ? '未就绪' : '未安装'}</span>;
}

function ToolReadiness({ view, disabled, refresh, openTask }: { view: CodersView; disabled: boolean; refresh(): void; openTask?: (id: string) => void }) {
  const coder = view[view.settings.defaultCoder];
  const prepared = coder.ready && coder.credentialState === 'configured';
  const installing = coder.waitingForInstall === view.settings.defaultCoder;
  const detectedSource = coder.active !== 'none' ? coder.active : coder.managed.installed ? 'managed' : coder.system.installed ? 'system' : undefined;
  return <article className="nexus-channel-card" aria-label="工具状态检查">
    <header><h3>工具状态检查</h3><span className="nexus-channel-state">{prepared ? '默认工具配置已准备' : installing ? '默认工具安装中' : coder.waitingForInstall ? '默认工具暂时等待' : '默认工具待配置'}</span></header>
    <p>项目在 DSH 新建会话时选择，无需在此重复选择。这里检查已保存的默认编码工具配置。</p>
    <ul className="nexus-readiness">
      <li>默认工具：{names[view.settings.defaultCoder]}</li>
      <li>安装：{installing ? '托管安装进行中，请等待程序文件检查完成' : detectedSource ? `已检测到${detectedSource === 'managed' ? '托管' : '系统'}安装` : '尚未安装，请在下方安装或选择已有工具'}</li>
      <li>凭据：{coder.credentialState === 'configured' ? '已检测到配置，实际可用性以任务结果为准' : coder.credentialState === 'missing' ? '尚未配置，请在下方登录或填写凭据' : '尚未确认，请检查下方登录状态'}</li>
      <li>运行配置：{coder.ready ? '检查通过' : coder.problem ?? '请先完成安装与平台配置'}</li>
    </ul>
    <p className="nexus-channel-hint">打开 DSH 项目会话后即可提出编码需求。任务默认写入当前会话工作区；下方可额外限制目录。此处仅检查本机配置，不发起模型任务。</p>
    <p className="nexus-channel-hint">实际运行：{coder.diagnostics ? `已有任务 ${coder.diagnostics.taskId} 的运行证据，属于该任务当时的环境。` : '尚无任务运行证据。'}配置变化后需要新的实际任务确认。</p>
    {coder.diagnostics && <details><summary>最近实际运行诊断</summary>
      <ul>{coder.diagnostics.stages.map(stage => <li key={stage.name}>{stage.name}：{({ passed: '有通过证据', failed: '失败或受阻', waiting: '等待', unknown: '尚未证实', skipped: '未测试' })[stage.state]}；{stage.detail}</li>)}</ul>
      <p>{coder.diagnostics.next}</p>
      {openTask && <button type="button" onClick={() => openTask(coder.diagnostics!.taskId)}>查看诊断任务</button>}
    </details>}
    <p className="nexus-channel-hint">需要实际测试时，在 DSH 项目会话中要求“运行编码工具诊断”；会在工作区创建小型样例并运行所选工具，按实际调用计量。</p>
    <button type="button" disabled={disabled} onClick={refresh}>重新检查</button>
  </article>;
}

function when(at: number) { return new Date(at).toLocaleString('zh-CN', { hour12: false }); }

const installStages = { preparing: '准备安装', downloading: '下载程序包', packages: '安装依赖', verifying: '检查程序文件', configuring: '写入配置' };
const installFailures: Record<string, string> = {
  installed_version_mismatch: '安装文件的版本与目标版本不一致，请重新安装。',
  antigravity_manifest_invalid: '官方发布清单无效，安装未启用，请稍后重试。',
  antigravity_checksum_mismatch: '安装包校验失败，程序未启用，请重新下载。',
  antigravity_archive_invalid: '安装包没有有效的原生程序，请重新下载。',
  antigravity_archive_too_large: '安装包超过支持的大小，程序未启用。',
  antigravity_platform_unsupported: 'Antigravity 暂不支持当前系统或处理器架构。',
  installed_sdk_missing: '缺少 Agent SDK 入口文件，请重新安装。',
  E404: '下载源没有此版本或对应的平台包，请检查版本号或切回推荐版本。',
  ETARGET: '下载源没有此版本或对应的平台包，请检查版本号或切回推荐版本。',
  ERR_MODULE_NOT_FOUND: '安装子进程缺少运行依赖，请更新或重新安装 Nexus 插件后重试。',
  MODULE_NOT_FOUND: '安装子进程缺少运行依赖，请更新或重新安装 Nexus 插件后重试。',
  npm_start_failed: '无法启动 npm，请检查本机 Node.js 和 npm 安装。',
  install_timeout: '下载或安装超时，请检查网络或代理后重试。', ECONNRESET: '下载连接被重置，请检查网络或代理后重试。',
  ETIMEDOUT: '连接下载源超时，请检查网络或代理。', ENOTFOUND: '无法解析下载源的域名。',
  EAI_AGAIN: '暂时无法解析下载源的域名。', ECONNREFUSED: '下载源或代理拒绝连接。',
  EINTEGRITY: '程序包校验失败，请重新下载。', download_incomplete: '下载不完整，请重试。',
  download_stalled: '长时间未收到下载数据，请检查网络或代理后重试。',
  download_manifest_invalid: '下载源没有返回匹配版本的程序包信息或校验值。', download_failed: '程序包下载失败，请检查下载源、网络或代理。',
};
function downloadBytes(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
}
function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function InstallActivity({ progress, readError }: { progress: InstallProgress; readError?: string }) {
  const [now, setNow] = useState(Date.now);
  const active = progress.phase === 'installing';
  useEffect(() => {
    setNow(Date.now());
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, progress.startedAt]);
  const quietFor = now - (progress.lastOutputAt ?? progress.startedAt);
  const failure = progress.error && (installFailures[progress.error] ?? progress.error);
  const download = active && progress.stage === 'downloading' ? progress.download : undefined;
  const network = download?.state === 'downloading';
  return <div className="nexus-install-activity" aria-label={`${names[progress.coder]} 托管安装状态`}>
    <p role={progress.phase === 'failed' ? 'alert' : 'status'}>
      {names[progress.coder]} 托管安装：{active ? `进行中 · ${installStages[progress.stage ?? 'packages']}` : progress.phase === 'installed' ? '已完成' : `失败：${failure ?? '请查看安装日志'}`}
    </p>
    {progress.version && <p>本次安装版本：{progress.version}</p>}
    {active && <progress aria-label={`${names[progress.coder]} 托管安装进度`}
      {...(network && download.total ? { value: download.bytes, max: download.total } : {})} />}
    {download && <div className="nexus-download-progress">
      <p><code>{download.package}</code></p>
      <p>{download.state === 'cached' ? '读取本地缓存' : download.state === 'verified' ? '程序包校验完成'
        : download.state === 'retrying' ? `连接中断，正在第 ${download.attempt} 次尝试（重新下载此包）`
        : download.state === 'connecting' ? '正在连接下载源…' : `下载速度：${downloadBytes(download.bytesPerSecond)}/s${download.bytesPerSecond === 0 ? '（等待数据）' : ''}`}</p>
      <p>已{download.state === 'cached' ? '读取' : '下载'} {downloadBytes(download.bytes)}{download.total ? ` / ${downloadBytes(download.total)}` : '（总大小暂未知）'}
        {network && download.total ? ` · ${Math.min(100, Math.floor(download.bytes / download.total * 100))}%` : ''}</p>
      {download.source && <p className="nexus-channel-hint">下载来源：<code>{download.source}</code></p>}
    </div>}
    <p className="nexus-channel-hint">{active ? '已用时' : '总用时'} {elapsed((progress.finishedAt ?? now) - progress.startedAt)}
      {active && progress.lastOutputAt !== undefined && ` · 最近输出在 ${elapsed(quietFor)}前`}</p>
    {active && (readError ? <p role="alert">安装状态暂时无法刷新：{readError}。连接恢复后会自动更新。</p>
      : <p className="nexus-channel-hint">{!download && quietFor >= 30 ? `暂时没有新日志，可能正在等待网络响应或解压文件；本次安装最多等待 ${Math.round((progress.timeoutMs ?? 15 * 60_000) / 60_000)} 分钟。` : '状态会自动更新；关闭设置页面后安装仍会继续，请保持 DSH 运行。'}</p>)}
    {progress.log && <>
      <p className="nexus-channel-hint">最近日志：<code>{progress.log.trim().split('\n').filter(Boolean).at(-1)}</code></p>
      <details><summary>查看安装日志（最近部分，已脱敏）</summary><pre><code>{progress.log}</code></pre></details>
    </>}
  </div>;
}

export function CoderSettings({ api = coderApi, navigation, close }: { api?: CoderApi; navigation?: () => CoderNavigation | undefined; close?: () => void }) {
  const [view, setView] = useState<CodersView>();
  const [draft, setDraft] = useState<Draft>();
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [readError, setReadError] = useState<string>();
  const [startingInstall, setStartingInstall] = useState<CoderKind>();
  const [installRequestFailed, setInstallRequestFailed] = useState<{ coder: CoderKind; previousStart?: number }>();
  const generation = useRef(0);
  const writing = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || writing.current) return;
      pending = true;
      const started = generation.current;
      try {
        const next = await api('list', {}, controller.signal);
        if (!controller.signal.aborted && started === generation.current) {
          setView(next); setReadError(undefined);
          setInstallRequestFailed(previous => previous && next.install?.coder === previous.coder && next.install.startedAt !== previous.previousStart ? undefined : previous);
        }
      } catch (failure) { if (!controller.signal.aborted && started === generation.current) setReadError(explain((failure as Error).message)); }
      finally { pending = false; }
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 1500);
    return () => { controller.abort(); clearInterval(timer); };
  }, [api]);
  useEffect(() => { if (view && !dirty) setDraft(fromView(view)); }, [view, dirty]);
  const action: Action = async (method, payload = {}) => {
    writing.current = true; generation.current++;
    setBusy(true); setError(undefined);
    try { setView(await api(method, payload)); setReadError(undefined); return true; }
    catch (failure) { setError(explain((failure as Error).message)); return false; }
    finally { writing.current = false; setBusy(false); }
  };
  if (!view || !draft) {
    return <section className="nexus-channel-settings" aria-label="编码工具"><h2>编码工具</h2>
      {readError ? <p role="alert" className="nexus-channel-error">{readError}</p> : <p role="status">正在读取编码工具设置…</p>}</section>;
  }
  const invalidVersion = [draft.codex, draft.claude, draft.gemini, draft.antigravity].some(value => value.versionChoice === 'custom' && !isManagedVersion(value.managedVersion.trim()));
  const stale = dirty && draft.revision !== view.settings.revision;
  const edit = (change: (draft: Draft) => Draft) => { setDirty(true); setDraft(previous => previous && change(previous)); };
  const reload = () => { setDraft(fromView(view)); setDirty(false); };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (invalidVersion || stale) return;
    const { codex, claude, gemini, antigravity } = draft;
    if (await action('save', { revision: draft.revision, config: { defaultCoder: draft.defaultCoder, securityMode: draft.securityMode, reviewPolicy: draft.reviewPolicy, roots: draft.roots, maxTaskMinutes: draft.maxTaskMinutes, maxConcurrent: draft.maxConcurrent, autoApproveSafe: draft.autoApproveSafe, allowedNetworkDomains: draft.allowedNetworkDomains,
      codex: { managedVersion: codex.versionChoice === 'custom' ? codex.managedVersion.trim() : '', source: codex.source, model: codex.model, baseUrl: codex.baseUrl, wireApi: codex.wireApi, ...(codex.apiKey ? { apiKey: codex.apiKey } : {}) },
      claude: { managedVersion: claude.versionChoice === 'custom' ? claude.managedVersion.trim() : '', source: claude.source, model: claude.model, baseUrl: claude.baseUrl, authHeader: claude.authHeader, ...(claude.token ? { token: claude.token } : {}) },
      gemini: { managedVersion: gemini.versionChoice === 'custom' ? gemini.managedVersion.trim() : '', source: gemini.source, model: gemini.model, baseUrl: gemini.baseUrl, ...(gemini.apiKey ? { apiKey: gemini.apiKey } : {}) },
      antigravity: { managedVersion: antigravity.versionChoice === 'custom' ? antigravity.managedVersion.trim() : '', source: antigravity.source, model: antigravity.model, baseUrl: antigravity.baseUrl, ...(antigravity.apiKey ? { apiKey: antigravity.apiKey } : {}) } } })) setDirty(false);
  };
  const installing = view.install?.phase === 'installing';
  const activeInstall = startingInstall ?? (installing ? view.install?.coder : undefined);
  const startInstall = async (coder: CoderKind) => {
    setStartingInstall(coder); setInstallRequestFailed(undefined);
    const confirmed = await action('install', { coder, revision: view.settings.revision });
    setStartingInstall(undefined);
    if (!confirmed) setInstallRequestFailed({ coder, previousStart: view.install?.startedAt });
  };
  const installButton = (coder: CoderKind, status: CoderStatusView) =>
    <button type="button" disabled={busy || installing || dirty || stale} onClick={() => void startInstall(coder)}>
      {startingInstall === coder ? '正在启动安装…' : installing && view.install?.coder === coder ? '正在安装…' : activeInstall ? `请先等待 ${names[activeInstall]} 安装结束` : status.managed.installed ? '重新安装托管版本' : '安装托管版本'}</button>;
  const installActivity = (coder: CoderKind) => startingInstall === coder ? <p role="status">正在启动 {names[coder]} 托管安装…</p>
    : <>
      {dirty && <p className="nexus-channel-hint">请先保存设置，再安装所选版本。</p>}
      {activeInstall && activeInstall !== coder && <p className="nexus-channel-hint" role="status">正在安装 {names[activeInstall]}，一次只能安装一个工具。
        {view[coder].managed.installed ? `${names[coder]} 的托管版本已安装，本次安装结束后自动重新检查。`
          : `如需安装 ${names[coder]}，请在本次安装结束后再点击安装，不会自动排队。`}</p>}
      {installRequestFailed?.coder === coder && error && <p role="alert">安装请求未能确认：{error}。请等待状态刷新后再决定是否重试。</p>}
      {view.install?.coder === coder && <InstallActivity progress={view.install} readError={readError} />}
    </>;
  return <section className="nexus-channel-settings" aria-label="编码工具">
    <h2>编码工具</h2>
    <ToolReadiness view={view} disabled={busy || dirty} refresh={() => void action('refresh')} openTask={navigation?.()?.openTask ? id => { navigation?.()?.openTask(id); close?.(); } : undefined} />
    <p>把编码任务派给本机的 Codex、Claude Code、Gemini CLI 或 Antigravity CLI。Nexus 可以安装托管版本，也可以使用系统已有安装。密钥保存在本机，页面只显示配置状态。</p>
    {(error || readError) && <p role="alert" className="nexus-channel-error">{error || readError}</p>}
    <p className="nexus-channel-hint">Codex、Claude Code、Gemini CLI 共用托管安装目录，Antigravity CLI 使用独立目录。一次安装一个工具。npm 会保留已完成的其他工具；未完成的安装需分别重试。</p>
    <form onSubmit={event => { void submit(event); }}>
      <article className="nexus-channel-card">
        <header><h3>通用</h3></header>
        <label htmlFor="coders-default">默认工具</label>
        <select id="coders-default" value={draft.defaultCoder} disabled={busy} onChange={event => edit(d => ({ ...d, defaultCoder: event.target.value as Draft['defaultCoder'] }))}>
          <option value="codex">Codex</option><option value="claude">Claude Code</option><option value="gemini">Gemini CLI</option><option value="antigravity">Antigravity CLI（反重力）</option></select>
        <label htmlFor="coders-concurrency">同时执行任务数</label>
        <select id="coders-concurrency" value={draft.maxConcurrent} disabled={busy} onChange={event => edit(d => ({ ...d, maxConcurrent: Number(event.target.value) }))}>
          {[1, 2, 3, 4].map(limit => <option key={limit} value={limit}>{limit}{limit === 2 ? '（推荐）' : ''}</option>)}</select>
        <p className="nexus-channel-hint">所有编码工具共用此上限。独立工作区可并行，同一目录或同一 Git 工作树仍排队；有依赖的任务等待前置验证。保存后立即生效，调低上限不终止正在执行的任务。</p>
        <label htmlFor="coders-security">派发模式（新任务生效）</label>
        <select id="coders-security" value={draft.securityMode === 'standard' && !draft.autoApproveSafe ? 'manual' : draft.securityMode} disabled={busy} onChange={event => {
          const mode = event.target.value;
          edit(d => ({ ...d, securityMode: mode === 'manual' ? 'standard' : mode as Draft['securityMode'], autoApproveSafe: mode === 'manual' ? false : mode === 'standard' ? true : d.autoApproveSafe }));
        }}>
          <option value="standard">自动审核（推荐）：DSH 审核命令和额外权限</option>
          <option value="manual">手动确认：命令和额外权限询问我</option>
          <option value="strict">严格模式：要求原生沙箱隔离</option>
          <option value="full">完全权限：关闭沙箱和执行审批</option></select>
        {draft.securityMode === 'full'
          ? <p className="nexus-channel-hint">完全权限以当前系统用户权限执行：可读写项目外文件、访问网络、运行发布和系统命令；关闭编码工具执行沙箱、DSH 执行审批及拦截规则，不自动提升为管理员。目标澄清、任务取消、运行时限和渠道身份绑定仍生效。保存后仅新任务采用，已有任务续接保持原权限。</p>
          : <p className="nexus-channel-hint">自动审核和手动确认均使用标准模式，允许命令联网；Claude 和 Gemini 的命令没有操作系统文件隔离。严格模式要求沙箱可用，Claude 在原生 Windows 下不可用，Gemini 暂不支持。已有任务续接保持原模式及审核规则。</p>}
        <label htmlFor="coders-roots">限制可用的工作目录（每行一个绝对路径，留空跟随当前会话工作区）</label>
        <textarea id="coders-roots" rows={3} value={draft.roots} disabled={busy} placeholder="留空即可使用新建会话时选择的工作区"
          onChange={event => edit(d => ({ ...d, roots: event.target.value }))} />
        <p className="nexus-channel-hint">{view.settings.roots?.length || view.restrictRoots ? `附加目录限制：${view.effectiveRoots.join('、')}。` : '默认跟随当前 DSH 会话工作区。'}任务起始目录只能选择当前工作区及其子目录；这里的限制不会扩大工作区，也不会将文件改写到渠道目录。{draft.securityMode === 'full' ? '完全权限运行后可访问目录之外，此设置不构成执行隔离。' : '每个任务的文件工具默认只写自己的目录。'}</p>
        <label htmlFor="coders-network">命令联网允许域名（每行一个，不含协议或通配符）</label>
        <textarea id="coders-network" rows={2} value={draft.allowedNetworkDomains} disabled={busy || draft.securityMode === 'full'} onChange={event => edit(d => ({ ...d, allowedNetworkDomains: event.target.value }))} />
        <p className="nexus-channel-hint">标准模式的命令允许联网，域名名单不构成网络隔离。严格模式下，Claude 命令仅能访问名单内域名，Codex 的具体域名请求可匹配名单；手动确认规则优先。完全权限不使用此名单。DSH 网页服务仍遵循其只读访问限制。</p>
        {draft.securityMode === 'strict' && <label><input type="checkbox" checked={draft.autoApproveSafe} disabled={busy} onChange={event => edit(d => ({ ...d, autoApproveSafe: event.target.checked }))} /> 安全操作由 DSH 自动审核</label>}
        <fieldset disabled={busy || draft.securityMode === 'full' || !draft.autoApproveSafe}>
          <legend>DSH 审核规则</legend>
          {(['commands', 'files', 'network'] as const).map(key => <div key={key}>
            <label htmlFor={`coders-review-${key}`}>{({ commands: '命令审批', files: '额外文件权限', network: '独立网络请求审批' })[key]}</label>
            <select id={`coders-review-${key}`} value={draft.reviewPolicy[key]} onChange={event => edit(d => ({ ...d, reviewPolicy: { ...d.reviewPolicy, [key]: event.target.value as 'auto' | 'ask' } }))}>
              <option value="auto">DSH 自动审核，不确定时询问</option><option value="ask">始终人工确认</option>
            </select>
          </div>)}
          <label htmlFor="coders-review-instructions">补充审核要求（可选，最多 4000 字）</label>
          <textarea id="coders-review-instructions" rows={3} maxLength={4000} value={draft.reviewPolicy.instructions}
            placeholder="例如：涉及数据库结构修改时交给我确认。请勿填写密钥。"
            onChange={event => edit(d => ({ ...d, reviewPolicy: { ...d.reviewPolicy, instructions: event.target.value } }))} />
        </fieldset>
        <p className="nexus-channel-hint">规则只用于需要审批的操作，项目内常规读写不逐次提问；独立网络规则不限制命令内部联网。自动审核仍受硬规则和明确拒绝规则约束，补充要求不能取消这些限制；证据不足或审核失败时询问你。完全权限跳过上述审批与拦截规则。规则保存在每个新任务中，续接沿用原规则。</p>
        <label htmlFor="coders-budget">每次运行时限（分钟，1–240；到期暂停，可续接）</label>
        <input id="coders-budget" type="number" min={1} max={240} value={draft.maxTaskMinutes} disabled={busy} onChange={event => edit(d => ({ ...d, maxTaskMinutes: Number(event.target.value) }))} />
        <p className="nexus-channel-hint">运行时限和连续失败暂停适用于所有模式。续接沿用原任务权限；切换模式后请新建任务。显式指定的离线或回环验证仍需相应隔离环境，完全权限不会取消该验证约定。</p>
      </article>
      <article className="nexus-channel-card">
        <header><h3>Codex</h3><Status coder="codex" status={view.codex} /></header>
        <p><Install label="托管安装" status={view.codex.managed} />；<Install label="系统安装" status={view.codex.system} />{view.codex.system.path ? `（${view.codex.system.path}）` : ''}</p>
        {view.codex.login && <p className="nexus-channel-account">登录：{view.codex.login}</p>}
        {view.codex.problem && <p role={view.codex.waitingForInstall ? 'status' : 'alert'}>{view.codex.problem}</p>}
        {view.codex.platformProblem && view.codex.platformProblem !== view.codex.problem && <p className="nexus-channel-hint">{view.codex.platformProblem}</p>}
        {view.codex.windowsSandbox && <p className="nexus-channel-hint">Windows 增强沙箱：{view.codex.windowsSandbox === 'ready' ? '已就绪' : view.codex.windowsSandbox === 'checking' ? '配置中…' : '未就绪'}。
          {view.codex.windowsSandbox !== 'ready' && view.codex.windowsSandbox !== 'firewallDisabled' && <button type="button" disabled={busy || view.codex.windowsSandbox === 'checking'} onClick={() => void action('windows-sandbox/setup')}>
            配置 Windows 沙箱</button>} 首次配置可能需要 Windows 管理员确认。</p>}
        <label htmlFor="codex-source">来源</label>
        <select id="codex-source" value={draft.codex.source} disabled={busy} onChange={event => edit(d => ({ ...d, codex: { ...d.codex, source: event.target.value as 'managed' | 'system' } }))}>
          <option value="managed">Nexus 托管（使用下方的端点和 API key）</option><option value="system">系统安装（沿用本机 Codex 的登录和配置）</option></select>
        <p className="nexus-channel-hint">系统安装使用 DSH 所在电脑当前用户的 Codex 配置，默认目录为 <code>{view.platform === 'win32' ? '%USERPROFILE%\\.codex' : '~/.codex'}</code>；若 DSH 启动环境设置了 CODEX_HOME，则使用指定目录。托管安装使用 Nexus 独立配置目录。Windows 与 WSL 的配置分别保存。</p>

        <ManagedVersion coder="codex" value={draft.codex} disabled={busy || installing}
          change={value => edit(d => ({ ...d, codex: { ...d.codex, ...value } }))} />
        <label htmlFor="codex-model">模型（可选）</label>
        <input id="codex-model" maxLength={128} value={draft.codex.model} disabled={busy} autoComplete="off" placeholder="留空用 Codex 默认"
          onChange={event => edit(d => ({ ...d, codex: { ...d.codex, model: event.target.value } }))} />
        <label htmlFor="codex-endpoint">兼容端点（可选，托管安装使用）</label>
        <input id="codex-endpoint" maxLength={512} value={draft.codex.baseUrl} disabled={busy} autoComplete="off" placeholder="https://api.openai.com/v1"
          onChange={event => edit(d => ({ ...d, codex: { ...d.codex, baseUrl: event.target.value } }))} />
        <label htmlFor="codex-wire">端点协议</label>
        <select id="codex-wire" value={draft.codex.wireApi} disabled={busy} onChange={event => edit(d => ({ ...d, codex: { ...d.codex, wireApi: event.target.value as 'responses' | 'chat' } }))}>
          <option value="responses">responses</option><option value="chat">chat</option></select>
        <label htmlFor="codex-key">API key（托管安装使用）</label>
        <input id="codex-key" type="password" maxLength={4096} value={draft.codex.apiKey} disabled={busy} autoComplete="new-password"
          placeholder={view.settings.codex.apiKeyConfigured ? '已保存，留空保留当前密钥' : '输入 API key'}
          onChange={event => edit(d => ({ ...d, codex: { ...d.codex, apiKey: event.target.value } }))} />
        {view.codex.lastTask && <p className="nexus-channel-hint">最近任务 {view.codex.lastTask.id}：{view.codex.lastTask.statusLabel ?? taskStatus[view.codex.lastTask.status] ?? view.codex.lastTask.status}{view.codex.lastTask.detail ? `（${view.codex.lastTask.detail}）` : ''}，{when(view.codex.lastTask.updatedAt)}</p>}
        <footer>
          {installButton('codex', view.codex)}
          {view.settings.codex.apiKeyConfigured && <button type="button" disabled={busy || stale} onClick={() => void action('clear-secret', { coder: 'codex', revision: view.settings.revision })}>清除 API key</button>}
        </footer>
        {installActivity('codex')}
      </article>
      <article className="nexus-channel-card">
        <header><h3>Claude Code</h3><Status coder="claude" status={view.claude} /></header>
        <p><Install label="托管安装" status={view.claude.managed} />；<Install label="系统安装" status={view.claude.system} />{view.claude.system.executable ? `（${view.claude.system.executable}）` : ''}</p>
        {view.claude.login && <p className="nexus-channel-account">凭据：{view.claude.login}</p>}
        {view.claude.problem && <p role={view.claude.waitingForInstall ? 'status' : 'alert'}>{view.claude.problem}</p>}
        {view.claude.platformProblem && view.claude.platformProblem !== view.claude.problem && <p className="nexus-channel-hint">{view.claude.platformProblem}</p>}
        <label htmlFor="claude-source">来源</label>
        <select id="claude-source" value={draft.claude.source} disabled={busy} onChange={event => edit(d => ({ ...d, claude: { ...d.claude, source: event.target.value as 'managed' | 'system' } }))}>
          <option value="managed">Nexus 托管的 Claude Code</option><option value="system">系统安装（使用本机可用的 Claude Code）</option></select>
        <p className="nexus-channel-hint">来源决定使用哪个程序。两种来源均使用下方的端点和凭据，以及 Nexus 专用配置目录；不会自动沿用终端中 Claude Code 的登录。</p>
        <ManagedVersion coder="claude" value={draft.claude} disabled={busy || installing}
          change={value => edit(d => ({ ...d, claude: { ...d.claude, ...value } }))} />
        <label htmlFor="claude-model">模型（可选）</label>
        <input id="claude-model" maxLength={128} value={draft.claude.model} disabled={busy} autoComplete="off" placeholder="例如 deepseek-flash"
          onChange={event => edit(d => ({ ...d, claude: { ...d.claude, model: event.target.value } }))} />
        <label htmlFor="claude-endpoint">兼容端点（可选）</label>
        <input id="claude-endpoint" maxLength={512} value={draft.claude.baseUrl} disabled={busy} autoComplete="off" placeholder="https://api.deepseek.com/anthropic"
          onChange={event => edit(d => ({ ...d, claude: { ...d.claude, baseUrl: event.target.value } }))} />
        <label htmlFor="claude-header">认证方式</label>
        <select id="claude-header" value={draft.claude.authHeader} disabled={busy} onChange={event => edit(d => ({ ...d, claude: { ...d.claude, authHeader: event.target.value as 'auth-token' | 'api-key' } }))}>
          <option value="auth-token">Bearer token（ANTHROPIC_AUTH_TOKEN，兼容端点常用）</option><option value="api-key">x-api-key（ANTHROPIC_API_KEY，官方 API key）</option></select>
        <label htmlFor="claude-token">Token</label>
        <input id="claude-token" type="password" maxLength={4096} value={draft.claude.token} disabled={busy} autoComplete="new-password"
          placeholder={view.settings.claude.tokenConfigured ? '已保存，留空保留当前 token' : '输入端点的 token 或 API key'}
          onChange={event => edit(d => ({ ...d, claude: { ...d.claude, token: event.target.value } }))} />
        <p className="nexus-channel-hint">Claude Code 配置目录：<code>{view.claudeHome}</code>。{view.claude.platformProblem ? '请先解决上面的运行平台限制，再配置登录。' : view.claudeLogin ? <>要用官方 OAuth 登录，在 DSH 所在电脑的 {view.claudeLogin.shell} 中执行以下命令，然后把 token 留空：</> : '安装可用的 Claude Code 后，这里会显示官方 OAuth 登录命令；也可以直接填写上方的端点和 token。'}</p>
        {!view.claude.platformProblem && view.claudeLogin && <pre className="nexus-channel-hint"><code>{view.claudeLogin.command}</code></pre>}
        {view.claude.lastTask && <p className="nexus-channel-hint">最近任务 {view.claude.lastTask.id}：{view.claude.lastTask.statusLabel ?? taskStatus[view.claude.lastTask.status] ?? view.claude.lastTask.status}{view.claude.lastTask.detail ? `（${view.claude.lastTask.detail}）` : ''}，{when(view.claude.lastTask.updatedAt)}</p>}
        <footer>
          {installButton('claude', view.claude)}
          {view.settings.claude.tokenConfigured && <button type="button" disabled={busy || stale} onClick={() => void action('clear-secret', { coder: 'claude', revision: view.settings.revision })}>清除 token</button>}
        </footer>
        {installActivity('claude')}
      </article>
      <article className="nexus-channel-card">
        <header><h3>Antigravity CLI</h3><Status coder="antigravity" status={view.antigravity} /></header>
        <p><Install label="托管安装" status={view.antigravity.managed} />；<Install label="系统安装" status={view.antigravity.system} /></p>
        {view.antigravity.login && <p className="nexus-channel-account">凭据：{view.antigravity.login}</p>}
        {view.antigravity.problem && <p role={view.antigravity.waitingForInstall ? 'status' : 'alert'}>{view.antigravity.problem}</p>}
        {view.antigravity.platformProblem && view.antigravity.platformProblem !== view.antigravity.problem && <p className="nexus-channel-hint">{view.antigravity.platformProblem}</p>}
        <label htmlFor="antigravity-source">来源</label>
        <select id="antigravity-source" value={draft.antigravity.source} disabled={busy} onChange={event => edit(d => ({ ...d, antigravity: { ...d.antigravity, source: event.target.value as 'managed' | 'system' } }))}>
          <option value="managed">Nexus 托管的 Antigravity CLI</option><option value="system">系统安装（使用本机 agy 命令）</option></select>
        <p className="nexus-channel-hint">可填写 Gemini API key，或按下方命令登录 Google。系统安装使用本机的官方 agy 命令。</p>
        <p className="nexus-channel-hint">托管安装从 Google 官方下载并校验程序。指定版本须与官方当前发布版本一致；已有其他版本可选择系统安装。</p>
        <ManagedVersion coder="antigravity" value={draft.antigravity} disabled={busy || installing}
          change={value => edit(d => ({ ...d, antigravity: { ...d.antigravity, ...value } }))} />
        <label htmlFor="antigravity-model">模型（可选）</label>
        <input id="antigravity-model" maxLength={128} value={draft.antigravity.model} disabled={busy} autoComplete="off" placeholder="留空使用 Antigravity CLI 默认模型"
          onChange={event => edit(d => ({ ...d, antigravity: { ...d.antigravity, model: event.target.value } }))} />
        <label htmlFor="antigravity-endpoint">Base URL（可选）</label>
        <input id="antigravity-endpoint" maxLength={512} value={draft.antigravity.baseUrl} disabled={busy} autoComplete="off" placeholder="留空使用 Google 官方服务"
          onChange={event => edit(d => ({ ...d, antigravity: { ...d.antigravity, baseUrl: event.target.value } }))} />
        <p className="nexus-channel-hint">填写兼容 Gemini API 的服务地址，并配置 Gemini API key。留空使用官方服务或 Google 登录。</p>
        <label htmlFor="antigravity-key">Gemini API key</label>
        <input id="antigravity-key" type="password" maxLength={4096} value={draft.antigravity.apiKey} disabled={busy} autoComplete="new-password"
          placeholder={view.settings.antigravity.apiKeyConfigured ? '已保存，留空保留当前密钥' : '输入 Gemini API key，或在下方登录 Google'}
          onChange={event => edit(d => ({ ...d, antigravity: { ...d.antigravity, apiKey: event.target.value } }))} />
        <p className="nexus-channel-hint">Nexus 配置目录：<code>{view.antigravityHome}</code>。{view.antigravityLogin ? <>在 DSH 所在电脑的 {view.antigravityLogin.shell} 中执行以下命令，按提示完成 Google 登录，并将 API key 留空：</> : '安装后将显示 Google 登录命令。'}</p>
        {view.antigravityLogin && <pre className="nexus-channel-hint"><code>{view.antigravityLogin.command}</code></pre>}
        <p className="nexus-channel-hint">支持标准、完全权限与原会话续接。运行中调整需先取消再续接；严格沙箱暂不可用。Google 登录凭据由系统密钥环保存。</p>
        {view.antigravity.lastTask && <p className="nexus-channel-hint">最近任务 {view.antigravity.lastTask.id}：{view.antigravity.lastTask.statusLabel ?? taskStatus[view.antigravity.lastTask.status] ?? view.antigravity.lastTask.status}{view.antigravity.lastTask.detail ? `（${view.antigravity.lastTask.detail}）` : ''}，{when(view.antigravity.lastTask.updatedAt)}</p>}
        <footer>
          {installButton('antigravity', view.antigravity)}
          {view.settings.antigravity.apiKeyConfigured && <button type="button" disabled={busy || stale} onClick={() => void action('clear-secret', { coder: 'antigravity', revision: view.settings.revision })}>清除 Gemini API key</button>}
        </footer>
        {installActivity('antigravity')}
      </article>
      <article className="nexus-channel-card">
        <header><h3>Gemini CLI</h3><Status coder="gemini" status={view.gemini} /></header>
        <p><Install label="托管安装" status={view.gemini.managed} />；<Install label="系统安装" status={view.gemini.system} /></p>
        {view.gemini.login && <p className="nexus-channel-account">凭据：{view.gemini.login}</p>}
        {view.gemini.problem && <p role={view.gemini.waitingForInstall ? 'status' : 'alert'}>{view.gemini.problem}</p>}
        {view.gemini.platformProblem && view.gemini.platformProblem !== view.gemini.problem && <p className="nexus-channel-hint">{view.gemini.platformProblem}</p>}
        <label htmlFor="gemini-source">来源</label>
        <select id="gemini-source" value={draft.gemini.source} disabled={busy} onChange={event => edit(d => ({ ...d, gemini: { ...d.gemini, source: event.target.value as 'managed' | 'system' } }))}>
          <option value="managed">Nexus 托管的 Gemini CLI</option><option value="system">系统安装（使用本机 gemini 命令）</option></select>
        <p className="nexus-channel-hint">Google 登录需要在下方 Nexus 专用目录完成；系统安装也可以使用 DSH 启动环境中的 GEMINI_API_KEY。</p>
        <ManagedVersion coder="gemini" value={draft.gemini} disabled={busy || installing}
          change={value => edit(d => ({ ...d, gemini: { ...d.gemini, ...value } }))} />
        <label htmlFor="gemini-model">模型（可选）</label>
        <input id="gemini-model" maxLength={128} value={draft.gemini.model} disabled={busy} autoComplete="off" placeholder="留空使用 Gemini CLI 默认模型"
          onChange={event => edit(d => ({ ...d, gemini: { ...d.gemini, model: event.target.value } }))} />
        <label htmlFor="gemini-endpoint">Gemini 兼容网关（可选）</label>
        <input id="gemini-endpoint" maxLength={512} value={draft.gemini.baseUrl} disabled={busy} autoComplete="off" placeholder="留空使用 Google 官方服务"
          onChange={event => edit(d => ({ ...d, gemini: { ...d.gemini, baseUrl: event.target.value } }))} />
        <p className="nexus-channel-hint">自定义网关需要提供 Google Gemini 接口协议与 API key。</p>
        <label htmlFor="gemini-key">Gemini API key</label>
        <input id="gemini-key" type="password" maxLength={4096} value={draft.gemini.apiKey} disabled={busy} autoComplete="new-password"
          placeholder={view.settings.gemini.apiKeyConfigured ? '已保存，留空保留当前密钥' : '输入 Gemini API key，或在下方登录 Google'}
          onChange={event => edit(d => ({ ...d, gemini: { ...d.gemini, apiKey: event.target.value } }))} />
        <p className="nexus-channel-hint">Google 登录目录：<code>{view.geminiHome}</code>。{view.geminiLogin ? <>在 DSH 所在电脑的 {view.geminiLogin.shell} 中执行以下命令，选择「Log in with Google」，并将 API key 留空：</> : '安装后将显示 Google 登录命令。'}</p>
        {view.geminiLogin && <pre className="nexus-channel-hint"><code>{view.geminiLogin.command}</code></pre>}
        <p className="nexus-channel-hint">支持标准、完全权限与原会话续接。运行中调整需先取消再续接；严格沙箱暂不可用。</p>
        {view.gemini.lastTask && <p className="nexus-channel-hint">最近任务 {view.gemini.lastTask.id}：{view.gemini.lastTask.statusLabel ?? taskStatus[view.gemini.lastTask.status] ?? view.gemini.lastTask.status}{view.gemini.lastTask.detail ? `（${view.gemini.lastTask.detail}）` : ''}，{when(view.gemini.lastTask.updatedAt)}</p>}
        <footer>
          {installButton('gemini', view.gemini)}
          {view.settings.gemini.apiKeyConfigured && <button type="button" disabled={busy || stale} onClick={() => void action('clear-secret', { coder: 'gemini', revision: view.settings.revision })}>清除 Gemini API key</button>}
        </footer>
        {installActivity('gemini')}
      </article>
      {stale && <p role="alert">{explain('configuration_changed')} <button type="button" onClick={reload}>重新载入</button></p>}
      <footer className="nexus-channel-card" style={{ borderStyle: 'none', paddingTop: 0 }}>
        <button type="submit" className="primary" disabled={busy || stale || invalidVersion}>保存设置</button>
        {dirty && <button type="button" disabled={busy} onClick={reload}>放弃修改</button>}
      </footer>
    </form>
    <article className="nexus-channel-card">
      <header><h3>习惯规则</h3></header>
      <p>编码工具的请求先经过写死的硬规则：凭据和破坏性命令直接拒绝，git push、sudo、写任务目录之外、网络和提问在聊天里问你。其余常规操作默认放行，这里的规则用来收紧或代答：在聊天里说“不许动 migrations 目录”会加一条拒绝规则，“问到包管理器就回答 pnpm”会加一条回答规则。</p>
      {view.rules.length === 0 && <p className="nexus-channel-hint">还没有习惯规则。项目 AGENTS.md 或 CLAUDE.md 里的 coder-rules 块在派发时读取，不在此列出。</p>}
      {view.rules.map(rule => <p key={rule.id} className="nexus-channel-account">{rule.text}{' '}
        <button type="button" disabled={busy} onClick={() => void action('rules/remove', { id: rule.id })}>删除</button></p>)}
    </article>
    <article className="nexus-channel-card">
      <header><h3>最近任务</h3></header>
      <p className="nexus-channel-hint">列出各工作区最近 10 项编码任务，可打开任务查看所属会话与验收结果。</p>
      {view.recentTasks.length === 0 && <p className="nexus-channel-hint">还没有编码任务。</p>}
      {view.recentTasks.map(task => <div key={task.id} className="nexus-channel-account">
        <p>{task.id} · {names[task.coder]} · {task.statusLabel ?? taskStatus[task.status] ?? task.status}<br />{task.description}</p>
        {task.objective && <p className="nexus-channel-hint">总体目标：{task.objective}</p>}
        <p className="nexus-channel-hint">{task.cwd ? `${task.cwd} · ` : ''}最后更新：{when(task.updatedAt)}</p>
        {navigation?.()?.openTask && <button type="button" disabled={busy || dirty} onClick={() => { navigation?.()?.openTask?.(task.id); close?.(); }}>查看任务与验收</button>}
      </div>)}
    </article>
  </section>;
}
