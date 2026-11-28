# Roadmap

What is planned next, and why it is not built yet. Nothing here is promised or dated.

## Planned

### An "Ask" box inside the dashboard

Type a question such as "why is this queue slow?" and get an answer built from the dashboard's own tools: failure causes, queue health, throughput, retry advice and the team's saved notes, with the evidence shown.

- **Why it waits:** it needs a language-model API key inside the dashboard. That adds a running cost and a new place where job data leaves your server, so it must be opt-in, use the same hiding of private fields as the agent tools, and say clearly what is sent.
- **Until then:** connect your own assistant through the MCP endpoint. It gets the same tools.

### The queue board inside the chat (MCP Apps)

Let an agent tool show a live panel in the conversation, such as the queue overview or a failure-cause list, instead of plain text.

- **Why it waits:** it uses the MCP Apps extension. Support differs between AI clients, so this needs testing in each one.

### Wake the agent when something happens (MCP Events)

Let an agent subscribe to events such as "a queue is blocked" or "an SLO was breached", so it starts investigating without anyone asking.

- **Why it waits:** the Events extension is still beta and few clients support it. Event payloads would also need the same treatment as job data: minimal, with private fields hidden.

### How-to guides for agents (Skills over MCP)

Ship short guides with the dashboard, such as "how to investigate a blocked queue", that an agent can load on demand.

- **Why it waits:** the Skills extension is still beta.

## Smaller follow-ups

- **Tell people when an agent asks for something.** Today a request only shows on the Approvals page and in the sidebar count. Send it to Slack as well.
- **Warn on the per-row Retry button** in the job list. The warning exists for failure causes, "Retry all" and the job inspector.
- **Show the agent's name in the Home activity feed.** Agent calls are in the audit log, but the feed lists them without a name.
- **More actions agents can ask for,** such as "retry everything in this failure cause" without listing job ids.
- **Let an agent suggest a note** about a failure cause, for a person to accept, through the Approvals page.
- **Phone-size screens and all three looks** have not been checked on every page.
- Jobs by field: hourly totals that outlive the per-job records, for 90-day trends on busy queues
- Jobs by field: an alert when one value holds most of a queue
- Jobs by field: the split per value inside each failure cause

## Done recently

- A plain-words verdict on every queue, blocked-queue detection, three looks
- A read-only MCP endpoint for AI agents, with private fields hidden
- Retry advice: when a retry is unlikely to help
- Approvals: agents ask, a person decides
- Known causes: save what a failure means
- Job-list columns picked per queue, instead of a fixed column
- Jobs by field: saved job history with counts by any picked field

Ideas and bug reports are welcome as GitHub issues.
