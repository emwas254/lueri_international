# Lucy n8n Workflow

## Purpose

n8n is Lucy's conversational brain for free-text questions only.

Booking, tracking and payments stay in the Supabase Edge Function `lucy-chat`. Do not move them to n8n.

## Import and activation

1. In n8n, go to **Workflows > Import from file** and import `lucy-n8n-workflow.json`.
2. Attach your OpenAI and Gmail credentials in n8n. The optional escalation email node is disabled by default.
3. Set the OpenAI model in the **Config** node.
4. Confirm the knowledge items marked **[CONFIRM WITH OWNER]** below before going live.
5. Activate the workflow.
6. Copy the production webhook URL for the later front-end integration.

## Knowledge requiring owner confirmation

- Opening hours: Mon–Fri 8:00–19:00, Sat 8:00–15:00, closed Sunday. Late/Sunday bookings carry to the next business day. **[CONFIRM WITH OWNER]**
- Corporate plan prices: Essential KES 25,000/month, Professional KES 45,000/month, Elite KES 75,000/month; Enterprise by custom agreement. **[CONFIRM WITH OWNER]**

## Security

- The webhook accepts only `https://lueriinternational.com` and `https://www.lueriinternational.com`.
- Never commit credentials, tokens or passwords to this repository.
