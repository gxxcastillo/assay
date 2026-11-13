import { referenceAdapter } from "@assay/testing";

// An adapter written against a contract version this build does not support. It is not passed through
// defineAdapter here, because that would refuse it before the CLI could.
export default { ...referenceAdapter, contractVersion: 99 };
