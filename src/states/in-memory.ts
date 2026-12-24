import type { Analyzer, StateLoader, StatePersister } from '../analyzers/analyzer.ts';

/** Keeps the states of analyzers in memory. */
export class InMemoryStateProvider implements StateLoader, StatePersister {
  readonly #states = new Map<string, { readonly analyzer: Analyzer; readonly state: unknown }>();

  load<S>(analyzer: Analyzer<S>): S | undefined {
    return this.#states.get(analyzer.key)?.state as S | undefined;
  }

  persist<S>(analyzer: Analyzer<S>, state: S): void {
    this.#states.set(analyzer.key, { analyzer, state });
  }
}
