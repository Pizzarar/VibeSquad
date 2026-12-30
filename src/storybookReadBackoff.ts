const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;

export class StorybookReadBackoff {
  private delay = 0;
  private retryAt = 0;

  retryDue(): boolean {
    return this.delay > 0 && Date.now() >= this.retryAt;
  }

  failed(): void {
    this.delay = Math.min(this.delay * 2 || FIRST_RETRY_MS, MAX_RETRY_MS);
    this.retryAt = Date.now() + this.delay;
  }

  reset(): void {
    this.delay = 0;
    this.retryAt = 0;
  }
}
