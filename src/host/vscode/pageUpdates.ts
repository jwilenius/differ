/**
 * The messages that bring a page up to date with what changed after its html was drawn. VS Code drops a message sent
 * before the page has loaded, and a page moved to another window starts over from its html, so they are sent each time
 * the page says it is ready.
 */
export class PageUpdates {
  private readonly updates: object[] = [];
  private isReady = false;

  constructor(private readonly post: (update: object) => unknown) {}

  /** Sends `update` now, or once the page is ready. */
  add(update: object): void {
    this.updates.push(update);
    if (this.isReady) {
      this.post(update);
    }
  }

  onReady(): void {
    this.isReady = true;
    this.updates.forEach((update) => this.post(update));
  }
}
