// Load node:sqlite through require() after the warning filter has run. A static
// import would link the builtin and emit the ExperimentalWarning before this
// module's evaluation order could intercept it.
import "../../util/sqlite-warning.js";
import { createRequire } from "node:module";
import type * as Sqlite from "node:sqlite";

const require = createRequire(import.meta.url);
const sqlite = require("node:sqlite") as typeof Sqlite;

export const DatabaseSync = sqlite.DatabaseSync;
export type DatabaseSync = Sqlite.DatabaseSync;
