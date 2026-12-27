import { ConsoleMikoLogger } from "../logger.js";
import type { MikoLogger, MikoModule, MikoModuleContext } from "../types.js";

export class MikoModuleKit {
  private readonly modules = new Map<string, MikoModule>();
  private readonly started: string[] = [];
  private lifecycle: Promise<void> = Promise.resolve();
  private readonly context: MikoModuleContext;

  constructor(options: { logger?: MikoLogger; data?: Record<string, unknown>; signal?: AbortSignal } = {}) {
    this.context = {
      logger: options.logger ?? new ConsoleMikoLogger(),
      data: options.data,
      signal: options.signal,
    };
  }

  register<T extends MikoModule>(module: T): T {
    if (this.modules.has(module.id)) throw new Error(`Module '${module.id}' is already registered.`);
    this.modules.set(module.id, module);
    return module;
  }

  get<T extends MikoModule = MikoModule>(id: string): T {
    const module = this.modules.get(id);
    if (!module) throw new Error(`Module '${id}' is not registered.`);
    return module as T;
  }

  has(id: string): boolean {
    return this.modules.has(id);
  }

  list(): readonly MikoModule[] {
    return [...this.modules.values()];
  }

  start(): Promise<void> {
    return this.serialize(async () => {
      const acquired: MikoModule[] = [];
      try {
        for (const module of this.resolveStartOrder()) {
          if (this.started.includes(module.id)) continue;
          acquired.push(module);
          await module.start(this.context);
          this.started.push(module.id);
          this.context.logger.info("MikoModuleKit", `Started module ${module.id}`);
        }
      } catch (error) {
        const errors: unknown[] = [error];
        for (const module of acquired.reverse()) {
          try {
            await (module.stopAsync ?? module.stop)?.call(module, this.context);
          } catch (cleanup) {
            errors.push(cleanup);
          }
          const index = this.started.indexOf(module.id);
          if (index >= 0) this.started.splice(index, 1);
        }
        if (errors.length === 1) throw error;
        throw new AggregateError(errors, "Module start and rollback failed.");
      }
    });
  }

  stop(): Promise<void> {
    return this.serialize(async () => {
      const errors: unknown[] = [];
      for (const id of this.started.splice(0).reverse()) {
        try {
          const module = this.modules.get(id);
          if (module) await (module.stopAsync ?? module.stop)?.call(module, this.context);
          this.context.logger.info("MikoModuleKit", `Stopped module ${id}`);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "Module shutdown failed.");
    });
  }

  private serialize(operation: () => Promise<void>): Promise<void> {
    const result = this.lifecycle.then(operation);
    this.lifecycle = result.catch(() => undefined);
    return result;
  }

  private resolveStartOrder(): MikoModule[] {
    const ordered: MikoModule[] = [];
    const visiting = new Set<string>();
    const visited = new Set<string>();

    const visit = (module: MikoModule) => {
      if (visited.has(module.id)) return;
      if (visiting.has(module.id)) throw new Error(`Circular module dependency at '${module.id}'.`);
      visiting.add(module.id);
      for (const dependencyId of module.dependencies ?? []) {
        const dependency = this.modules.get(dependencyId);
        if (!dependency) throw new Error(`Module '${module.id}' depends on missing '${dependencyId}'.`);
        visit(dependency);
      }
      visiting.delete(module.id);
      visited.add(module.id);
      ordered.push(module);
    };

    for (const module of this.modules.values()) visit(module);
    return ordered;
  }
}
