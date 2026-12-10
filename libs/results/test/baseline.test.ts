import { describe, expect, test } from "bun:test";
import { recordId } from "@assay/records";
import { useWorkspace } from "@assay/testing/workspace";
import { importResults } from "../src/index";
import { EXAMPLES, copyExample } from "./support";
import type { ExampleName } from "./support";

const workspace = useWorkspace("demo");

// The record ids of the checked-in examples, captured before the format could describe an addition. A
// change here means every project that imported results would see conflicts when it imports them again.
const BASELINE: Readonly<Record<ExampleName, readonly string[]>> = {
  "per-case": [
    "source:sha256:f889ac95c985623f94347910f82b664ff63d914f9eb0671397db45cb3a7acfdd",
    "run:sha256:4a40a6b172417a69a00ab89aea573b29310de318c8bcc48354a7b94273c41b76",
    "artifact:sha256:b3f0b9f10834da79a1464e601a49513cb6b3fa8d1683f692d6d33c682a66f45f",
    "artifact:sha256:13955284564b722db075798811ea3a43aa0e37748b3e56ac326fc9e501e774dc",
    "artifact:sha256:6309f04ab4abea544aeda1759cd6ebba0046aa364e391def2d6a83f75ec25b92",
    "artifact:sha256:70f3cf11669bccd1f6072d4d26de27807d28a13f4dfd56fed924548fca51b521",
    "artifact:sha256:eca17c88408f9211023ea3fef0bcd4b8b775149364125698c11fa7c677ae148a",
    "artifact:sha256:6ae34653f68054e2dc3b2a142252336678dfd6326ec14c593fbd4e7345a2c9b0",
    "observation:sha256:aec69084585056a0d7476887c1f700d0488618b0833c0348d93c97cc6dfd6341",
    "observation:sha256:203d8eba3767efa9e15ad8b0a051f0fb20f5c7d1ce718b0ebee831add93d3fed",
    "observation:sha256:ad0a62f00f78dfd49c414e37a69e7f806063e6039abc4c2ae1b0f7ed2a134330",
    "observation:sha256:bbebacdc679e524b7fb1abbd669a290dc4683e0db82a75bedba07ad3128f1f04",
    "observation:sha256:a9c134112af25993f015a44701ada45baad2719c39d1afd440983648350d3194",
    "observation:sha256:92bb9f9f96139acb6f964e787ba6c5b751f99c22c423c1e17346202adc3e5ec7",
    "evaluation:sha256:e794646570f512901bd2263e0dab71e7b6f60c8dbeae4a1b283e82e06234ad6a",
    "evaluation:sha256:1d3543a4f34fb0d6dd3716691b24ed6b2cdff38fafa7bd5e445e8a61b8420d17",
    "evaluation:sha256:820f1f01e55e6ddf3d72f1a051a114ce377282299d493c786cca2e8aeddd0792",
    "evaluation:sha256:cca16c0a6e01d5d9f91b142fb010405e1d7b3f62d616b17ff10c631d613956b2",
    "evaluation:sha256:d71d04676b165c7c8dd8df404dd3c521fb64fc0a74727d7f5ae2b8c9fa40929d",
    "evaluation:sha256:76a314f9f0d3f21b941cf83141660d30180a54a860a8db0aaf7c9574e41de84e",
    "evaluation:sha256:efa756ffa4b485986604b352dc32ab6c6d8b6d177baf9dc30114179e50422428",
    "evaluation:sha256:2ff2c7ed8f18e17b31de5d2ccd1be1f8b1ae454a92014f013bcae219417f83d2",
    "evaluation:sha256:54c89d5583ef1fca90cbf91e4ea208660378f8f89dcd5f56a90759df67296005",
    "evaluation:sha256:74cda0d358e53b8a6412d36338147de16591aeec726fd4b2bc339fbde599a24f",
    "assessment:sha256:2c52ce56298219e30a8a6cea32bdf974b255df1b11cb5e0ad3101c359533bd15",
    "assessment:sha256:8730c3ede6f38da805afa6d7d7a7dc18a5dda10aaeb3fd60e4b60937a5641408",
    "assessment:sha256:8c107e472f7f369dd17f102952f4dd9f8778d7f09b1d9c24cfc99c89f4aa3965",
    "assessment:sha256:3d331f5dfd0b08a55b3c95fc4e7de670711553048f939f58c1ad629cd0d12114",
  ],
  "aggregate-only": [
    "source:sha256:0d3d644758786456c93c5aa4387b478a2fa81cc913425066d881a7a588115e0b",
    "run:sha256:9045f35b6b1c2444e70f41c8e4ed8d91b85dd8ee6474528a9ee7b227a99308fd",
    "artifact:sha256:e31f347561777114cb72c1195629106c340999c77bc144d0c907c91d4272edc8",
    "artifact:sha256:ea36a65f799c5f50a474e24804b02fdc8ac16708c98aaa3bdd445ac7e16ca0b6",
    "artifact:sha256:51bfc3d1c956dd546651771d562c6662c4111379d219a7059f177056402111f7",
    "assessment:sha256:00e16cee313fd47184a0c5f6a3975158abd374b5c5fe80d0a4721599c03b08c6",
    "assessment:sha256:ac27062a9d5f0849d0266dbcbf3e591c8b74bd8f6989be2ec6f65f4d08cf93db",
    "assessment:sha256:56b13b5fbf2c4622a7784bbb2536fada6e488fedfe2b2b4f2891b56a405a82f6",
  ],
};

describe.each(Object.keys(EXAMPLES) as ExampleName[])("the unmodified %s example", (name) => {
  test("keeps the record ids it had", async () => {
    const { records } = await importResults(
      { project: "demo", location: copyExample(workspace, name), importedAt: "2026-04-01T00:00:00Z" },
      EXAMPLES[name],
    );
    expect(records.map((record) => recordId(record)) as string[]).toEqual([...BASELINE[name]]);
  });
});
