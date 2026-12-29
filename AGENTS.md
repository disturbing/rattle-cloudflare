# Working on rattle-cloudflare

[CONTRIBUTING.md](CONTRIBUTING.md) says how to build, test and find your way around.

## How work lands

This project uses an automatic train. Nobody merges by hand.

- **Work in progress is a branch and a draft pull request.** Push early, so that others see it. A draft never lands.
- **"Ready for review" means "land it".** Mark your pull request ready once you are confident: the goal is met, its check passes on your newest commit, and the description says what was checked and what wasn't. Nobody has to approve it.
- **The train takes every pull request that isn't a draft,** tests those that are ready together on the newest main, and lands them. Don't merge, rebase or update a ready pull request yourself.
- **If it becomes a draft again,** the train's comment says why: a conflict, or a check that fails, alone or together with others. Fix it on your branch and mark it ready again.
- **Not sure?** Leave it a draft and write down what is open.

This holds for branches in this repository whose author may write to it. A pull request from a fork, or from anybody else, waits for a person's review, whether it is a draft or not.

The train tests with the checks that `.battleship/train.json` names. Whoever renames a job or changes the matrix in `.github/workflows` changes the names there in the same pull request. A person lands that one, since the old names no longer come.
