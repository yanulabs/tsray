import {
  DualCacheStore,
  type StoreOptions,
} from "../cache/store.js";
import { TsReactIndexer, type IndexerOptions } from "../index/indexer.js";
import {
  allowErrorsValue,
  boolValue,
  stringValue,
  type CliValues,
} from "./values.js";

export {
  allowErrorsValue,
  boolValue,
  stringValue,
  UsageError,
  type CliValues,
} from "./values.js";

export interface Context {
  indexer: TsReactIndexer;
  store: DualCacheStore;
}

export function storeOptions(
  values: CliValues,
  indexer: TsReactIndexer
): StoreOptions {
  return {
    overrideDb: stringValue(values.db) ?? process.env.TSRAY_DB,
    promptVersion:
      process.env.TSRAY_PROMPT_VERSION ?? indexer.config.summaries.promptVersion,
  };
}

export function createContext(target: string, values: CliValues): Context {
  const indexerOptions: IndexerOptions = {
    tsconfig: stringValue(values.tsconfig),
    workspace: boolValue(values.workspace),
    workspaceScope: boolValue(values["all-configs"]) ? false : undefined,
    allowErrors: allowErrorsValue(values),
  };
  const indexer = new TsReactIndexer(target, indexerOptions);
  const store = new DualCacheStore(
    indexer.root,
    indexer.projectId,
    storeOptions(values, indexer)
  );
  indexer.setProjectCache(store);
  return { indexer, store };
}
