# Reviewer guide

For reviewers and review bots.

## Establish the evidence

Record the requirement, actual merge base and head commits. Read the changed code with its callers, tests, fixtures, configs and docs. Review against `AGENTS.md`. If the requirement is missing, say what you could verify.

## Standards

- Check failure paths, external data, resource lifetimes, concurrency, performance and accessibility where the change touches them.
- Assess each reproduction in the PR. Would a user take those steps in that setup? Does the proof come from that run, and does it show the reported fault?
- Check that tests exercise the right public boundary with independent expectations. What could break while the existing tests still pass? Ask for a new test only for a break that the existing tests miss, at the lowest boundary that catches it.
- Inspect the running product and its side effects for a visible or runtime claim. A passing unit suite alone does not prove one.
- Report a disabled rule that hides a fault or a passing gate that skipped the claimed behavior. Leave mechanical diagnostics to the tools.

## Spec

Trace each requested behavior to its implementation and evidence. Report omitted cases, partial delivery and additions outside the request. Check changed prose, recipes and captions against the product. Read changed agent instructions in full. Verify before-and-after claims against the recorded commits.

## Findings

Give each finding a file and line, the violated requirement or rule, the consequence and a correction.

**Blocking** means someone would hit this using the product normally on a setup we have.

Everything else is non-blocking. Report it in one line. Leave it for a separate change unless the owner asks.

State which checks ran and what remains unverified.
