# usage-status

A Claude Code mod for the status line:

- a live timer for the running request, and each finished request's duration under its last reply
- the 5h and 7d plan limits as bars, with a `┊` marker where even use of the window would be by now; fill to the right of it is use ahead of that pace
- the session cost

On weekdays (Mon 00:00 – Fri 17:00, local time) the 7d limit is shown as `5d` and paced over the working time in its window, weekends left out. On a worked weekend it shows `7d`, paced over the whole week. To always show `7d`, see [Options](#options).

```
⏱ 1m12s  │  5h ███▏┊█▏░░░░ 42% · 5d █▊░░┊░░░░░░ 18%  │  $2.40
```

Claude Code learns the limits only from a reply. The sessions on a machine share their newest reading, so a new, reloaded or idle one shows it too, within a minute. A reading older than 10 minutes is marked `~42%`, and a window that has reset since is left out.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install usage-status --marketplace BennetE/claude-usage-status-mod
```

Answer `y` to add the marketplace, then choose the user scope. From a shell:

```
claude plugin install usage-status --marketplace BennetE/claude-usage-status-mod
```

Needs a Claude Code version with hooks modules (mods), and `python3` on the PATH for the Stop hook.

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `always7d` | `false` | Always show the 7d limit as `7d`, paced over the whole week, on weekdays too |
| `graphicalBars` | `false` | In VS Code and the desktop app, replace the status text with a row above the prompt: the timer, the limits as graphical bars, and the cost. Blue is use up to the even pace, orange is use ahead of it, the line is the pace. Terminals keep the text; while a terminal or phone is attached to the session, the text shows everywhere |

Set them in the `/config` menu, or in `~/.claude/settings.json`:

```json
{
  "pluginConfigs": {
    "usage-status@claude-usage-status-mod": { "options": { "always7d": true, "graphicalBars": true } }
  }
}
```

## Update

Auto-update is off for added marketplaces unless enabled under `/plugin` → Marketplaces. By hand:

```
claude plugin marketplace update claude-usage-status-mod
claude plugin update usage-status
```

Bump `version` in `.claude-plugin/plugin.json` with every change.

## Develop

```
claude plugin test .
claude plugin validate .
```
