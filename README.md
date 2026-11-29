# Merge Conflict plugin

The Claude Code plugin for Merge Conflict, a 1v1 card game that parodies developer life. It connects Claude Code to the game and adds three skills: your game status, a short profile test that decides your native class, and a usage report that credits the tokens you used in the last 24 hours.

## Install

In a Claude Code session:

```
/plugin marketplace add 0xneves/merge-conflict-plugin
/plugin install merge-conflict@merge-conflict
```

Claude Code asks for your personal token while `/plugin install` runs. Paste it with the keyboard (Cmd+V or Ctrl+V). You need Node 18.7 or newer.

EARN TOKENS — run `/merge-conflict:usage` to turn your Claude usage into tokens. It credits the tokens you used in the last 24 hours, once every 24 hours.

## Documentation

- [Plugin README](plugins/merge-conflict/README.md): requirements, settings, skills, what is read and what is sent.
- [Privacy policy](PRIVACY.md): what leaves your machine.

Report problems or ask questions through [GitHub issues](https://github.com/0xneves/merge-conflict-plugin/issues).

## License

See [LICENSE](LICENSE).
