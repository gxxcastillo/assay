# Assay

Assay is a proposed shared evaluation tool for recording evidence, assessing results, and comparing changes across projects.

The initial use cases come from Sobremesa's agent evaluations and Pho's vision and photo-workflow evaluations. Ossa is a prospective consumer. Each project continues to define what it evaluates and what better means.

**Status:** specification draft; no implementation yet. The backend decision is made: a small custom library and CLI with its own local store, with adapters living in each consuming project (see [decisions](spec/decisions.md)). The design does not select an existing project's framework as its foundation.

Start with the [draft specification](spec/README.md).
