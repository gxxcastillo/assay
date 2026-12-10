# Draft specification

**Status:** draft. These documents describe the intended experience, demonstrated needs, and boundaries. Sections marked "as built" describe what runs today; the rest may still change.

Assay offers one evaluation workflow to people and coding agents: run or import evidence, assess it, review results, and compare changes. Execution and assessment remain separate internally so that expensive outputs can be reused when the project permits it.

## Contents

- [Requirements and scope](requirements.md): users, workflows, success criteria, and non-goals.
- [Core concepts](concepts.md): evidence, assessments, identities, and comparison semantics.
- [Architecture](architecture.md): responsibilities, storage considerations, and AI integration.
- [API boundaries and examples](interfaces.md): candidate library and CLI surfaces and project integrations.
- [Unresolved decisions and tradeoffs](decisions.md): the build decision and the choices that remain open.

## Design posture

The smallest useful system gives existing project runners a common way to record and inspect evidence. A consistent `run` command can delegate to those runners without taking over their scheduling, model clients, retries, or budgets.

Neither domain scoring nor dataset authoring becomes universal. A face-matching protocol, an extraction matcher, and an answer-quality rubric can share evidence infrastructure without sharing their definition of correctness.

Requirements were informed by two existing projects: an agent project that separates trial outputs from evaluation records and supports replay and human review, and a vision project that records comparison context and metrics and has frozen face-evaluation protocols. These are examples of needs and constraints, not architecture templates.

This specification contains no implementation sequence or migration commitments.
