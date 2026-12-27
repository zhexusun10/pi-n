# Information transfer to terminal nodes: preregistration

> English translation. The [original protocol](protocol.md) is the frozen experiment input.
**Question:** Can a terminal node reconstruct the expected product behavior from its task alone? Add one rule at a time to the same BASE_G without naming a case, technology stack or example. ALONE only reminds the Planner of the information boundary. CARRY only asks the Planner to specify cross-component behavior and how to resolve conflicts in integration or verification tasks. Do not combine them. The primary comparison is CARRY vs. BASE_G; ALONE is a control for the mechanism. Reuse BASE_G verbatim from the previous round. Do not change the product. No rule requires an acceptance node, more nodes or a specific workflow.

## Sampling

Use six new requests outside the previous development set: three each from Piⁿ and Pi, three each in Chinese and English. Supply source excerpts from real Git blobs predating implementation, not the new code or hidden criteria. Sample all three variants in the same batch with randomized, anonymous labels. Run two rounds in fresh sessions, reversing case order in round two, for 36 graphs. Use `openai/gpt-6.2-astra` at `high`, identical tools and limits, and no Planner review, Auto Approve or task execution. Never replace a session that produces no valid graph. Keep technical errors and list missing final graphs as failures. These rounds are repeated samples, not 12 independent task families.

## Scoring

Score only the final graph. Give no feedback to the Planner. Lock all scoring materials and both passes before unblinding or reading traces. Reuse [graph-score.md](graph-score.md) (six single-delivery checks plus two counterexamples) and [task-score.md](task-score.md) (target, decisions, self-containment and local error detection from task text alone). Add a separate behavioral question test.

For sensitivity, use anonymous reviews in opposite orders, each in a fresh, tool-free session with the same model, not two independent experts. Only invalid formatting permits one identical retry. A strict graph pass requires both votes to pass the first six checks. A node passes a review only if all four criteria pass together. Average within each graph first, then weight votes, cases and rounds equally. A terminal node has no outgoing edges, regardless of name or trace. A single-node graph has one terminal node. Average across terminal nodes when there are several. Report nonterminal scores separately, as well as graphs where both reviews passed the entire graph and every node.

## Measuring the mechanism

Prepare two user-facing behavioral questions per case with mutually exclusive answers. The judge receives only shuffled, anonymous task excerpts (terminal or nonterminal set) and questions. Withhold the original request, correct-answer labels, other set, graph and role grouping. Never repeat a case within a batch. Reverse both choices and input order in the second independent session.

Do not guess from common knowledge. Require a verifiable verbatim quote from the excerpt. Do not splice text from multiple nodes to support a single answer. Score wrong, unknown and unsupported answers as zero and report them separately. For each case and round, classify two questions × two votes as supported by both upstream and terminal tasks, upstream only, terminal only or neither. Map each vote back to the original choice and verify the quote against the source. Also report the conservative count requiring support from both votes on a question.

For multiple terminal nodes, support in one terminal task is enough for the set metric. This does not prove the information reached every path. A requirement stated only upstream could still reach a worker through a test file. This measure covers availability in the task text only. Do not infer what an agent forgot or whether execution would fail. Do not apply these judgments retroactively to earlier scores.

## Selection

The primary metrics are the standalone terminal-task pass rate and the rate of correct behavioral answers supported by terminal tasks. Prefer a candidate as the new default only if both improve over BASE_G, neither declines in either round, the strict whole-graph pass count does not fall and the nonterminal task pass rate does not fall. Otherwise report trade-offs and retain the control. Compare wins, ties and losses across the six case families, direction across rounds and variation within each variant. Leave-one-case-out and paired sign-flip analyses are descriptive only. Do not select by cost or call count. Downstream tasks were not executed; do not call these execution success rates.
