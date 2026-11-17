// Public surface of @assay/record. Other modules in this package are internal. It imports `bun:sqlite`
// (through the store), so a consumer reaches it only through `@assay/sdk/record`.

export { describeRecordingFailure } from "./failure";
export { RecordingConfigError } from "./project";
export { recordEvidence, recordingRequested } from "./record";
export type { RecordOptions, RecordResult } from "./record";
