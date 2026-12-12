# Routes

**Does:** when a connected (MCP) tool is known to fail and there is a way around it, stops the agent from calling the broken tool and tells it the way around.

**Prevents:** a session telling you "the connector is down, I'm blocked" while a CLI that works sits in the vault.

A page declares a route:

```markdown
<!-- vault:route name="jira" tools="mcp__jira__.*" down-when="Authorization Required"
     section="## When the connector fails" use="the jira CLI: jira issue view KEY" -->

## When the connector fails
Use `jira issue view KEY`, or the REST API with the token in `$JIRA_TOKEN`.
```

1. A matching tool fails with an error that matches `down-when` (PostToolUseFailure, or a PostToolUse result flagged as an error): the route goes **down for every session** and the section is injected on that turn.
2. While it is down, a call to the tool is **denied** with the section as the reason, and the session-start router prints `⛔ ROUTE DOWN: jira … Use: the jira CLI`.
3. It stays down until `the-vault routes reset <name>`. The code would clear it on a later successful call, but while it is down every call to the tool is denied, so none runs to succeed.

State is `<state>/routes.json`. `the-vault routes` lists routes and which are down; `routes reset <name>` clears one; `routes down <name> <why>` marks one by hand. Only `mcp__*` tools are gated. Hooks fail open: an unreadable state file means the call goes ahead. `the-vault lint` reports a route with a bad regex or a missing section.
