# Contributing

Nice that you are here. This project is maintained in spare time, so an answer can take a few days.

**Found a bug?** Open an issue with the smallest example that shows it, your Lavalink version and the log. A failing test is the best bug report there is.

**Want to add something?** Small fixes: just send them. For anything bigger, please open an issue first, so that nobody works for nothing.

**Before you send a pull request**

```bash
npm install
npm run format
npm run typecheck
npm test
npm run check:docs
```

A few habits of this code base:

- Behaviour that broke once has a test that says what must be true, in plain words.
- Tests need no network, no token and no Lavalink. `test/helpers/fakeLavalink.ts` speaks the protocol.
- Comments are for things that surprise, not for things the code already says. The long stories live in `docs/`.
- New dependencies need a good reason.

By contributing you agree that your work is published under the GPL-3.0 license.
