# pi-otel

A pi extension that sends pi sessions to OpenTelemetry. The repo root is the pi package.

## Commands

- `mise run setup`: Install the pinned tools and the pre-commit hook
- `mise run format`: Apply formatting with Biome
- `mise run lint`: Run every lint check
- `mise run test`: Run the tests
- `mise run check`: Run every lint check and the tests

Before reviewing, read [REVIEWING.md](REVIEWING.md).

## Scope and design

- Report unrelated faults. Fix them only if they block the task.
- Fix lint and test failures in a separate commit.
- Extend the code that owns the behavior. Keep one implementation per concern.
- Add an option, layer, retry, poll or fallback only when a production caller needs it.
- If a library or the system causes a fault, report it and let the owner decide on a workaround.
- Give each piece of state one owner. Keep reads free of side effects and rules out of the UI.
- Put settings that vary by deployment in config. Pin development tools in `mise.toml`.
- Keep real hostnames, usernames and home paths out of code, tests, docs and reviews.

## Comments and docs

- If a name needs a comment, change the name.
- Comment only on surprising behavior outside this repo. Put rationale and issue numbers in the commit message.
- Check changed claims against the code or the running extension. Correct the original sentence in place.
- Keep the README near 50 lines. Cover what users need to install and use the extension.

## Reproductions and tests

- Start a fix or review finding with a realistic reproduction. Record the setup, steps, expected and actual results, and evidence from that run. Say what you tried if it did not reproduce.
- For a fix, keep a test that fails on the original bug.
- Test behavior through the lowest public interface that catches the break. Keep the lower test when two prove the same thing.
- Use independent expectations. Avoid testing constants, libraries or the language itself.
- Each test starts what it needs. Keep test helpers out of production code.
- Use synthetic sessions and local doubles for the model and collector. Keep the extension code real.
- Run pi for critical user paths and connections lower tests miss. Wait for observable results.
- Report flaky or invalid tests and their cause to the owner. Don't retry them or extend timeouts.
