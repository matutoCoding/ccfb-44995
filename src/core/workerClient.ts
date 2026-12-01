/** Worker 客户端:Promise 化的请求/响应,单例 Worker */
import type { WorkerRequest, WorkerResponse } from './workerProtocol';

type Pending = {
  resolve: (v: WorkerResponse) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

class WorkerClient {
  private worker: Worker | null = null;
  private seq = 1;
  private pending = new Map<number, Pending>();
  private failed = false;

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL('../workers/image.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const msg = e.data;
      const p = this.pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      p.resolve(msg);
    };
    w.onerror = (e) => {
      this.failed = true;
      const err = new Error(`Worker 运行错误: ${e.message || 'unknown'}`);
      for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(err); this.pending.delete(id); }
    };
    this.worker = w;
    return w;
  }

  /** 发送请求并等待响应;默认 10 分钟超时(生成/分割可能较重) */
  call(req: Omit<WorkerRequest, 'id'>, timeoutMs = 600000): Promise<WorkerResponse> {
    const w = this.ensure();
    const id = this.seq++;
    const full = { ...req, id } as WorkerRequest;
    return new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Worker 请求超时'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        w.postMessage(full);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** 便捷方法:成功时取 payload,失败抛错(按 kind 重载以获得精确类型) */
  send(req: Omit<Extract<WorkerRequest, { kind: 'generate' }>, 'id'>): Promise<Extract<WorkerResponse, { kind: 'generate' }>>;
  send(req: Omit<Extract<WorkerRequest, { kind: 'align' }>, 'id'>): Promise<Extract<WorkerResponse, { kind: 'align' }>>;
  send(req: Omit<Extract<WorkerRequest, { kind: 'warp' }>, 'id'>): Promise<Extract<WorkerResponse, { kind: 'warp' }>>;
  send(req: Omit<Extract<WorkerRequest, { kind: 'segment' }>, 'id'>): Promise<Extract<WorkerResponse, { kind: 'segment' }>>;
  send(req: Omit<Extract<WorkerRequest, { kind: 'damage' }>, 'id'>): Promise<Extract<WorkerResponse, { kind: 'damage' }>>;
  send(req: Omit<WorkerRequest, 'id'>): Promise<WorkerResponse>;
  async send(req: Omit<WorkerRequest, 'id'>): Promise<WorkerResponse> {
    const resp = await this.call(req);
    if (!resp.ok) throw new Error(resp.error);
    return resp;
  }

  get isFailed(): boolean { return this.failed; }
}

export const workerClient = new WorkerClient();
