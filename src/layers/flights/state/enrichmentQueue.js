/**
 * Owner for ambient/priority enrichment work.
 *
 * The queue, in-flight count, token bucket and drip timer have one lifecycle:
 * reset()/dispose() must cancel the timer and drop every queued callback.
 */
export function createEnrichmentQueue({ ambientBudget }) {
  const initialBudget = Number.isFinite(ambientBudget) ? ambientBudget : 0;

  return {
    active: 0,
    lastDispatchMs: 0,
    queue: [],
    seen: new Set(),
    /**
     * R6：每个补全键的可见状态——'pending' | 'done' | 'failed'。
     * 详情卡靠它区分「还在等」「确实查不到」「请求失败可重试」，
     * 与 seen 同生命周期（reset 一起清空，不跨会话泄漏）。
     */
    status: new Map(),
    ambientBudget: initialBudget,
    ambientRefillAnchorMs: 0,
    dripTimer: null,
    /** Set by disable(): queued/in-flight enrichment must not write a hidden layer. */
    suspended: false,
    /** P2-11：每次 reset() 递增；in-flight 回调凭 epoch 判定自己是否已过期。 */
    epoch: 0,

    reset() {
      this.epoch += 1;
      this.active = 0;
      this.lastDispatchMs = 0;
      const dropped = this.queue.splice(0, this.queue.length);
      for (const job of dropped) {
        try {
          job?.onSettled?.();
        } catch {
          /* ignore cleanup errors during reset */
        }
      }
      this.seen.clear();
      this.status.clear();
      this.ambientBudget = initialBudget;
      this.ambientRefillAnchorMs = 0;
      if (this.dripTimer != null) {
        clearTimeout(this.dripTimer);
        this.dripTimer = null;
      }
    },

    dispose() {
      this.reset();
    },

    /**
     * R6：被跟踪目标的补全如果已经被 ambient 扫描先入队，就把它提到队首；
     * active 中的任务无法预占，等它 finally 再按队列顺序继续。
     */
    promote(key) {
      const queue = this.queue;
      const index = queue.findIndex((job) => job.key === key);
      if (index > 0) queue.unshift(queue.splice(index, 1)[0]);
    },
  };
}
