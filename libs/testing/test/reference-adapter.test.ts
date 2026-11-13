import { registerConformance } from "../src/conformance";
import { referenceAdapter, referenceFixtures } from "../src/index";

// The reference adapter is held to the same suite an adapter in another repository must pass.
registerConformance(referenceAdapter, referenceFixtures);
