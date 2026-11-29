import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { UserMessage } from '@deepseek-ai/dsh-session';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'nexus-deployment': { kind: 'nexus-deployment'; requestId: string; releaseId: string; summary: string };
  }
}
interface TurnTicket {
  owner: string; releaseId: string; begin(signal: AbortSignal): void; reject(error: Error): void;
  done?: Promise<unknown>; report(): string;
}
export interface DeploymentTurn {
  enter(signal: AbortSignal): Promise<AbortSignal>;
  enqueue(done: Promise<unknown>): void;
  cancel(): void;
}

/** Native approval audit requires an actual turn, entered by the public inbox/step lifecycle. */
export class DeploymentTurns {
  private readonly tickets = new Map<string, TurnTicket>();
  constructor(ctx: Context) {
    ctx.on('agent/pre-step', async (step, next) => {
      const own = (message: UserMessage) => {
        if (message.source.kind !== 'nexus-deployment') return undefined;
        const ticket = this.tickets.get(message.source.requestId);
        return ticket?.owner === step.agent.id && ticket.releaseId === message.source.releaseId ? ticket : undefined;
      };
      try {
        const decision = await next();
        if (decision.kind === 'reject') {
          for (const message of step.messages) own(message)?.reject(new Error('宿主未接纳所属会话的执行步骤，部署未开始。'));
          return decision;
        }
        const reports = new Map<UserMessage, string>();
        for (const message of decision.messages) {
          const ticket = own(message); if (!ticket) continue;
          ticket.begin(step.signal);
          await ticket.done;
          reports.set(message, ticket.report());
        }
        return { ...decision, messages: decision.messages.map(message => reports.has(message)
          ? { ...message, content: [{ type: 'text', text: reports.get(message)! }] } : message) };
      } catch (error) {
        for (const message of step.messages) own(message)?.reject(error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
    }, { prepend: true });
    ctx.effect(() => () => { for (const ticket of this.tickets.values()) ticket.reject(new Error('部署会话执行入口已关闭。')); this.tickets.clear(); });
  }
  reserve(requestId: string, releaseId: string, agent: Agent, report: () => string): DeploymentTurn {
    if (this.tickets.has(requestId)) throw new Error('部署执行编号已被占用。');
    let begin!: (signal: AbortSignal) => void, reject!: (error: Error) => void;
    const gate = { promise: new Promise<AbortSignal>((resolve, rejectPromise) => { begin = resolve; reject = rejectPromise; }), resolve: begin, reject };
    let queued = false;
    // Cancellation may precede the worker's first microtask.
    void gate.promise.catch(() => {});
    const ticket: TurnTicket = { owner: agent.id, releaseId, begin: gate.resolve, reject: gate.reject, report };
    this.tickets.set(requestId, ticket);
    return {
      enter: async signal => {
        const abort = () => gate.reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        try { signal.throwIfAborted(); return await gate.promise; }
        finally { signal.removeEventListener('abort', abort); }
      },
      enqueue: done => {
        ticket.done = done;
        if (queued) return;
        queued = true;
        agent.send(createUserMessage({ content: [{ type: 'text', text: `执行已明确发起的部署操作 ${requestId}，发布记录 ${releaseId}。结果由发布记录提供。` }],
          source: { kind: 'nexus-deployment', requestId, releaseId, summary: '执行已发起的项目部署操作' } }), agent.status === 'running' ? 'next-step' : 'next-turn', true);
      },
      cancel: () => { this.tickets.delete(requestId); gate.reject(new Error('部署执行已取消或收尾。')); },
    };
  }
}
