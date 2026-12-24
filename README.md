# Fixwell automation (n8n)

Workflow automation for the fictional Fixwell Home Services on self-hosted n8n: inquiry intake, CRM, chat alerts, email, spreadsheets.

Part of the **Fixwell demo lab** by Andrei Hurjui. Fixwell is a fictional company
and all data is made up.

## What is in here

- Self-hosted **n8n** in Docker, workflows versioned as JSON and imported on deploy
- Inquiry intake: signed webhook → validation → masking → AI classification → **HubSpot** deal → **Slack** alert
- Inbound email (IMAP) into the same pipeline
- **Google Sheets** and **Gmail** steps
- Error workflow with alerts, and a test harness that runs every workflow against fixtures

## Demonstrated features

| Feature | Status |
|---|---|
| Self-hosted n8n with workflows as code and an automated import | planned |
| Inquiry intake with masking and AI classification in n8n | planned |
| HubSpot contacts and deals created from inquiries | planned |
| Slack alerts with action buttons | planned |
| Google Sheets and Gmail steps | planned |
| Inbound email processed over IMAP | planned |
| Sending domain with SPF, DKIM and DMARC | planned |
| Error workflow, retries and a tested failure path | planned |

`showcase.yml` lists each feature with its live address, how to try it, and where
its source and tests are.

## Running it locally

Coming with the first slice: one command to start it and one to run all tests.

## Configuration

Settings come from environment variables. Copy `.env.example` to `.env` and fill it
in. No secret is stored in this repository.

## Licence

MIT
