# Kiro fixtures

Synthetic Kiro data for the adapter tests. Each folder is one case: `kiro/`
stands in for `~/.kiro`.

| Case          | What it covers                                                              |
| ------------- | --------------------------------------------------------------------------- |
| `normal`      | Two complete turns: a successful `read_file`, then a failed `execute_bash`  |
| `in-progress` | The first turn complete, the second still being written (no `turn_end` yet) |
| `truncated`   | One complete turn, then a last line Kiro is still writing                   |
| `drift`       | An unknown payload type and a line that is not JSON, inside a complete turn |
| `cli-layout`  | A `sessions/cli/` folder from the CLI layout we have not verified yet       |

Every free-text field, path, tool argument and the lease's `hostId` contains
the word `CANARY`. No produced event may contain it.

Records follow the shapes in [docs/formats/kiro.md](../../../../docs/formats/kiro.md),
observed on Kiro IDE 1.6.8. Nothing was copied from a real session: ids,
timestamps, credit amounts and text are made up. There is no sub-execution case
yet, because we have not seen a real one.
