import type { ConfirmOptions } from './vaultContext';

export class ConfirmController {
  private current: ConfirmOptions | null = null;
  private resolver: ((accepted: boolean) => void) | null = null;
  private onChange: (request: ConfirmOptions | null) => void;

  constructor(onChange: (request: ConfirmOptions | null) => void) {
    this.onChange = onChange;
  }

  public getActiveRequest(): ConfirmOptions | null {
    return this.current;
  }

  public request(options: ConfirmOptions): Promise<boolean> {
    if (this.resolver) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      this.current = options;
      this.resolver = resolve;
      this.onChange(options);
    });
  }

  public resolve(accepted: boolean): void {
    const resolve = this.resolver;
    if (!resolve) return;
    this.current = null;
    this.resolver = null;
    this.onChange(null);
    resolve(accepted);
  }

  public dispose(): void {
    this.resolve(false);
  }
}
