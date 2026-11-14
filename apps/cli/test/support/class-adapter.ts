import { referenceAdapter } from "@assay/testing";
import type {
  Adapter,
  AssessOutput,
  AssessRequest,
  ImportOutput,
  ImportRequest,
  RunOutput,
  RunRequest,
} from "@assay/adapter-contract";

// An adapter written as a class, the way a project may write one: its operations and its
// `capabilities` are on the prototype (the capabilities through a getter that reads a private field),
// so nothing but the instance itself carries them.
class ClassAdapter {
  readonly name = "class-based";
  readonly version = "1.0.0";
  readonly system = referenceAdapter.system;
  readonly contractVersion = referenceAdapter.contractVersion;
  readonly sourceVersions = referenceAdapter.sourceVersions;
  readonly metrics = referenceAdapter.metrics;
  readonly #capabilities = referenceAdapter.capabilities;
  #assessed = 0;

  get capabilities(): Adapter["capabilities"] {
    return this.#capabilities;
  }

  import(request: ImportRequest): Promise<ImportOutput> {
    return referenceAdapter.import(request);
  }

  run(request: RunRequest): Promise<RunOutput> {
    return (referenceAdapter.run as NonNullable<Adapter["run"]>)(request);
  }

  async assess(request: AssessRequest): Promise<AssessOutput> {
    this.#assessed += 1;
    return (referenceAdapter.assess as NonNullable<Adapter["assess"]>)(request);
  }
}

export function createAdapter() {
  return new ClassAdapter();
}
